import type { Policy } from '../policy-schema.ts'
import { env } from '../env.ts'
import { getDb } from '../db/index.ts'
import { logEvent } from '../events.ts'
import { scanRepo } from '../compose/scan.ts'
import { forkConflictFor } from '../forks.ts'
import { groupUpdates, makeLookups, type UpdateGroup } from '../groups.ts'
import {
  byService,
  holdsForRow,
  HOLD_COLUMNS,
  shippingTarget,
  type HoldRow,
  type UpdateHolds,
} from '../updates/holds.ts'
import { parseImageRef } from '../images/ref.ts'
import { tagReleasedAt } from './policy-inputs.ts'
import { composeFileFor, isFork } from '../images/rows.ts'

/**
 * Updates that may be considered for shipping, grouped so companions travel together.
 * Exported for the tests, which check what never reaches it rather than what does.
 *
 * Detected updates, and frozen ones the operator has approved. Never a rolling tag (there
 * is nothing to change in git).
 */
export function eligibleGroups(policy: Policy): UpdateGroup[] {
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT ${HOLD_COLUMNS}
       FROM updates u
       WHERE (u.state = 'detected' OR (u.state = 'frozen' AND u.approved_at IS NOT NULL))
         AND COALESCE(u.detail, '') != 'rolling'
         -- A ship of it was being pushed when shipshape last stopped: reconcilePushing says
         -- whether it landed, and until it has, shipping it again could land it twice.
         -- The same goes for the service's other version on offer: it starts from the same tag.
         AND NOT EXISTS (SELECT 1 FROM pr_updates pu2 JOIN prs p2 ON p2.id = pu2.pr_id
                         JOIN updates u2 ON u2.id = pu2.update_id
                         WHERE u2.stack = u.stack AND u2.service = u.service AND p2.state = 'pushing')
       ORDER BY u.id`,
    )
    .all() as HoldRow[]

  const wanted = rows.filter((r) => r.tier !== 'skip')
  if (wanted.length === 0) return []

  const services = scanRepo(env.repoDir, policy.exclude_stacks)
  // A service that is in no compose file any more (removed, or its stack renamed) has
  // nothing to bump: retire its update rather than retry it, and ask about it, forever.
  // Both sources must agree it is gone -- absent from this scan of the files *and* from the
  // images the last full scan recorded -- so a scan that read nothing retires nothing.
  const present = new Set(services.map((s) => `${s.stack}/${s.service}`))
  const isGone = (r: { stack: string; service: string }) =>
    services.length > 0 && !present.has(`${r.stack}/${r.service}`) && composeFileFor(r.stack, r.service) === null
  const gone = wanted.filter(isGone)
  if (gone.length > 0) {
    const mark = db.prepare(
      `UPDATE updates SET state = 'superseded', detail = 'service removed', updated_at = ? WHERE id = ?`,
    )
    const now = new Date().toISOString()
    for (const r of gone) mark.run(now, r.id)
    logEvent({
      level: 'info',
      kind: 'ship',
      message: `retired ${gone.length} update(s) for services no longer in any compose file`,
      detail: gone
        .map((r) => `${r.stack}/${r.service}`)
        .join(', ')
        .slice(0, 300),
    })
  }
  const { sourceRepoFor, groupLabelFor } = makeLookups(services)
  const targets = oneTargetEach(
    wanted.filter((r) => !isGone(r)),
    policy,
    (r) => groupLabelFor(r.stack, r.service) ?? sourceRepoFor(r.stack, r.service),
  )
  // A fork whose last replay onto this very target conflicted, from this very pin, is
  // left alone: the replay would fail identically every poll. A changed pin or a newer
  // target is a new attempt (the forks guide, "When a rebase conflicts").
  const candidates = targets.filter((r) => {
    if (!isFork(r.stack, r.service)) return true
    const conflict = forkConflictFor(r.stack, r.service)
    if (!conflict) return true
    const live = services.find((s) => s.stack === r.stack && s.service === r.service)
    const pinned = /#([0-9a-f]{7,40})$/.exec(live?.buildContext ?? '')?.[1] ?? null
    return !(conflict.toTag === r.to_tag.split('@')[0] && pinned === conflict.sha)
  })
  if (candidates.length === 0) return []

  return mergeApproved(groupUpdates(candidates, sourceRepoFor, groupLabelFor))
}

/**
 * One update per service, where the scan offered two versions of it (src/scan/targets.ts).
 *
 * Companions -- one stack, one upstream, one version now -- must not come out of that on
 * different versions, which `groupUpdates` would ship separately. When one of them was told
 * to ship, the others go to the same version if they have it. When their own picks differ
 * (one image was published minutes after the other, or only one was checked again), neither
 * goes until the next scan offers them the same one.
 */
function oneTargetEach(rows: HoldRow[], policy: Policy, identityOf: (r: HoldRow) => string | null): HoldRow[] {
  const live = byService(rows)
  if ([...live.values()].every((l) => l.length === 1)) return rows

  const picks = new Map([...live].map(([k, l]) => [k, shippingTarget(l, policy)]))
  const companionsOf = (r: HoldRow) => {
    const identity = identityOf(r)
    if (!identity) return []
    return [...picks].filter(
      ([, q]) =>
        q.stack === r.stack && q.service !== r.service && q.from_tag === r.from_tag && identityOf(q) === identity,
    )
  }
  for (const p of [...picks.values()].filter((r) => r.approved_at !== null)) {
    for (const [k, q] of companionsOf(p)) {
      const same = q.approved_at === null && live.get(k)!.find((r) => r.to_tag === p.to_tag)
      if (same) picks.set(k, same)
    }
  }
  const several = (r: HoldRow) => live.get(`${r.stack}/${r.service}`)!.length > 1
  return [...picks.values()]
    .filter(
      (p) =>
        p.approved_at !== null ||
        !companionsOf(p).some(
          ([, q]) =>
            q.to_tag !== p.to_tag &&
            (several(p) || several(q)) &&
            tagReleasedAt(parseImageRef(q.image), p.to_tag) !== null,
        ),
    )
    .sort((a, b) => a.id - b.id)
}

/**
 * One tap on a stack's card approves every update in it at the same instant; those ship
 * together, as one merge commit and one deploy, rather than one per image.
 */
function mergeApproved(groups: UpdateGroup[]): UpdateGroup[] {
  const ids = groups.flatMap((g) => g.members.map((m) => m.id))
  if (ids.length === 0) return groups
  const approvedAt = new Map(
    (
      getDb()
        .prepare(`SELECT id, approved_at FROM updates WHERE id IN (${ids.map(() => '?').join(',')})`)
        .all(...ids) as { id: number; approved_at: string | null }[]
    ).map((r) => [r.id, r.approved_at]),
  )
  const out: UpdateGroup[] = []
  const byTap = new Map<string, UpdateGroup[]>()
  for (const g of groups) {
    const stamps = new Set(g.members.map((m) => approvedAt.get(m.id) ?? null))
    const stamp = stamps.size === 1 ? [...stamps][0] : null
    if (!stamp) {
      out.push(g)
      continue
    }
    const k = `${g.members[0]!.stack}|${stamp}`
    byTap.set(k, [...(byTap.get(k) ?? []), g])
  }
  for (const gs of byTap.values()) {
    if (gs.length === 1) {
      out.push(gs[0]!)
      continue
    }
    const members = gs.flatMap((g) => g.members).sort((a, b) => a.id - b.id)
    const stack = members[0]!.stack
    out.push({ key: `${stack}--decision--${members[0]!.id}`, branchKey: `${stack}--decision`, members })
  }
  return out.sort((a, b) => a.members[0]!.id - b.members[0]!.id)
}

function membersRows(group: UpdateGroup): HoldRow[] {
  const db = getDb()
  const stmt = db.prepare(`SELECT ${HOLD_COLUMNS} FROM updates u WHERE u.id = ?`)
  return group.members.map((m) => stmt.get(m.id) as HoldRow)
}

/** Every member's own status; a group ships only when all are ready. */
export function statusesFor(group: UpdateGroup, policy: Policy): UpdateHolds[] {
  return membersRows(group).map((r) => holdsForRow(r, policy))
}

/** What the group as a whole is: ready, waiting, or a decision. */
export function groupStatus(statuses: UpdateHolds[]): 'ready' | 'decision' | 'waiting' {
  if (statuses.every((s) => s.status.status === 'ready')) return 'ready'
  if (statuses.some((s) => s.status.status === 'decision')) return 'decision'
  return 'waiting'
}
