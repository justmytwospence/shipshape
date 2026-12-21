import { closeSync, copyFileSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { execa } from 'execa'
import { git, withGitLock } from '../gitops/repo.ts'
import { loadPolicy } from '../config.ts'
import { env, gitBranch } from '../env.ts'
import { getDb } from '../db/index.ts'
import { logEvent } from '../events.ts'
import { notify } from '../notify/index.ts'
import { changeUrl } from '../gitops/change.ts'
import { changeText } from '../updates/vocabulary.ts'
import { restorePointsFor } from '../restore/index.ts'
import { deploy, realIo, recoveryImageMismatch, refuseReason } from './run.ts'
import { composeScope, ownsContainer } from './compose-scope.ts'
import type { ContainerIdentity } from './probe.ts'
import { prepareRevertCommit, readRollbackHead, validateRecoveryConfig } from './command-failure-git.ts'
import { commandFailurePlan, commandFailureSummary, matchesRecoveryInventory } from './command-failure.ts'
import type { CommandFailureEvidence, DeployIo, DeployTarget } from './types.ts'
import { countsAsRunning, observeSet, ownerFrom, type LeftService, type RecordedPlan } from './runstate.ts'
import type { Verdict } from './verify.ts'

/**
 * Putting the previous version back.
 *
 * Every tool in this space that can undo a bad deploy does it by replaying a state it
 * recorded beforehand -- Swarm keeps a PreviousSpec, Kamal keeps the old containers,
 * Argo keeps the stable ReplicaSet. The equivalent here is the commit that caused the
 * change, which git already stores perfectly: reverting it restores the compose file to
 * the tag that was running, and `up -d` converges the host onto it.
 *
 * Automatic recovery passes a one-use Compose input with the original image IDs. Git
 * still records the prior tags as desired state, not a permanent runtime override.
 *
 * The revert is committed locally and deployed immediately; pushing happens afterwards
 * through the normal sync. The old image's layers are still on disk, so the restore is
 * a recreate rather than a pull, and the service is back before GitHub has been told
 * anything. That ordering is deliberate: nothing about recovery should wait on a
 * network round trip.
 *
 * **One attempt, ever.** A rollback that fails is a person's problem, announced at the
 * loudest priority available. Swarm encodes the same rule by restricting
 * `--rollback-failure-action` to pause or continue -- there is no recursive rollback,
 * because a machine that keeps trying to fix itself in a loop is worse than one that
 * stops and says so.
 */

export interface RollbackPlan {
  /** `auto` acts now; `suggest` only tells the operator; `none` means say nothing extra. */
  action: 'auto' | 'suggest'
  reason: string
}

/**
 * Whether this failure may be undone unattended.
 *
 * Pure, so the gate is testable. Auto-rollback is refused -- downgraded to a suggestion
 * -- whenever undoing the change would mean undoing something a person wrote, or when
 * the evidence is not solid enough to justify rewriting main on its own.
 */
export function rollbackPlan(opts: {
  mode: 'auto' | 'suggest' | 'off'
  scope: string
  mergeSha: string | null
  verdict: Verdict
}): RollbackPlan | null {
  if (opts.mode === 'off') return null
  if (opts.verdict.kind === 'error') return null // never act on a blind verifier
  if (opts.verdict.kind !== 'failed') return null
  if (opts.verdict.findings.some((f) => f.code === 'recreated')) {
    return { action: 'suggest', reason: 'a container was replaced during verification' }
  }

  if (!opts.mergeSha) {
    return { action: 'suggest', reason: 'the merge commit was not recorded' }
  }
  if (opts.scope !== 'tag-only') {
    // A drafted change carries work nobody asked shipshape to undo. Reverting it
    // unattended would throw away someone's afternoon.
    return { action: 'suggest', reason: 'the change carried more than an image line' }
  }
  return { action: opts.mode === 'auto' ? 'auto' : 'suggest', reason: 'verification failed' }
}

/** The revert invocation for a commit with this many parents. */
export function revertCommand(sha: string, parents: number): string[] {
  // A true merge commit has two parents, so git has to be told which side to keep. Any
  // other commit (an older squash, a hand-made one) is reverted as it is.
  return parents > 1 ? ['revert', '--no-edit', '-m', '1', sha] : ['revert', '--no-edit', sha]
}

/** The revert for this commit as the repository has it: `-m 1` exactly when it is a merge. */
export async function revertArgs(repo: string, sha: string): Promise<string[]> {
  const r = await git(repo, ['rev-list', '--parents', '-n', '1', sha], { allowFail: true })
  const parents = r.exitCode === 0 && r.stdout.trim() ? r.stdout.trim().split(/\s+/).length - 1 : 1
  return revertCommand(sha, parents)
}

export interface FailureResult {
  reverted: boolean
  recovered: boolean
}

export type RollbackJournal =
  | { state: 'reverting'; mergeSha: string; previousHead: string }
  | { state: 'reverted'; mergeSha: string; previousHead: string; revertSha: string | null }

export interface RollbackResult extends FailureResult {
  ok: boolean
  detail: string
  /** No revert was attempted because the evidence or policy did not authorize it. */
  refused?: boolean
  revertSha?: string
  /** What the redeploy of the reverted tree brought up, when it got that far. */
  up?: string[]
  /** What it left as it was, and the sentences that say why. */
  left?: LeftService[]
  notes?: string[]
}

async function updateRollbackCheckout(repo: string, branch: string, previousHead: string, revertSha: string) {
  const path = await git(repo, ['rev-parse', '--path-format=absolute', '--git-path', 'index'], { allowFail: true })
  if (path.exitCode !== 0 || !path.stdout) return false
  const index = realpathSync(path.stdout)
  const lock = `${index}.lock`
  let fd: number
  try {
    fd = openSync(lock, 'wx')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw err
  }

  try {
    // Keep Git's index lock across the final check and worktree update. Also pin HEAD
    // in a read-only ref transaction: an already running switch can have released its
    // index lock but not yet changed HEAD. No refs are written by this transaction.
    const guard = execa(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.filesRefLockTimeout=0',
        '-c',
        'reftable.lockTimeout=0',
        'update-ref',
        '--stdin',
      ],
      { cwd: repo, reject: false },
    )
    const lines = createInterface({ input: guard.stdout! })
    let scratch: string | undefined
    try {
      guard.stdin!.write(`start\nverify HEAD ${revertSha}\nprepare\n`)
      let prepared = false
      for await (const line of lines) {
        if (line === 'prepare: ok') {
          prepared = true
          break
        }
      }
      if (!prepared || (await git(repo, ['symbolic-ref', 'HEAD'], { allowFail: true })).stdout !== branch) return false
      scratch = mkdtempSync(join(dirname(index), 'shipshape-index-'))
      const staged = join(scratch, 'index')
      copyFileSync(index, staged)
      const session = { allowFail: true, env: { GIT_INDEX_FILE: staged } }
      // The live index should still describe the old commit. read-tree also checks
      // the working files it would replace, including edits after this recheck.
      if ((await git(repo, ['diff-index', '--cached', '--quiet', previousHead, '--'], session)).exitCode !== 0)
        return false
      if ((await git(repo, ['diff-files', '--quiet', '--'], session)).exitCode !== 0) return false
      if ((await git(repo, ['read-tree', '-m', '-u', previousHead, revertSha], session)).exitCode !== 0) return false
      renameSync(staged, index)
      return true
    } finally {
      lines.close()
      guard.stdin!.end() // EOF aborts the prepared transaction, releasing its ref locks.
      await guard
      if (scratch) rmSync(scratch, { recursive: true, force: true })
    }
  } finally {
    closeSync(fd)
    rmSync(lock)
  }
}

/**
 * Revert the merge in the live checkout and put the previous version back.
 *
 * "Back" follows the same rule as every deploy: a service that is running comes back up on
 * the old version, and one that is not stays as it is -- the revert alone is then the whole
 * rollback, and compose brings it up on the old version whenever it next runs. `carried`
 * is how shipshape's own failed attempt still gets undone, and `record` writes the plan to
 * the caller's row before the first command.
 */
export async function performRollback(
  target: DeployTarget,
  mergeSha: string,
  opts: {
    carried?: ReadonlySet<string>
    record?: (p: RecordedPlan) => void
    io?: DeployIo
    automatic?: { plan: RecordedPlan; mode: 'auto' | 'suggest' } & (
      | { evidence: CommandFailureEvidence; verifiedIds?: never }
      | { evidence?: never; verifiedIds: Readonly<Record<string, string>> | undefined }
    )
    journal?: (entry: RollbackJournal) => void
  } = {},
): Promise<RollbackResult> {
  const repo = env.repoDir
  const io = opts.io ?? realIo
  const noChange = { ok: false, reverted: false, recovered: false }
  if (!repo) return { ...noChange, detail: 'the live checkout is not configured' }
  const refused = (detail: string): RollbackResult => ({ ...noChange, refused: true, detail })
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(mergeSha)) return refused('the recorded merge commit cannot be read')

  return withGitLock('rollback', async (): Promise<RollbackResult> => {
    const { automatic } = opts
    const { policy } = loadPolicy()
    const refusal = refuseReason(target, { excluded: policy.exclude_stacks, selfStack: env.selfStack })
    if (refusal) return refused(refusal)
    const branch = `refs/heads/${gitBranch()}`
    const previousHead = await readRollbackHead(repo, branch)
    if (!previousHead)
      return refused(`the checkout is not clean on ${gitBranch()} or another Git operation is in progress`)
    const pins = automatic
      ? await validateRecoveryConfig(repo, target.stack, mergeSha, automatic.plan, automatic.evidence?.after)
      : undefined
    if (pins && !pins.ok) return refused(pins.reason)
    if (pins && pins.head !== previousHead) return refused('the checkout changed while validating the rollback')
    if (automatic?.mode === 'suggest') return refused('rollback is set to suggest, not auto')
    if (automatic && policy.deploy.rollback !== 'auto')
      return refused('automatic rollback was disabled before recovery')
    if (!automatic) {
      const contains = await git(repo, ['merge-base', '--is-ancestor', mergeSha, previousHead], { allowFail: true })
      if (contains.exitCode !== 0)
        return { ...noChange, detail: `the checkout does not contain ${mergeSha.slice(0, 8)}` }
    }

    const scope = pins?.scope ?? composeScope(target.stack)
    const planned = observeSet(target.services, ownerFrom(io.peers(target.stack)))
    const names = [...new Set([...planned, ...(automatic?.plan.left.map((l) => l.service) ?? [])])]
    const inventory: Record<string, ContainerIdentity[]> = {}
    try {
      if (pins) {
        if (!scope.project || (await io.effectiveProject(scope)) !== scope.project)
          return refused('the restored Compose project does not match the recorded checkout')
        const mismatch = await recoveryImageMismatch(io, pins.prior, pins.imageIds)
        if (mismatch) return refused(mismatch)
      }
      for (const service of names) {
        const now = await io.inventory(scope.project, service)
        inventory[service] = now
        if (now.length > 1 || now.some((c) => !ownsContainer(scope, service, c)))
          return refused(`${service}'s container ownership does not match this Compose checkout unambiguously`)
        if (
          !now.length &&
          target.services.includes(service) &&
          (await io.foreign(scope.project, target.stack, service))
        )
          return refused(`${service} has a container from another Compose project`)
        if (!pins || !planned.includes(service)) continue
        if (!target.services.includes(service)) {
          if (now.length === 1 && countsAsRunning(now[0]!.observation.state)) continue
          return refused(`${service}'s network namespace is not available unambiguously`)
        }
        if (automatic?.evidence) {
          const expected = automatic.evidence.after[service]
          if (!expected || !matchesRecoveryInventory(expected, now))
            return refused(`${service}'s container inventory changed after the failed command`)
        } else {
          const active = now[0]?.observation
          const verified = automatic?.verifiedIds?.[service]
          if (
            !verified ||
            !/^[a-f0-9]{64}$/.test(verified) ||
            active?.id !== verified ||
            !countsAsRunning(active.state) ||
            active.imageRef !== pins.shipped.get(service)
          )
            return refused(
              `${service} is not proven to be the container verified on the failed change; recovery would risk starting or replacing the wrong container`,
            )
        }
      }
      if (
        !pins &&
        target.services.some(
          (s) => opts.carried?.has(s) || inventory[s]?.some((c) => countsAsRunning(c.observation.state)),
        ) &&
        (!scope.project || (await io.effectiveProject(scope)) !== scope.project)
      ) {
        return refused('the effective Compose project could not be confirmed before rollback')
      }
    } catch {
      return refused('Docker could not confirm the project, images or container inventory before rollback')
    }

    if (pins) {
      const live = composeScope(target.stack)
      if (live.project !== scope.project || live.files.length !== 1 || live.files[0] !== scope.files[0]) {
        return refused('the checkout changed while confirming the container inventory')
      }
      const current = loadPolicy().policy
      const blocked = refuseReason(target, { excluded: current.exclude_stacks, selfStack: env.selfStack })
      if (blocked || current.deploy.rollback !== 'auto')
        return refused(blocked ?? 'automatic rollback was disabled before recovery')
    }
    const commit = await prepareRevertCommit(repo, mergeSha, previousHead, pins)
    if (!commit.ok) return refused(commit.reason)
    const revertSha = commit.sha
    const journal = { mergeSha, previousHead }
    opts.journal?.({ state: 'reverting', ...journal })
    if ((await readRollbackHead(repo, branch)) !== previousHead)
      return refused('the checkout or published branch changed before rollback')
    // Compare-and-swap the named branch, never HEAD. Even a checkout switch after the
    // last check cannot put this commit on that other branch.
    const update = await git(
      repo,
      ['update-ref', '--no-deref', '-m', 'shipshape: rollback', branch, revertSha, previousHead],
      {
        allowFail: true,
      },
    )
    if (update.exitCode !== 0) {
      // Read the named ref, not HEAD, even on failure.
      const after = await git(repo, ['rev-parse', '--verify', branch], { allowFail: true })
      if (after.exitCode !== 0 || after.stdout !== revertSha)
        return refused('the published branch could not be updated from its validated commit')
    }
    const reverted = { reverted: true, revertSha: revertSha.slice(0, 8) }
    const change = `reverted ${reverted.revertSha}`
    try {
      opts.journal?.({ state: 'reverted', ...journal, revertSha })
      if (
        !(await updateRollbackCheckout(repo, branch, previousHead, revertSha)) ||
        (await readRollbackHead(repo, branch)) !== revertSha ||
        (pins && readFileSync(join(repo, scope.files[0]!), 'utf8') !== pins.priorText)
      ) {
        return {
          ...reverted,
          ok: false,
          recovered: false,
          detail: `${change}, but the restored checkout and Compose file could not be confirmed`,
        }
      }
      // Keep the Git lock through the redeploy. For automatic recovery, pass the bound
      // prior config by stdin so hand edits or new overrides cannot change the launch.
      const rebuild = !pins && io.rebuildable ? io.rebuildable(target.stack, target.services, loadPolicy().policy) : []
      const back = await deploy(
        { ...target, ...(pins ? { strategy: 'up', pull: false } : {}), build: rebuild },
        {
          carried: opts.carried,
          record: opts.record,
          io,
          recovery: pins ? { scope: pins.scope, inventory, pins: pins.prior, imageIds: pins.imageIds } : undefined,
        },
      )
      if (!back.ok)
        return {
          ...reverted,
          ok: false,
          recovered: false,
          detail: `${change}, but the redeploy failed: ${back.reason}${back.stderr ? ` — ${back.stderr}` : ''}`,
        }
      const context = { ...reverted, up: back.up, left: back.left, notes: back.notes }
      if (automatic && back.left.length) {
        return {
          ...context,
          ok: false,
          recovered: false,
          detail: `${change}, but not all originally running services came back: ${back.notes.join('; ')}`,
        }
      }
      if (back.up.length === 0) {
        // A rollback the operator asked for can be Git-only when nothing was running.
        return { ...context, ok: true, recovered: true, detail: `${change}; ${back.detail}` }
      }
      if (!back.healthy) {
        return {
          ...context,
          ok: false,
          recovered: false,
          detail: `${change}, but the previous version did not come back healthy: ${back.verdict?.detail ?? back.detail}`,
        }
      }
      return {
        ...context,
        ok: true,
        recovered: true,
        detail: `rolled back to the previous version${back.left.length ? `; ${back.notes.join('; ')}` : ''}`,
      }
    } catch (err) {
      return {
        ...reverted,
        ok: false,
        recovered: false,
        detail: `${change}, but recovery was interrupted: ${(err as Error).message.slice(0, 200)}`,
      }
    }
  })
}

export type RollbackFailure =
  | { kind: 'verify'; verdict: Verdict }
  | { kind: 'compose'; evidence: CommandFailureEvidence; reason: string }

/** Decide, act, finalize the deploy and its updates, then send one keyed incident. */
export async function handleFailure(opts: {
  prId: number
  target: DeployTarget
  failure: RollbackFailure
  plan: RecordedPlan
  logs?: string
  io?: DeployIo
  finalize?: (result: RollbackResult) => void
  journal?: (entry: RollbackJournal) => void
}): Promise<FailureResult> {
  const { policy } = loadPolicy()
  const row = getDb().prepare(`SELECT merge_commit_sha, scope FROM prs WHERE id = ?`).get(opts.prId) as
    | { merge_commit_sha: string | null; scope: string }
    | undefined

  const { failure, plan } = opts
  const mode = policy.deploy.rollback
  const scope = row?.scope ?? 'tag-only'
  const mergeSha = row?.merge_commit_sha ?? null
  const compose = failure.kind === 'compose'
  const decision = compose
    ? commandFailurePlan({
        evidence: failure.evidence,
        plan,
        mode,
        scope,
        mergeSha,
        currentPinsMatch: true,
        priorPinsMatch: true,
      })
    : rollbackPlan({ mode, scope, mergeSha, verdict: failure.verdict })
  const target: DeployTarget = { ...opts.target, services: plan.up, strategy: 'up', pull: false }
  const description = compose
    ? `${failure.reason} (Compose ${failure.evidence.phase})\n\n${commandFailureSummary(failure.evidence, plan.up)}`
    : failure.verdict.detail
  const tail = opts.logs ? `\n\n${target.stack} log:\n${opts.logs.split('\n').slice(-15).join('\n')}` : ''
  const common = { key: `shipshape:deploy:${target.stack}`, click: changeUrl(opts.prId), eventClass: 'broken' as const }
  const noAction = { ok: false, reverted: false, recovered: false, refused: true }
  let result: RollbackResult
  if (mergeSha && (decision?.action === 'auto' || (compose && decision?.action === 'suggest'))) {
    const carried = new Set(compose ? plan.up.filter((s) => failure.evidence.after[s]?.length === 0) : [])
    const automatic = { plan, mode: decision.action }
    result = await performRollback(target, mergeSha, {
      carried,
      io: opts.io,
      journal: opts.journal,
      automatic: compose
        ? { ...automatic, evidence: failure.evidence }
        : { ...automatic, verifiedIds: failure.verdict.kind === 'failed' ? failure.verdict.containerIds : undefined },
    })
  } else {
    result = { ...noAction, detail: decision?.reason ?? 'automatic rollback is off' }
  }
  opts.finalize?.(result)
  const flags = { reverted: result.reverted, recovered: result.recovered }

  if (result.refused) {
    const stillRunning =
      compose &&
      failure.evidence.exit.kind === 'exited' &&
      failure.evidence.unreadable.length === 0 &&
      plan.up.every((s) => {
        const containers = failure.evidence.after[s]
        return containers?.length === 1 && countsAsRunning(containers[0]!.observation.state)
      })
    const help =
      mode === 'off'
        ? 'Check the service and its Compose configuration before retrying.'
        : compose
          ? 'Inspect the named services and their Compose ownership before retrying or rolling back.'
          : 'Check the checkout and running containers before deciding whether to roll back by hand.'
    await notify({
      ...common,
      title: `shipshape: ${target.stack} ${compose ? 'deploy failed' : 'failed verification'}`,
      body: `${description}\n\nNot rolled back automatically — ${result.detail}.\n\n${help}${tail}`,
      priority: stillRunning ? 4 : 5,
      tags: ['rotating_light'],
    })
    return flags
  }

  if (result.recovered) {
    logEvent({
      level: 'warn',
      kind: 'deploy',
      stack: target.stack,
      message: `${target.stack} ${compose ? 'failed to deploy' : 'failed verification'} and was rolled back`,
      detail: `${description} — revert ${result.revertSha ?? 'committed'}`,
    })
    // A clean rollback is still news: one quiet card, closed by the next verified deploy.
    const extra = rolledBackFacts(opts.prId)
    await notify({
      ...common,
      title: `${target.stack}: rolled back ${changeSummary(opts.prId)}`,
      body:
        `${description}\n\nRolled back cleanly${result.revertSha ? ` (revert ${result.revertSha})` : ''}; this version will not be offered again.` +
        (extra ? `\n\n${extra}` : '') +
        tail,
      priority: 3,
    })
    return flags
  }

  logEvent({
    level: 'error',
    kind: 'deploy',
    stack: target.stack,
    message: `rollback of ${target.stack} failed`,
    detail: result.detail,
  })
  const instruction = result.reverted
    ? `The revert is in the checkout, but recovery is not confirmed. Check Docker and restore only the affected services.`
    : `The revert did not complete. Check the checkout and Docker before attempting recovery by hand.`
  await notify({
    ...common,
    title: `shipshape: ${target.stack} — rollback failed`,
    body: `${description}\n\n${result.detail}\n\n${instruction}${tail}`,
    priority: 5,
    tags: ['rotating_light'],
  })
  return flags
}

/** `bump a 1 -> 2` for the card's title: what was rolled back. */
function changeSummary(prId: number): string {
  const members = getDb()
    .prepare(
      `SELECT u.service, u.from_tag, u.to_tag FROM updates u
         JOIN pr_updates pu ON pu.update_id = u.id WHERE pu.pr_id = ?`,
    )
    .all(prId) as { service: string; from_tag: string; to_tag: string }[]
  return changeText(members, { named: true }) ?? 'the change'
}

/** What a rolled-back card adds beyond the failure: where the restore point is, which rule shipped it. */
function rolledBackFacts(prId: number): string {
  const lines: string[] = []
  const points = restorePointsFor(prId)
  if (points.length > 0) {
    lines.push(`Restore point${points.length > 1 ? 's' : ''}: ${points.map((p) => p.path).join(', ')}`)
  }
  const rules = getDb()
    .prepare(
      `SELECT DISTINCT u.waived_by FROM updates u JOIN pr_updates pu ON pu.update_id = u.id
        WHERE pu.pr_id = ? AND u.waived_by IS NOT NULL`,
    )
    .all(prId) as { waived_by: string }[]
  if (rules.length > 0)
    lines.push(
      `Shipped under rule ${[...new Set(rules.flatMap((r) => r.waived_by.split(',')))].join(', ')} -- worth a look at whether it still earns its keep.`,
    )
  return lines.join('\n')
}
