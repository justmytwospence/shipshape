import { getDb } from '../db/index.ts'
import { logEvent } from '../events.ts'
import { loadPolicy } from '../config.ts'
import { gitBranch } from '../env.ts'
import { notify } from '../notify/index.ts'
import { announceDeployFailure, deployChange } from './run.ts'
import type { DeployIo, DeployTarget } from './types.ts'
import { handleFailure, type RollbackFailure, type RollbackResult } from './rollback.ts'
import { readRecordedPlan, recheckServices } from './runstate.ts'
import { captureLogs, DockerUnreadable, inspectService, type ServiceObservation } from './probe.ts'
import { projectName } from '../compose/topology.ts'
import type { Verdict } from './verify.ts'
import { background, isStopping } from '../lifecycle.ts'
import { inFlightDeployIds, runClaimedDeploy, stackBusy, syncBeforeDeploy } from './runner.ts'

/**
 * The deploy queue, and why a merge needs one.
 *
 * A merge used to be marked in the database and then deployed in the same breath, with
 * no try/catch anywhere on the path. Any throw -- a missing docker binary, a socket
 * permission, the container being restarted mid-deploy -- lost the merge permanently:
 * the pull request was already `merged`, so it had dropped out of the query that finds
 * work, and nothing would ever look at it again. The service stayed on the old image
 * with the new one committed to main, which is precisely the drift this tool exists to
 * remove.
 *
 * So the intent is written down first, in the same transaction that records the merge.
 * After that a crash is survivable: the row is still `pending` and the next tick picks
 * it up. That is the entire point of this module -- everything else here is bookkeeping
 * around that one guarantee.
 *
 * Draining is its own step in the loop, so a deploy that spends five minutes in its
 * verify window never stops the next pass from shipping.
 */

/** Bounded per tick so a backlog drains steadily instead of monopolising one pass. */
const MAX_PER_TICK = 3

/** A `running` row older than this was interrupted rather than being slow. */
const STALE_MS = 30 * 60 * 1000

/** One retry after an interrupted attempt; the second failure is a person's problem. */
const MAX_ATTEMPTS = 2

/** Who asked for this deploy. Only `queue` ever starts on its own. */
export type DeployTrigger = 'queue' | 'operator' | 'redeploy' | 'retry' | 'rollback'

export interface DeployJob {
  id: number
  stack: string
  services: string
  strategy: 'up' | 'rm-first'
  attempts: number
  trigger: DeployTrigger
}

/**
 * Take ownership of a queued deploy, or find that someone else already has.
 *
 * Two things can start a deploy now -- the drain, and an operator pressing the button --
 * and they must never both run compose against the same stack. The claim is the guard:
 * a conditional UPDATE that only one caller can win, because SQLite serialises writers.
 * Losing it is not an error, it means the deploy is already happening.
 */
export function claimJob(id: number): DeployJob | null {
  const db = getDb()
  const claimed = db
    .prepare(
      `UPDATE deploys SET status = 'running', attempts = attempts + 1, started_at = ?
         WHERE id = ? AND status IN ('pending', 'ready')`,
    )
    .run(new Date().toISOString(), id)
  if (claimed.changes === 0) return null
  return db
    .prepare(`SELECT id, stack, services, strategy, attempts, trigger FROM deploys WHERE id = ?`)
    .get(id) as DeployJob
}

/**
 * Record the intent to deploy, inside the caller's transaction.
 *
 * Synchronous and transaction-safe on purpose: it must commit atomically with the row
 * that says the pull request merged, or the guarantee above does not hold.
 */
export function enqueueDeploy(opts: {
  prId: number
  target: DeployTarget
  now: string
  /** `ready` waits for the operator; `pending` is picked up by the next drain. */
  status?: 'pending' | 'ready'
  trigger?: DeployTrigger
  updateIds?: number[]
}): void {
  const db = getDb()
  const services = [...new Set(opts.target.services)].join(' ')

  db.transaction(() => {
    // An older intent for the same services is not work to do later, it is work that was
    // replaced: bringing the stack up runs against whatever the checkout says now, so
    // the earlier job would deploy this content under the wrong change.
    db.prepare(
      `UPDATE deploys SET status = 'superseded', detail = ?, finished_at = ?
         WHERE stack = ? AND services = ? AND status IN ('pending', 'ready')`,
    ).run(`replaced by a newer deploy of ${opts.target.stack}`, opts.now, opts.target.stack, services)

    const info = db
      .prepare(
        `INSERT INTO deploys (pr_id, stack, services, strategy, ok, healthy,
                              status, attempts, created_at, trigger)
         VALUES (?, ?, ?, ?, 0, 0, ?, 0, ?, ?)`,
      )
      .run(
        opts.prId,
        opts.target.stack,
        services,
        opts.target.strategy,
        opts.status ?? 'pending',
        opts.now,
        opts.trigger ?? 'queue',
      )

    linkDeployUpdates(Number(info.lastInsertRowid), opts.prId, opts.updateIds)
  })()
}

/**
 * Which updates this deploy carries. Derived from the pull request when there is one --
 * and there is not always: a rolling-tag redeploy and an operator rollback both act on an
 * update with no pull request of their own.
 */
export function linkDeployUpdates(deployId: number, prId?: number | null, ids?: number[]): void {
  const db = getDb()
  const link = db.prepare(`INSERT OR IGNORE INTO deploy_updates (deploy_id, update_id) VALUES (?, ?)`)
  const explicit = ids ?? []
  for (const id of explicit) link.run(deployId, id)
  if (explicit.length === 0 && prId != null) {
    const rows = db.prepare(`SELECT update_id FROM pr_updates WHERE pr_id = ?`).all(prId) as { update_id: number }[]
    for (const r of rows) link.run(deployId, r.update_id)
  }
}

/** True when there is queued or in-flight work, which keeps the poll loop on its fast cadence. */
export function hasPendingDeploys(): boolean {
  const row = getDb().prepare(`SELECT COUNT(*) c FROM deploys WHERE status IN ('pending','running')`).get() as {
    c: number
  }
  return row.c > 0
}

/**
 * What an interrupted deploy becomes: the updates go back to where they were before it
 * started. A merge that did not come up is still merged (deploying it again is a retry);
 * a rolling redeploy never merged anything, so it goes back to `detected`.
 */
function interruptedState(trigger: string): 'detected' | 'merged' {
  return trigger === 'redeploy' ? 'detected' : 'merged'
}

/**
 * One `running` row that is not running any more: the process stopped under it (`restart`),
 * or nothing has moved for longer than a deploy can take (`stale`).
 *
 * - A rollback is never run again by itself. Whether its revert commit landed can be unknown,
 *   and re-running it as an ordinary deploy would mark the updates `deployed` against a
 *   reverted file. The operator is told and decides.
 * - Otherwise one retry (`pending`), and after that a person's problem (`error`) with the
 *   updates handed back so a button is offered again.
 */
type InterruptedRow = { id: number; stack: string; attempts: number; trigger: string; diagnosis: string | null }

function remediationStarted(diagnosis: string | null): boolean {
  try {
    return diagnosis !== null && JSON.parse(diagnosis)?.remediation === 'started'
  } catch {
    return false
  }
}

function reclaimRow(row: InterruptedRow, why: 'restart' | 'stale', now: string): void {
  const db = getDb()
  const cause = why === 'restart' ? 'by a restart' : '(no progress for 30 minutes)'
  if (row.trigger === 'rollback' || remediationStarted(row.diagnosis)) {
    // A crash between git revert and its acknowledged DB write cannot be resolved
    // from this row. Never claim recovery or return that case to the deploy queue.
    const diagnosis = db
      .prepare(`SELECT CASE WHEN json_valid(diagnosis) THEN json_extract(diagnosis, '$.rollback.state') END AS state
                                  FROM deploys WHERE id = ?`)
      .get(row.id) as { state: string | null }
    const reverted = diagnosis.state === 'reverted'
    const uncertain = !reverted && diagnosis.state !== 'assessing'
    const gitDetail = reverted
      ? 'The revert was committed, but runtime recovery was not confirmed.'
      : uncertain
        ? 'Whether the revert was committed or the services came back is unknown.'
        : 'The revert had not begun.'
    db.prepare(`UPDATE deploys SET status = 'error', healthy = 0, finished_at = ?,
                detail = COALESCE(detail || char(10), '') || ?,
                diagnosis = json_set(CASE WHEN json_valid(diagnosis) THEN diagnosis ELSE '{}' END,
                                     '$.remediation', 'interrupted') WHERE id = ?`).run(
      now,
      `Rollback interrupted ${cause}. ${gitDetail} Check Git and Docker before acting.`,
      row.id,
    )
    db.prepare(`UPDATE updates SET state = ?, updated_at = ?
      WHERE (state = 'deploying' OR (? = 1 AND state = 'left-stopped'))
        AND id IN (SELECT update_id FROM deploy_updates WHERE deploy_id = ?)
        AND NOT EXISTS (SELECT 1 FROM deploy_updates du JOIN deploys d ON d.id = du.deploy_id
                        WHERE du.update_id = updates.id AND d.id > ? AND d.started_at IS NOT NULL)`).run(
      reverted || uncertain ? 'failed' : interruptedState(row.trigger),
      now,
      Number(reverted),
      row.id,
      row.id,
    )
    logEvent({
      level: 'error',
      kind: 'deploy',
      stack: row.stack,
      message: `rollback of ${row.stack} was interrupted ${cause}`,
      detail: `${gitDetail} Check the checkout and Docker before acting.`,
    })
    return
  }
  if (row.attempts >= MAX_ATTEMPTS) {
    db.prepare(`UPDATE deploys SET status = 'error', finished_at = ?, detail = ? WHERE id = ?`).run(
      now,
      why === 'restart' ? 'interrupted by a restart, twice' : 'interrupted (no progress for 30 minutes), twice',
      row.id,
    )
    markUpdates(row.id, interruptedState(row.trigger))
    logEvent({
      level: 'error',
      kind: 'deploy',
      stack: row.stack,
      message: `deploy of ${row.stack} was interrupted twice and will not be retried`,
      detail: 'Try again from the update page, or deploy by hand.',
    })
    return
  }
  db.prepare(`UPDATE deploys SET status = 'pending', detail = ? WHERE id = ?`).run(
    why === 'restart' ? `interrupted by a restart at ${now}` : `interrupted (no progress for 30 minutes) at ${now}`,
    row.id,
  )
  logEvent({
    level: 'warn',
    kind: 'deploy',
    stack: row.stack,
    message: `deploy of ${row.stack} was interrupted ${cause}; it runs again on the next pass`,
  })
}

/**
 * Reclaim rows that were mid-flight when the process stopped, for a deploy of this same
 * process that outlived the stale threshold. The runner knows which ids it is running:
 * those are slow, not stuck, and are left alone.
 */
function reclaimStale(): void {
  const db = getDb()
  const now = new Date().toISOString()
  const cutoff = new Date(Date.now() - STALE_MS).toISOString()
  const mine = JSON.stringify([...inFlightDeployIds()])
  const stuck = db
    .prepare(
      `SELECT id, stack, attempts, trigger, diagnosis FROM deploys
        WHERE status = 'running' AND started_at < ? AND id NOT IN (SELECT value FROM json_each(?))`,
    )
    .all(cutoff, mine) as InterruptedRow[]
  for (const row of stuck) reclaimAndAnnounce(row, 'stale', now)
}

/**
 * At startup, every `running` row is interrupted: no deploy can be running before the
 * server and the scheduler have started, so no clock is needed to tell. Returns how many.
 */
export function reclaimInterrupted(): number {
  const db = getDb()
  const now = new Date().toISOString()
  const rows = db
    .prepare(`SELECT id, stack, attempts, trigger, diagnosis FROM deploys WHERE status = 'running'`)
    .all() as InterruptedRow[]
  for (const row of rows) reclaimAndAnnounce(row, 'restart', now)
  return rows.length
}

function reclaimAndAnnounce(row: InterruptedRow, why: 'restart' | 'stale', now: string): void {
  getDb().transaction(() => reclaimRow(row, why, now))()
  if (row.trigger === 'rollback' || remediationStarted(row.diagnosis)) {
    background(notifyInterruptedRollback(row.stack), `reporting interrupted rollback of ${row.stack}`, 'deploy')
  }
}

async function notifyInterruptedRollback(stack: string): Promise<void> {
  await notify({
    eventClass: 'broken',
    key: `shipshape:deploy:${stack}`,
    title: `shipshape: ${stack} — rollback interrupted`,
    body: 'Recovery was interrupted and will not run again automatically. Check whether the revert was committed and whether the services are running.',
    priority: 5,
    tags: ['rotating_light'],
  })
}

/** Queued work, oldest first — a merge should not overtake one that landed before it. */
export function dueJobs(limit = MAX_PER_TICK): DeployJob[] {
  return getDb()
    .prepare(
      `SELECT id, stack, services, strategy, attempts, trigger
       FROM deploys WHERE status = 'pending' ORDER BY created_at, id LIMIT ?`,
    )
    .all(limit) as DeployJob[]
}

export async function drainDeployQueue(): Promise<{ ran: number }> {
  // Pause gates what shipshape decides, not carrying out a ship already made.

  reclaimStale()
  const jobs = dueJobs()
  if (jobs.length === 0) return { ran: 0 }

  // The queue holds intents, not content: a job says "bring this stack up", and what
  // comes up is whatever the checkout says. So the checkout has to be the merged
  // content first. If it cannot be, the jobs stay pending -- deploying against a stale
  // tree would quietly bring up the version the merge replaced and record it as a
  // success.
  const sync = await syncBeforeDeploy()
  if (sync.status === 'paused' || sync.status === 'refused') {
    logEvent({
      level: 'warn',
      kind: 'deploy',
      message: `${jobs.length} deploy(s) waiting: the checkout could not be updated`,
      detail: sync.reason,
    })
    return { ran: 0 }
  }

  let ran = 0
  for (const job of jobs) {
    // Claim rather than assume: an operator may have pressed Deploy on this very row
    // between `dueJobs` reading it and this line.
    if (isStopping()) break
    // An operator's deploy of this stack is running: this one waits for the next pass.
    if (stackBusy(job.stack)) continue
    const claimed = claimJob(job.id)
    if (!claimed) continue
    if (await runClaimedDeploy(claimed)) ran++
  }
  return { ran }
}

/**
 * Run one claimed deploy to its conclusion: bring it up, verify it, and record what
 * happened -- including rolling it back when verification says so.
 *
 * The caller must have claimed the row first. Every path through here is caught: one bad
 * deploy must never abandon the rest of the queue, which is the failure this module
 * exists to prevent.
 */
export async function runDeployJob(job: DeployJob, opts: { pull?: boolean; io?: DeployIo } = {}): Promise<boolean> {
  const db = getDb()
  const { policy } = loadPolicy()
  let ran = false

  {
    const target: DeployTarget = {
      stack: job.stack,
      services: job.services.split(' ').filter(Boolean),
      strategy: job.strategy,
      pull: opts.pull,
    }
    // Where an update goes back to when its deploy did not land. A merge that did not come
    // up is still merged -- the change is in the tree and deploying it again is a retry. A
    // rolling redeploy never merged anything: the tag moved upstream and still has, so it
    // goes back to `detected`, where Redeploy is offered again.
    const notLanded = job.trigger === 'redeploy' ? 'detected' : 'merged'
    // Read before this attempt records a plan of its own, so the only plan of this row it
    // can find is one an interrupted run of it wrote.
    const carried = carriedFor(job.stack, target.services, job.id)
    markUpdates(job.id, 'deploying')

    try {
      const outcome = await deployChange(target, job.id, {
        carried,
        io: opts.io,
        trigger: job.trigger,
        deferFailure: true,
      })
      ran = true

      // A service the deploy left is finished with, whatever became of the half that came
      // up: the merge stands and nothing more is owed. Marked first, so every branch below
      // moves only the services it actually brought up.
      if (outcome.plan) markUpdates(job.id, 'left-stopped', { services: outcome.plan.left.map((l) => l.service) })

      if (outcome.ok && outcome.up.length === 0) {
        // Nothing was running, so nothing was started and there is nothing to soak. The
        // Activity page has the story; nothing is announced.
      } else if (outcome.ok && outcome.healthy) {
        markUpdates(job.id, 'deployed', { services: outcome.up })
        // Passing the window is not the same as being fine. The failures a window misses
        // are the slow ones, so nothing reads `verified` until the soak has also passed.
        const soak = policy.deploy.soak_s
        if (soak > 0) {
          db.prepare(`UPDATE deploys SET recheck_at = ? WHERE id = ?`).run(
            new Date(Date.now() + soak * 1000).toISOString(),
            job.id,
          )
        } else {
          markUpdates(job.id, 'verified', { services: outcome.up })
          db.prepare(`UPDATE deploys SET status = 'verified' WHERE id = ?`).run(job.id)
        }
      } else {
        const failure: RollbackFailure | undefined = outcome.ok
          ? outcome.verdict?.kind === 'failed'
            ? { kind: 'verify', verdict: outcome.verdict }
            : undefined
          : outcome.commandFailure
            ? { kind: 'compose', evidence: outcome.commandFailure, reason: outcome.reason }
            : undefined
        // Reverting takes the entire change out, including the left half. But the host
        // is only rolled back if the recovery came back healthy on the previous version.
        const finalize = (result?: RollbackResult) =>
          db.transaction(() => {
            markUpdates(
              job.id,
              result?.reverted ? 'failed' : notLanded,
              !result?.reverted && outcome.plan ? { services: outcome.plan.up } : {},
            )
            db.prepare(`UPDATE deploys SET status = ?, healthy = ?, finished_at = ?, detail = CASE WHEN ? IS NULL THEN detail
                            ELSE COALESCE(detail || char(10), '') || ? END,
                            diagnosis = CASE WHEN json_extract(diagnosis, '$.remediation') = 'started' THEN json_set(diagnosis,
                              '$.remediation', 'finished', '$.resolution', json(?)) ELSE diagnosis END WHERE id = ?`).run(
              result?.recovered ? 'rolled-back' : 'failed',
              result?.recovered ? 1 : 0,
              new Date().toISOString(),
              result?.detail ?? null,
              result ? `${result.refused ? 'Not rolled back automatically — ' : ''}${result.detail}` : null,
              JSON.stringify({
                reverted: !!result?.reverted,
                recovered: !!result?.recovered,
                refused: result?.refused ?? !result,
              }),
              job.id,
            )
          })()
        if (failure && outcome.plan) {
          // deployChange has already persisted the remediation marker. A restart or a
          // throw anywhere on this path must not send this row through a second deploy.
          let logs: string | undefined
          if (failure.kind === 'verify') {
            logs = opts.io ? '' : await collectLogs(job.stack, outcome.plan.up, failure.verdict)
            db.prepare(`UPDATE deploys SET verdict = ?, diagnosis = json_set(diagnosis, '$.logs', ?) WHERE id = ?`).run(
              JSON.stringify(failure.verdict),
              logs,
              job.id,
            )
          }
          await handleFailure({
            prId: prIdFor(job.id),
            target,
            failure,
            plan: outcome.plan,
            logs,
            io: opts.io,
            journal: (entry) =>
              db
                .prepare(`UPDATE deploys SET diagnosis = json_set(diagnosis, '$.rollback', json(?)) WHERE id = ?`)
                .run(JSON.stringify(entry), job.id),
            finalize,
          })
        } else {
          finalize()
          await announceDeployFailure(target, outcome, job.trigger)
        }
      }
    } catch (err) {
      // Back to `pending`, so the next drain retries it once -- the same one retry
      // reclaimStale gives an attempt interrupted outright, and the same for a job an
      // operator pressed. The retry is what makes a throw after `rm -sf` survivable: it
      // re-runs this row, whose own recorded plan carries the service it removed. Only a
      // second throw is marked `error` and alerted.
      //
      // `attempts` was already counted by the claim. Adding one more here marked the very
      // first throw as `error`, so the retry promised above never happened.
      //
      // Never rethrow: one bad deploy must not abandon the rest of the queue, which is the
      // failure this module exists to prevent.
      const row = db.prepare(`SELECT status, diagnosis FROM deploys WHERE id = ?`).get(job.id) as
        | { status: string; diagnosis: string | null }
        | undefined
      // Transport and activity logging after finalization cannot turn a failed or
      // recovered deployment into a fresh attempt.
      if (row?.status !== 'running') {
        logEvent({
          level: 'error',
          kind: 'deploy',
          stack: job.stack,
          message: `could not report deploy of ${job.stack}`,
          detail: (err as Error).message.slice(0, 300),
        })
        return ran
      }
      if (remediationStarted(row.diagnosis)) {
        db.transaction(() => reclaimRow({ ...job, diagnosis: row.diagnosis }, 'restart', new Date().toISOString()))()
        await notifyInterruptedRollback(job.stack)
        return ran
      }
      db.prepare(`UPDATE deploys SET status = 'pending', detail = ? WHERE id = ?`).run(
        `attempt failed: ${(err as Error).message.slice(0, 200)}`,
        job.id,
      )
      logEvent({
        level: 'error',
        kind: 'deploy',
        stack: job.stack,
        message: `deploy attempt for ${job.stack} threw`,
        detail: (err as Error).message.slice(0, 300),
      })
      if (job.attempts >= MAX_ATTEMPTS) {
        db.prepare(`UPDATE deploys SET status = 'error', finished_at = ? WHERE id = ?`).run(
          new Date().toISOString(),
          job.id,
        )
        await notify({
          eventClass: 'broken',
          key: `shipshape:deploy:${job.stack}`,
          title: `shipshape: deploy of ${job.stack} could not be run`,
          body: `${(err as Error).message.slice(0, 300)}\n\nThe change stands on ${gitBranch()}. Try again from the update page, or deploy by hand.`,
          priority: 5,
          tags: ['rotating_light'],
        })
      }
    }
  }
  return ran
}

/**
 * The second look.
 *
 * A deploy that passed its window is `deployed`, not `verified`. The failures a window
 * catches are the fast ones -- a container that will not start, a healthcheck that never
 * goes green. The ones it misses are slow: a leak, a migration that half-finished, a
 * crash on the first real request an hour later. So every passing deploy is looked at
 * once more after the soak, and only then does the update read `verified`.
 *
 * Deliberately never rolls anything back. By this point real state has accrued -- a
 * database has been migrated, files have been written -- and reverting a version that
 * has been serving for half an hour is a decision with consequences a machine should not
 * take alone. It alerts and hands over.
 *
 * And a look that could not see is not a look. When docker cannot be asked, the soak is
 * postponed rather than decided: this used to read a socket error as every service gone
 * and page the operator that a healthy deploy had degraded.
 */
export async function runRechecks(
  opts: { observe?: (project: string, service: string) => Promise<ServiceObservation>; now?: () => number } = {},
): Promise<{ checked: number }> {
  const observe = opts.observe ?? inspectService
  const now = opts.now ?? Date.now
  const db = getDb()
  const due = db
    .prepare(
      `SELECT id, stack, services, snapshot FROM deploys
       WHERE recheck_at IS NOT NULL AND recheck_at <= ? AND status = 'deployed'`,
    )
    .all(new Date(now()).toISOString()) as {
    id: number
    stack: string
    services: string
    snapshot: string | null
  }[]
  if (due.length === 0) return { checked: 0 }

  for (const row of due) {
    const project = projectName(row.stack)
    // What came up, not everything the row names: a member left stopped was never started,
    // and looking at it would call a service nobody touched degraded.
    const services = recheckServices(row.services, row.snapshot)
    let obs: ServiceObservation[]
    try {
      obs = await Promise.all(services.map((svc) => observe(project, svc)))
    } catch (err) {
      if (!(err instanceof DockerUnreadable)) throw err
      // The deploy stays `deployed` and nobody is told anything is wrong, because nothing
      // was seen to be. Five minutes is long enough for a restarting daemon to come back
      // and short enough that the soak still means something when it does.
      db.prepare(`UPDATE deploys SET recheck_at = ? WHERE id = ?`).run(
        new Date(now() + 5 * 60 * 1000).toISOString(),
        row.id,
      )
      logEvent({
        level: 'warn',
        kind: 'deploy',
        stack: row.stack,
        message: `could not ask docker about ${row.stack}; looking again in 5 minutes`,
        detail: err.message,
      })
      continue
    }
    const bad = obs.filter(
      (o) => !o.found || o.state !== 'running' || o.health === 'unhealthy' || o.health === 'starting',
    )

    db.prepare(`UPDATE deploys SET recheck_at = NULL WHERE id = ?`).run(row.id)

    if (bad.length === 0) {
      db.prepare(`UPDATE deploys SET status = 'verified' WHERE id = ?`).run(row.id)
      markUpdates(row.id, 'verified', { services })
      logEvent({
        level: 'info',
        kind: 'deploy',
        stack: row.stack,
        message: `${row.stack} verified`,
        detail: `still healthy after the soak`,
      })
      continue
    }

    const detail = bad.map((b) => `${b.service}: ${b.found ? b.state : 'gone'}`).join('; ')
    // A row that left a service carries that service's sentence in its detail -- what compose
    // and docker start would each bring back -- and the left member's timeline reads it from
    // nowhere else. So the soak failure goes on a line of its own after it rather than over
    // it. A new line, not "; ": the digest quotes a deploy's last line, which is then still
    // the soak failure.
    if (readRecordedPlan(row.snapshot)?.left.length) {
      db.prepare(
        `UPDATE deploys SET status = 'degraded', detail = COALESCE(detail || char(10), '') || ? WHERE id = ?`,
      ).run(`soak failed — ${detail}`, row.id)
    } else {
      db.prepare(`UPDATE deploys SET status = 'degraded', detail = ? WHERE id = ?`).run(
        `soak failed — ${detail}`,
        row.id,
      )
    }
    logEvent({
      level: 'error',
      kind: 'deploy',
      stack: row.stack,
      message: `${row.stack} stopped being healthy after the deploy`,
      detail,
    })
    await notify({
      eventClass: 'broken',
      key: `shipshape:deploy:${row.stack}`,
      title: `shipshape: ${row.stack} degraded after deploying`,
      body:
        `The deploy of ${row.stack} passed its verify window and has since stopped being healthy.\n\n${detail}\n\n` +
        `Not rolled back: it has been running long enough to have changed state, so undoing it is your call.`,
      priority: 4,
      tags: ['rotating_light'],
    })
  }
  return { checked: due.length }
}

/** True when a soak is due, which keeps the loop awake long enough to run it. */
export function hasDueRechecks(): boolean {
  const row = getDb()
    .prepare(`SELECT COUNT(*) c FROM deploys WHERE recheck_at IS NOT NULL AND status = 'deployed'`)
    .get() as { c: number }
  return row.c > 0
}

/**
 * The updates a deploy row carried, with the versions each moves between.
 *
 * Through `deploy_updates` rather than the pull request, for the same reasons
 * `markUpdates` is: a retry carries one member, and a redeploy has no pull request.
 */
export function carriedUpdates(deployId: number): { service: string; from_tag: string; to_tag: string }[] {
  return getDb()
    .prepare(
      `SELECT u.service, u.from_tag, u.to_tag
         FROM deploy_updates du JOIN updates u ON u.id = du.update_id
        WHERE du.deploy_id = ? ORDER BY u.id`,
    )
    .all(deployId) as { service: string; from_tag: string; to_tag: string }[]
}

/** Statuses of an attempt that ended without the service healthy on what it brought up. */
const CARRY_FROM = new Set(['failed', 'error', 'rolled-back'])

/**
 * Statuses of an attempt that recorded a plan and never finished: still `running` because
 * the process died under it, `pending` again after a throw, or `superseded` by a newer merge
 * while it waited for that retry.
 */
const UNFINISHED = new Set(['running', 'pending', 'superseded'])

/**
 * The services shipshape's own earlier attempt left down, which this deploy puts back up
 * unless someone has visibly stopped them since.
 *
 * The rule that a deploy never starts a stopped service needs this one exception, or it
 * reads shipshape's damage back as an operator's decision. A change and a later one are
 * the shape: both deploys were rm-first, removed the old container, and failed
 * mid-"Recreate", leaving the service DOWN. The next merge on it, and Try again on the
 * DOWN alert that asked for exactly that, would both find no container and leave
 * it down, reporting "left stopped (no container)" about an outage shipshape caused.
 *
 * So, per service, the newest recorded plan that names it -- up or left -- decides. It is
 * carried when that plan brought it up, and either the plan is this very row (an attempt
 * interrupted after recording, now re-run), or the attempt never finished, or it failed
 * with nothing healthy on it: `failed`, `error`, or `rolled-back` with `healthy = 0`.
 * Newest-that-names-it breaks the chain, in execution order rather than enqueue order.
 * A plan that cannot be shown to precede the current attempt may veto, but cannot carry.
 *
 * Never finished includes another row's attempt, not only this one's. When shipshape dies
 * after an rm-first removed the container, that row sits in `running` for reclaimStale's
 * thirty minutes; a second deploy of the same service drained inside them used to find no
 * container, read shipshape's own outage as a stop, and go terminal as Left stopped. A plan
 * that was recorded and never finished meant that service to be up -- and if its attempt
 * is in fact still running, it is bringing the service up anyway.
 * Remediation rows cannot carry: an unresolved refusal must not become permission
 * on the next deploy. Operator rollback attempts do not carry either, nor do rows
 * with no plan.
 *
 * Carried does not mean started regardless: `planRun` still leaves a carried service that
 * is paused, removing, or exited under a restart policy that would otherwise be restarting
 * it, because that is someone stopping it after shipshape's attempt.
 */
export function carriedFor(stack: string, services: readonly string[], deployId: number): Set<string> {
  const db = getDb()
  const current = db.prepare(`SELECT started_at FROM deploys WHERE id = ? AND status = 'running'`).get(deployId) as
    | { started_at: string | null }
    | undefined
  const claimedAt = Date.parse(current?.started_at ?? '')
  const rows = db
    .prepare(
      `SELECT id, status, healthy, snapshot, started_at, attempts,
              CASE WHEN trigger = 'rollback' THEN 'rollback' WHEN json_valid(diagnosis)
                THEN COALESCE(json_extract(diagnosis, '$.remediation'),
                  CASE WHEN json_type(diagnosis, '$.commandFailure') = 'object' THEN 'command-failed' END) END AS remediation
       FROM deploys
        WHERE stack = ? AND snapshot IS NOT NULL`,
    )
    .iterate(stack) as Iterable<{
    id: number
    status: string
    healthy: number
    snapshot: string
    started_at: string | null
    attempts: number
    remediation: string | null
  }>
  const latest = new Map<string, { at: number; carry: boolean }>()
  for (const row of rows) {
    const plan = readRecordedPlan(row.snapshot)
    if (!plan) continue
    const recordedAt = Date.parse(plan.at)
    // A re-claim overwrites started_at, even if sync puts the job back without using an attempt.
    // A legacy plan with no trustworthy time may veto; it must never authorize a start.
    const startedAt =
      row.attempts <= 1 && row.status !== 'pending' && row.status !== 'superseded'
        ? Date.parse(row.started_at ?? '')
        : NaN
    const at = Number.isFinite(recordedAt) ? recordedAt : Number.isFinite(startedAt) ? startedAt : Infinity
    // For an unclaimed job, still withhold permission from a later intent.
    const precedesClaim = Number.isFinite(claimedAt) ? at <= claimedAt : row.id <= deployId
    const eligible =
      Number.isFinite(at) &&
      precedesClaim &&
      !row.remediation &&
      (row.id === deployId || UNFINISHED.has(row.status) || (CARRY_FROM.has(row.status) && row.healthy === 0))
    for (const s of services) {
      const up = plan.up.includes(s)
      if (!up && !plan.left.some((l) => l.service === s)) continue
      const previous = latest.get(s)
      if (previous && previous.at > at) continue
      // If clocks cannot separate two plans, a veto wins the tie regardless of row ID.
      latest.set(s, { at, carry: up && eligible && (previous?.at !== at || previous.carry) })
    }
  }
  return new Set(services.filter((s) => latest.get(s)?.carry))
}

/** The pull request a deploy row belongs to. */
function prIdFor(deployId: number): number {
  const row = getDb().prepare(`SELECT pr_id FROM deploys WHERE id = ?`).get(deployId) as
    | { pr_id: number | null }
    | undefined
  return row?.pr_id ?? 0
}

/**
 * The failing service's own words.
 *
 * An alert that says "unhealthy" and nothing else sends the operator to a terminal to
 * find out what every alert should already have told them. The container has been
 * saying why the whole time; nothing was reading it.
 */
async function collectLogs(stack: string, services: string[], verdict: Verdict): Promise<string> {
  const failing =
    verdict.kind === 'failed' || verdict.kind === 'degraded'
      ? [...new Set(verdict.findings.map((f) => f.service))]
      : services
  const project = projectName(stack)
  const since = new Date(Date.now() - 10 * 60 * 1000).toISOString()
  const parts: string[] = []
  for (const service of failing.slice(0, 2)) {
    // Diagnosis is a courtesy on an alert that is going out regardless. A docker that
    // cannot be read here costs this service's logs, never the alert or the rollback.
    let obs: ServiceObservation
    try {
      obs = await inspectService(project, service)
    } catch {
      continue
    }
    if (obs.healthLog.length > 0) {
      parts.push(`${service} healthcheck:\n${obs.healthLog.join('\n')}`)
    }
    if (obs.id) {
      const logs = await captureLogs(obs.id, since, 60).catch(() => '')
      if (logs.trim()) parts.push(`${service}:\n${logs.trim()}`)
    }
  }
  return parts.join('\n\n').slice(0, 4000)
}

/**
 * Move the updates a deploy carried to a lifecycle state.
 *
 * It follows `deploy_updates` -- what this row carried -- and not the pull request the row
 * belongs to. Those were treated as the same thing, and they are not. A retry links the
 * one update it was pressed on, so marking through the pull request moved every sibling
 * in its group as well. A redeploy of a rolling tag has no pull request at all, so it
 * moved nothing, and the update never left the state it was pressed in. And a deploy
 * that brings up only part of a group has to move its services separately, which a join
 * on the pull request cannot say.
 *
 * `services` narrows it to the updates for those services. An empty list moves nothing:
 * a caller that brought no service up must never be read as meaning all of them.
 */
export function markUpdates(deployId: number, state: string, opts: { services?: readonly string[] } = {}): void {
  if (opts.services && opts.services.length === 0) return
  const list = opts.services ? JSON.stringify([...opts.services]) : null
  getDb()
    .prepare(
      `UPDATE updates SET state = ?, updated_at = ?
        WHERE id IN (SELECT du.update_id FROM deploy_updates du JOIN updates u ON u.id = du.update_id
                      WHERE du.deploy_id = ? AND (? IS NULL OR u.service IN (SELECT value FROM json_each(?))))`,
    )
    .run(state, new Date().toISOString(), deployId, list, list)
}
