import type { ContainerIdentity } from './probe.ts'
import { containerComposeFiles } from './compose-scope.ts'
import { countsAsRunning, type RecordedPlan } from './runstate.ts'
import type { CommandExit, CommandFailureEvidence, DockerResult } from './types.ts'

export function dockerExit(result: DockerResult): CommandExit {
  const code = Number.isInteger(result.exitCode) ? result.exitCode : undefined
  // Shell/client wrappers can encode signals in a numeric exit even without a signal field.
  if (
    code !== undefined &&
    code >= 0 &&
    code < 128 &&
    !result.timedOut &&
    !result.signal &&
    !result.isTerminated &&
    !result.isCanceled
  )
    return { kind: 'exited', code }
  const reason = result.timedOut
    ? 'the Docker client timed out'
    : result.signal
      ? `the Docker client was terminated by ${result.signal}`
      : 'the Docker client did not report a definite exit'
  return { kind: 'interrupted', reason, code, signal: result.signal, timedOut: !!result.timedOut }
}

/** A recovery re-read must still see the same running identities or the same confirmed absence. */
export function matchesRecoveryInventory(expected: ContainerIdentity[], actual: ContainerIdentity[]): boolean {
  if (expected.length === 0) return actual.length === 0
  if (expected.length !== 1 || actual.length !== 1) return false
  const [a] = expected
  const [b] = actual
  return (
    !!a &&
    !!b &&
    a.name === b.name &&
    sameOwner(a, b) &&
    a.observation.id === b.observation.id &&
    a.observation.imageRef === b.observation.imageRef &&
    a.observation.imageId === b.observation.imageId &&
    countsAsRunning(b.observation.state)
  )
}

function sameOwner(a: ContainerIdentity, b: ContainerIdentity): boolean {
  const files = containerComposeFiles(a)
  const other = containerComposeFiles(b)
  return (
    !a.oneOff &&
    !b.oneOff &&
    a.project === b.project &&
    a.service === b.service &&
    a.number === b.number &&
    a.workingDir === b.workingDir &&
    !!files &&
    other?.length === files.length &&
    files.every((file, i) => file === other[i])
  )
}

function knownIdentity(c: ContainerIdentity, service: string): boolean {
  return (
    c.service === service &&
    c.observation.service === service &&
    !c.oneOff &&
    !!c.project &&
    !!c.name &&
    !!c.number &&
    !!c.workingDir &&
    c.observation.found &&
    /^[a-f0-9]{64}$/.test(c.observation.id ?? '')
  )
}

/**
 * Nonzero Compose does not by itself authorize a revert or a start. Every member of the
 * original up-set must be attributable, including siblings that Compose did not touch.
 * currentPinsMatch includes checking a running replacement against the shipped image;
 * priorPinsMatch includes checking every pre-command running ref against the parent tree.
 */
export function commandFailurePlan(opts: {
  evidence: CommandFailureEvidence
  plan: RecordedPlan
  mode: 'auto' | 'suggest' | 'off'
  scope: string
  mergeSha: string | null
  currentPinsMatch: boolean
  priorPinsMatch: boolean
}): { action: 'auto' | 'suggest' | 'none'; reason: string; services: string[] } {
  const none = (reason: string) => ({ action: 'none' as const, reason, services: [] })
  const { plan, evidence } = opts
  if (evidence.exit.kind !== 'exited' || evidence.exit.code <= 0)
    return none(
      evidence.exit.kind === 'interrupted'
        ? `${evidence.exit.reason}; the daemon may still be working`
        : 'the inventory after removal did not authorize another Compose command',
    )
  if (!plan.inventory) return none('the deploy did not record its container identities')
  if (plan.up.length === 0) return none('the deploy had no running services to restore')
  if (evidence.unreadable.length)
    return none(`Docker or container ownership could not be read for ${evidence.unreadable.join(', ')}`)
  const ambiguousAfter = Object.entries(evidence.after).find(([, entries]) => entries.length > 1)
  if (ambiguousAfter) return none(`Docker now lists multiple managed containers for ${ambiguousAfter[0]}`)
  const ambiguousBefore = Object.entries(evidence.before).find(([, entries]) => entries.length > 1)
  if (ambiguousBefore)
    return none(`Docker listed multiple managed containers for ${ambiguousBefore[0]} before the command`)

  let changed = false
  for (const service of plan.up) {
    const recorded = plan.inventory[service]
    const before = evidence.before[service]
    const after = evidence.after[service]
    const old = before?.[0]
    if (
      recorded?.length !== 1 ||
      before?.length !== 1 ||
      !old ||
      !knownIdentity(old, service) ||
      !matchesRecoveryInventory(recorded, before) ||
      !countsAsRunning(recorded[0]!.observation.state)
    ) {
      return none(`${service} has no unambiguous recorded running container before the command`)
    }
    if (!old.observation.imageRef || !old.observation.imageId)
      return none(`the prior running image of ${service} was not recorded`)
    if (!after) return none(`the post-command inventory for ${service} is missing`)
    const survivor = after[0]
    if (!survivor) {
      changed = true
      continue
    }
    if (!knownIdentity(survivor, service) || !sameOwner(old, survivor)) {
      return none(`container ownership changed or could not be proven for ${service}`)
    }
    const { state, id } = survivor.observation
    if (!countsAsRunning(state)) {
      return none(`${service} has a ${state} container; shipshape cannot prove that it should be started`)
    }
    if (id === old.observation.id) {
      if (!matchesRecoveryInventory([old], after))
        return none(`the surviving container of ${service} no longer matches the recorded identity`)
    } else {
      if (evidence.phase === 'rm')
        return none(`a replacement appeared for ${service} during removal, which does not create containers`)
      if (!survivor.observation.imageRef || !survivor.observation.imageId)
        return none(`the replacement image of ${service} could not be read`)
      if (survivor.observation.imageRef !== old.observation.imageRef) changed = true
    }
  }
  if (!changed) return none('all services are still running on their original images')
  if (!opts.mergeSha) return none('the merge commit was not recorded')
  if (opts.scope !== 'tag-only') return none('the change carried more than image lines')
  if (!opts.currentPinsMatch) return none('the current checkout or replacement images do not match the failed change')
  if (!opts.priorPinsMatch) return none('the prior Compose pins do not match the pre-deploy running images')
  if (opts.mode === 'off') return none('automatic rollback is off')
  return { action: opts.mode, reason: `Compose ${evidence.phase} partially applied the change`, services: [...plan.up] }
}

/** Human-readable evidence for the keyed incident; full inventories stay in the deploy row. */
export function commandFailureSummary(evidence: CommandFailureEvidence, services: string[]): string {
  const describe = (entries: ContainerIdentity[] | undefined) =>
    entries === undefined
      ? 'unknown'
      : entries.length === 0
        ? 'absent'
        : entries
            .map(
              ({ name, observation: o }) =>
                `${name} (${o.id?.slice(0, 12) ?? 'unknown ID'}, ${o.state}${o.imageRef ? `, ${o.imageRef}` : ''})`,
            )
            .join(', ')
  return services
    .map(
      (s) =>
        `${s}: ${describe(evidence.before[s])} → ${evidence.unreadable.includes(s) ? 'unknown' : describe(evidence.after[s])}`,
    )
    .join('\n')
}
