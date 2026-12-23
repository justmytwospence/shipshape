import { getDb } from '../db/index.ts'
import { logEvent } from '../events.ts'
import { LIVE_STATES, sqlIn } from './state.ts'

/**
 * Retire merged updates that a later merge has overtaken.
 *
 * A change moved a service 2.87.0 -> 2.96.15 and its deploy failed. A later change then
 * moved it 2.96.15 -> 2.96.17. From that moment the first could never be deployed on its
 * own -- the compose file names the later tag, and a deploy brings up whatever the file
 * says -- but it went on reading `merged`, with a failed deploy and a Retry button, as if it were still
 * something to act on. It took a manual retry to clear it.
 *
 * The rule is the one `superseded` already describes: a newer target replaced it. An
 * update still `merged` is overtaken when another update for the same service has a pull
 * request that merged after its own, and that later update is itself merged or further
 * along. Two exceptions, both about not lying in the other direction:
 *
 * - An update whose own deploy is queued or running is left alone. It is about to have an
 *   outcome of its own, and that outcome is the truth.
 * - A later update that was rolled back or dismissed does not count. A rollback reverts
 *   the file to where the later update started, which is where this one finished -- so
 *   this one's target is live again, not replaced.
 *
 * A left-stopped update is overtaken the same way, and overtakes the same way, so only the
 * newest merge for a service reads Left stopped. Its merge landed in the file just like a
 * deployed one did; the service simply was not running to take it. Left alone, a change
 * and a later one on a stopped service would both read Left stopped, one of them naming a tag the compose
 * file no longer carries.
 *
 * Called when a pull request merges, and once at startup so updates stranded before this
 * existed are cleared too. Idempotent: an update it retires is no longer `merged` or
 * `left-stopped`.
 */

export interface Retired {
  updateId: number
  stack: string
  service: string
  toTag: string
  /** The update that overtook it, and the tag it carries the service to. */
  byUpdateId: number
  byTag: string
}

/** Say what was retired, once each, where the rest of the change story is told. */
export function logRetired(retired: Retired[]): void {
  for (const r of retired) {
    logEvent({
      level: 'info',
      kind: 'ship',
      stack: r.stack,
      service: r.service,
      message: `${r.stack}/${r.service} ${r.toTag} retired: overtaken by ${r.byTag}`,
      detail: `${r.toTag} can no longer deploy on its own; ${r.byTag} carries the service past it`,
    })
  }
}

/**
 * Retire what else was on offer for a service that just shipped (src/scan/targets.ts). Every
 * such update starts from the tag the file no longer has, so none of them can ship as it is.
 * Returns the services that had one, which are worth another look from where they are now.
 */
export function retireSiblings(
  shipped: readonly { id: number; stack: string; service: string; to_tag: string }[],
  now = new Date().toISOString(),
): { stack: string; service: string }[] {
  const retire = getDb().prepare(
    `UPDATE updates SET state = 'superseded', detail = ?, updated_at = ?
      WHERE stack = ? AND service = ? AND id != ? AND state IN ${sqlIn(LIVE_STATES)}`,
  )
  return shipped
    .filter((s) => retire.run(`now on ${s.to_tag}`, now, s.stack, s.service, s.id).changes > 0)
    .map((s) => ({ stack: s.stack, service: s.service }))
}

/** States that mean a later update's target really is what the file now says. */
const OVERTAKING = `('merged', 'deploying', 'deployed', 'verified', 'left-stopped')`

export function retireOvertaken(now = new Date().toISOString()): Retired[] {
  const db = getDb()

  const candidates = db
    .prepare(
      `SELECT u.id, u.stack, u.service, u.to_tag,
              (SELECT MAX(p.merged_at) FROM pr_updates pu JOIN prs p ON p.id = pu.pr_id
                WHERE pu.update_id = u.id AND p.state = 'merged') AS merged_at
       FROM updates u
       WHERE u.state IN ('merged', 'left-stopped')
         AND NOT EXISTS (
           SELECT 1 FROM deploy_updates du JOIN deploys d ON d.id = du.deploy_id
           WHERE du.update_id = u.id AND d.status IN ('pending', 'running')
         )`,
    )
    .all() as {
    id: number
    stack: string
    service: string
    to_tag: string
    merged_at: string | null
  }[]

  const overtaker = db.prepare(
    `SELECT v.id, v.to_tag FROM updates v
     JOIN pr_updates pu ON pu.update_id = v.id
     JOIN prs p ON p.id = pu.pr_id
     WHERE v.stack = ? AND v.service = ? AND v.id != ?
       AND v.state IN ${OVERTAKING}
       AND p.state = 'merged' AND p.merged_at > ?
     ORDER BY p.merged_at ASC LIMIT 1`,
  )
  const retire = db.prepare(
    `UPDATE updates SET state = 'superseded', detail = ?, updated_at = ? WHERE id = ? AND state IN ('merged', 'left-stopped')`,
  )

  const out: Retired[] = []
  db.transaction(() => {
    for (const c of candidates) {
      // No merge time means no evidence of order, and order is the whole question.
      if (!c.merged_at) continue
      const by = overtaker.get(c.stack, c.service, c.id, c.merged_at) as { id: number; to_tag: string } | undefined
      if (!by) continue
      if (retire.run(`overtaken by ${by.to_tag}`, now, c.id).changes === 0) continue
      out.push({
        updateId: c.id,
        stack: c.stack,
        service: c.service,
        toTag: c.to_tag,
        byUpdateId: by.id,
        byTag: by.to_tag,
      })
    }
  })()
  return out
}
