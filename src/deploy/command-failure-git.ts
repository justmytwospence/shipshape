import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { execa } from 'execa'
import { isMap, isScalar, isSeq, parseDocument, visit } from 'yaml'
import { composeFileOfStack, overrideFor } from '../compose/files.ts'
import { isRootStack } from '../compose/topology.ts'
import { gitBranch } from '../env.ts'
import { authorArgs, git } from '../gitops/repo.ts'
import { formatImageRef, parseImageRef } from '../images/ref.ts'
import { countsAsRunning, type RecordedPlan } from './runstate.ts'
import { RECOVERY_CONFIG_FILES_LABEL, type ContainerIdentity } from './probe.ts'
import { composeFiles, composeScope, ownsContainer, type BoundComposeScope } from './compose-scope.ts'

function pinsIn(text: string, services: string[]) {
  const doc = parseDocument(text)
  if (doc.errors.length || doc.warnings.length || doc.has('include')) return null
  const pins = new Map<string, string>()
  const ranges = new Map<string, [number, number]>()
  for (const s of services) {
    const node = doc.getIn(['services', s, 'image'], true)
    if (
      !isScalar(node) ||
      typeof node.value !== 'string' ||
      !node.range ||
      node.anchor ||
      node.tag ||
      node.value.includes('$') ||
      doc.hasIn(['services', s, 'extends']) ||
      doc.hasIn(['services', s, 'build'])
    )
      continue
    pins.set(s, node.value)
    ranges.set(s, [node.range[0], node.range[1]])
  }
  const without = (changed: string[]) => {
    let rest = text
    for (const [start, end] of changed.map((s) => ranges.get(s)!).sort((a, b) => b[0] - a[0])) {
      rest = `${rest.slice(0, start)}<image pin>${rest.slice(end)}`
    }
    return rest
  }
  return { pins, without }
}

/** A bound file must not acquire additional Compose inputs at launch. */
function selfContained(text: string): boolean {
  const doc = parseDocument(text)
  const services = doc.get('services', true)
  if (text.includes('$') || doc.has('include') || !isMap(services)) return false
  // Reject indirection (including YAML merge keys at the document root), external
  // Compose inputs, and values Compose would otherwise inherit from the live .env.
  // Host data such as bind mounts is not part of the Compose configuration.
  let alias = false
  visit(doc, {
    Alias: () => {
      alias = true
      return visit.BREAK
    },
  })
  if (alias || doc.has('<<')) return false
  for (const key of ['configs', 'secrets']) {
    const resources = doc.get(key, true)
    if (isMap(resources) && resources.items.some(({ value }) => isMap(value) && value.has('environment'))) return false
  }
  return services.items.every(({ value }) => {
    if (!isMap(value) || ['<<', 'extends', 'env_file', 'label_file'].some((key) => value.has(key))) return false
    // Recovery binds service images, not the secondary images referenced by mounts.
    const mounts = value.get('volumes', true)
    if (isSeq(mounts) && mounts.items.some((mount) => isMap(mount) && mount.get('type') === 'image')) return false
    if (!value.has('environment')) return true
    const environment = value.get('environment', true)
    return isMap(environment)
      ? environment.items.every(({ value: entry }) => isScalar(entry) && entry.value !== null)
      : isSeq(environment) &&
          environment.items.every(
            (entry) => isScalar(entry) && typeof entry.value === 'string' && entry.value.includes('='),
          )
  })
}

export type ValidatedRecovery = {
  ok: true
  prior: Map<string, string>
  shipped: Map<string, string>
  imageIds: Map<string, string>
  head: string
  priorText: string
  scope: BoundComposeScope
}

async function read(repo: string, args: string[]): Promise<string | null> {
  const result = await git(repo, args, { allowFail: true })
  return result.exitCode === 0 ? result.stdout : null
}

/** Require the published branch and no local state a rollback could disturb. */
export async function readRollbackHead(repo: string, branch: string): Promise<string | null> {
  if ((await read(repo, ['symbolic-ref', 'HEAD'])) !== branch || (await read(repo, ['status', '--porcelain'])) !== '')
    return null
  const pending = await read(repo, [
    'rev-parse',
    '--path-format=absolute',
    ...['MERGE_HEAD', 'REVERT_HEAD', 'CHERRY_PICK_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'].flatMap(
      (name) => ['--git-path', name],
    ),
  ])
  if (!pending || pending.split('\n').some((p) => existsSync(p))) return null
  return read(repo, ['rev-parse', '--verify', branch])
}

/** Calculate a first-parent revert without consulting or changing HEAD, the index, or the working tree. */
export async function prepareRevertCommit(
  repo: string,
  mergeSha: string,
  head: string,
  pins?: ValidatedRecovery,
): Promise<{ ok: true; sha: string } | { ok: false; reason: string }> {
  const refuse = (reason: string) => ({ ok: false as const, reason })
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(mergeSha)) return refuse('the recorded commit cannot be read')
  let parent = await read(repo, ['rev-parse', '--verify', `${mergeSha}^1`])
  if (!parent && !pins) {
    // A genuine root commit reverts to the empty tree. A missing parent in a shallow
    // repository is not a root and cannot be reverted from what is available.
    const commit = await read(repo, ['cat-file', 'commit', mergeSha])
    if (
      commit &&
      !commit
        .split('\n\n', 1)[0]
        ?.split('\n')
        .some((line) => line.startsWith('parent '))
    )
      parent = await read(repo, ['hash-object', '-w', '-t', 'tree', '/dev/null'])
  }
  if (!parent) return refuse('the first parent of the recorded commit cannot be read')
  const tree = await read(repo, [
    'merge-tree',
    '--write-tree',
    '--no-messages',
    `--merge-base=${mergeSha}`,
    head,
    parent,
  ])
  if (!tree || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree))
    return refuse('the revert could not be applied cleanly to the published branch')
  if (pins) {
    // The Git tree retains the prior file byte for byte; Compose uses a separate input.
    const file = pins.scope.files[0]!
    const result = await read(repo, ['diff', '--no-renames', '--name-only', head, tree, '--'])
    const [restored, original] = await Promise.all([
      read(repo, ['rev-parse', `${tree}:${file}`]),
      read(repo, ['rev-parse', `${mergeSha}^1:${file}`]),
    ])
    if (result !== file || !restored || restored !== original)
      return refuse('the revert did not restore the validated Compose file')
  }
  if ((await read(repo, ['rev-parse', `${head}^{tree}`])) === tree)
    return refuse('the revert would not change the published branch')
  const subject = await read(repo, ['show', '-s', '--format=%s', mergeSha])
  if (!subject) return refuse('the recorded commit subject cannot be read')
  const sha = await read(repo, [
    ...authorArgs(),
    'commit-tree',
    tree,
    '-p',
    head,
    '-m',
    `Revert "${subject}"`,
    '-m',
    `This reverts commit ${mergeSha}.`,
  ])
  return sha ? { ok: true, sha } : refuse('the revert commit could not be written')
}

/** Validate the exact shipped change and its parent, under the same Git lock as the revert. */
export async function validateRecoveryConfig(
  repo: string,
  stack: string,
  mergeSha: string,
  plan: RecordedPlan,
  after?: Record<string, ContainerIdentity[]>,
): Promise<ValidatedRecovery | { ok: false; reason: string }> {
  const refuse = (reason: string) => ({ ok: false as const, reason })
  const head = await readRollbackHead(repo, `refs/heads/${gitBranch()}`)
  if (!head) return refuse(`the checkout is not clean on ${gitBranch()} or another Git operation is in progress`)
  const file = composeFileOfStack(repo, stack)
  const scope = composeScope(stack, repo)
  if (overrideFor(repo, file) || (stack !== 'root' && isRootStack(stack, repo))) {
    return refuse('the effective Compose pins cannot be proven from one file (override or included stack)')
  }
  const parent = `${mergeSha}^1`
  if (
    (await read(repo, ['diff', '--no-renames', '--name-only', parent, mergeSha, '--'])) !== file ||
    (await read(repo, ['diff', '--no-renames', '--summary', parent, mergeSha, '--'])) !== ''
  ) {
    return refuse('the recorded change is not confined to image pins in this Compose file')
  }
  if (
    (await read(repo, ['log', '-1', '--first-parent', '--full-history', '--format=%H', head, '--', file])) !== mergeSha
  ) {
    return refuse('the failed change is no longer the latest change to the Compose file')
  }
  const blob = async (commit: string) => {
    // git() trims its output; these bytes are the Compose input and must not be trimmed.
    const r = await execa('git', ['show', `${commit}:${file}`], {
      cwd: repo,
      reject: false,
      stripFinalNewline: false,
      timeout: 15_000,
    })
    return r.exitCode === 0 ? r.stdout : null
  }
  const [oldText, shippedText] = await Promise.all([blob(parent), blob(mergeSha)])
  if (oldText === null || shippedText === null) return refuse('the prior or shipped Compose file cannot be read')
  try {
    if (readFileSync(join(repo, file), 'utf8') !== shippedText) {
      return refuse('the working Compose file does not match the shipped change')
    }
  } catch {
    return refuse('the working Compose file cannot be read')
  }
  const names = [...new Set([...plan.up, ...plan.left.map((l) => l.service)])]
  const old = pinsIn(oldText, names)
  const shipped = pinsIn(shippedText, names)
  if (!old || !shipped || !selfContained(oldText) || !selfContained(shippedText))
    return refuse('the effective Compose configuration cannot be bound from the recorded files')
  const changed = names.filter((s) => old.pins.get(s) !== shipped.pins.get(s))
  if (
    !changed.length ||
    changed.some((s) => {
      const before = old.pins.get(s)
      const after = shipped.pins.get(s)
      return (
        !before ||
        !after ||
        formatImageRef(parseImageRef(before), null, null) !== formatImageRef(parseImageRef(after), null, null)
      )
    }) ||
    old.without(changed) !== shipped.without(changed)
  ) {
    return refuse('the recorded change carries more than image pins for the original deploy group')
  }

  const prior = new Map<string, string>()
  const imageIds = new Map<string, string>()
  for (const s of plan.up) {
    const before = plan.inventory?.[s]
    const original = before?.[0]
    if (before?.length !== 1 || !original || !ownsContainer(scope, s, original))
      return refuse(`${s}: the original container is not proven to belong to this Compose checkout`)
    const running = original.observation
    if (!running.found || !countsAsRunning(running.state) || !/^[a-f0-9]{64}$/.test(running.id ?? ''))
      return refuse(`${s}: the original running container was not recorded unambiguously`)
    const survivor = after?.[s]?.[0]?.observation
    const pin = old.pins.get(s)
    if (!pin || pin !== running.imageRef) {
      return refuse(
        `${s}: prior Compose pin ${pin ?? '(unknown)'} did not match the running image ${running.imageRef ?? '(unknown)'}`,
      )
    }
    const current = shipped.pins.get(s)
    if (
      !current ||
      current !== plan.pins?.[s] ||
      (survivor && survivor.id !== running.id && survivor.imageRef !== current)
    ) {
      return refuse(
        `${s}: the Compose pin at deploy or the replacement image does not match the failed change (${current ?? 'unknown pin'})`,
      )
    }
    if (!running.imageId || !/^sha256:[a-f0-9]{64}$/.test(running.imageId))
      return refuse(`${s}: the original image ID was not recorded unambiguously`)
    prior.set(s, pin)
    imageIds.set(s, running.imageId)
  }
  // Keep the prior tag in Git; only this one Compose invocation uses the verified local IDs.
  const source = composeFiles(scope)[0]!
  if (/[$,]/.test(source)) return refuse('the Compose file path cannot be recorded unambiguously')
  const bound = parseDocument(oldText)
  for (const [service, id] of imageIds) {
    bound.setIn(['services', service, 'image'], id)
    const path = ['services', service, 'labels', RECOVERY_CONFIG_FILES_LABEL]
    const labels = bound.getIn(path.slice(0, -1), true)
    if (isSeq(labels)) {
      labels.items = labels.items.filter(
        (label) => !isScalar(label) || String(label.value).split('=', 1)[0] !== RECOVERY_CONFIG_FILES_LABEL,
      )
      labels.add(`${RECOVERY_CONFIG_FILES_LABEL}=${source}`)
    } else {
      if (labels !== undefined && !isMap(labels)) return refuse(`${service}: Compose labels could not be bound`)
      bound.setIn(path, source)
    }
  }
  return {
    ok: true,
    prior,
    shipped: shipped.pins,
    head,
    imageIds,
    priorText: oldText,
    scope: { ...scope, input: String(bound) },
  }
}
