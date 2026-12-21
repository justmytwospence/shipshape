import { mcpEnabled } from '../../env.ts'
import type { Sink } from '../../policy-schema.ts'
import { getDb } from '../../db/index.ts'
import { logEvent } from '../../events.ts'
import type { IncidentAction, IncidentStatus, Message, Priority } from '../types.ts'
import { userAgent } from '../../version.ts'

/**
 * The webhook sink: an incident posted as JSON to any URL. A receiver that keeps one
 * message per `key` can edit it in place and remove it on `status: 'resolved'`. An
 * incident carries a stable `key`; a later message with the same key edits it, and
 * `status: 'resolved'` closes it silently. Recovery is
 * never a message of its own: silence means healthy.
 *
 * Delivery is at least once. An incident that cannot be handed over is kept in the
 * database and retried on the next loop tick (`retryPendingIncidents`), latest state per
 * key winning, so a receiver restart does not drop a failure.
 */

type WebhookSink = Extract<Sink, { type: 'webhook' }>
type Endpoint = { url: string; token: string | null }
type Release = () => void
type Waiter = (release: Release) => void

const ATTEMPT_TIMEOUT_MS = 60_000
const DRAIN_BUDGET_MS = 65_000
const endpointQueues = new Map<string, Set<Waiter>>()

/** Hand the endpoint to waiters in arrival order; a drain can leave the queue without taking the lock. */
function acquireEndpoint(url: string, waitUntil?: number): Promise<Release | undefined> {
  const queue = endpointQueues.get(url)
  if (!queue) {
    const waiters = new Set<Waiter>()
    endpointQueues.set(url, waiters)
    const release = () => {
      const next = waiters.values().next().value
      if (next) {
        waiters.delete(next)
        next(release)
      } else endpointQueues.delete(url)
    }
    return Promise.resolve(release)
  }
  return new Promise((resolve) => {
    const ready: Waiter = (release) => {
      clearTimeout(timer)
      resolve(release)
    }
    const timer =
      waitUntil === undefined
        ? undefined
        : setTimeout(
            () => {
              queue.delete(ready)
              resolve(undefined)
            },
            Math.ceil(waitUntil - performance.now()),
          )
    queue.add(ready)
  })
}

async function serialized<T>(url: string, fn: () => Promise<T>, waitUntil?: number): Promise<T | undefined> {
  const release = await acquireEndpoint(url, waitUntil)
  if (!release) return
  try {
    return await fn()
  } finally {
    release()
  }
}

/** Where to post, and the bearer if one is set. A token is optional: unset, no Authorization header is sent. */
export function endpointOf(sink: Pick<WebhookSink, 'url_env' | 'token_env'>): Endpoint | null {
  const url = process.env[sink.url_env] ?? ''
  const token = process.env[sink.token_env] ?? ''
  return url ? { url, token: token || null } : null
}

interface Payload {
  key?: string
  source: 'shipshape'
  title?: string
  message?: string
  priority?: Priority
  status: IncidentStatus
  click?: string
  actions?: IncidentAction[]
  /** With `resolved`: the receiver deletes the message instead of editing it. */
  redact?: boolean
}

/** Retry and roll back, for `shipshape:deploy:<stack>`; shipshape decides at tap time. */
export function deployActions(key: string | undefined): IncidentAction[] | undefined {
  const m = key?.match(/^shipshape:deploy:(.+)$/)
  if (!m || !mcpEnabled()) return undefined
  const stack = m[1]!
  return [
    { emoji: '🔁', label: 'retry', do: { target: 'shipshape', verb: 'retry', stack } },
    { emoji: '⏪', label: 'roll back', do: { target: 'shipshape', verb: 'rollback', stack } },
  ]
}

export async function sendIncident(sink: WebhookSink, opts: Message): Promise<void> {
  const ep = endpointOf(sink)
  if (!ep) return
  const status: IncidentStatus = opts.status ?? (opts.key ? 'firing' : 'event')
  const db = getDb()
  const row = opts.key
    ? (db.prepare(`SELECT open FROM incidents WHERE key = ?`).get(opts.key) as { open: number } | undefined)
    : undefined
  // Only resolve what this process opened (or a restart remembered): the receiver would
  // ignore it anyway, and this keeps every healthy sync and deploy off the wire.
  if (status === 'resolved' && !row?.open) return

  const payload: Payload =
    status === 'resolved'
      ? { key: opts.key, source: 'shipshape', status, ...(opts.redact ? { redact: true } : {}) }
      : {
          key: opts.key,
          source: 'shipshape',
          title: opts.title,
          message: opts.body,
          priority: opts.priority ?? 3,
          status,
          click: opts.click,
          actions: opts.actions ?? deployActions(opts.key),
        }
  const slot = opts.key ?? `~event:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`
  const pending = JSON.stringify(payload)
  db.prepare(
    `INSERT INTO incidents (key, open, pending, attempts, updated_at) VALUES (?, ?, ?, 0, ?)
     ON CONFLICT(key) DO UPDATE SET open = excluded.open, pending = excluded.pending,
       attempts = 0, updated_at = excluded.updated_at`,
  ).run(slot, status === 'firing' ? 1 : 0, pending, new Date().toISOString())
  await serialized(ep.url, () => deliver(ep, slot, { immediatePayload: pending }))
}

async function deliver(
  ep: Endpoint,
  slot: string,
  attempt: { immediatePayload: string } | { latestStart: number },
): Promise<boolean | null> {
  const row = getDb().prepare(`SELECT pending, attempts FROM incidents WHERE key = ?`).get(slot) as
    | { pending: string | null; attempts: number }
    | undefined
  // Skip superseded callbacks. If another callback or drain tried these same bytes and
  // failed, leave them for the next tick rather than repeatedly sending them from the queue.
  if (!row?.pending) return null
  if ('immediatePayload' in attempt && (row.pending !== attempt.immediatePayload || row.attempts > 0)) return null
  if ('latestStart' in attempt && performance.now() > attempt.latestStart) return null
  const { pending } = row
  try {
    const res = await fetch(ep.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': userAgent(),
        ...(ep.token ? { authorization: `Bearer ${ep.token}` } : {}),
      },
      body: pending,
      signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
    })
    if (!res.ok) throw new Error(`${res.status} ${await res.text().catch(() => '')}`.slice(0, 200))
    const db = getDb()
    if (slot.startsWith('~event:')) db.prepare(`DELETE FROM incidents WHERE key = ? AND pending = ?`).run(slot, pending)
    else db.prepare(`UPDATE incidents SET pending = NULL WHERE key = ? AND pending = ?`).run(slot, pending)
    return true
  } catch (err) {
    // A missed notification must never break the operation that triggered it. It stays
    // pending and the next tick tries again.
    getDb().prepare(`UPDATE incidents SET attempts = attempts + 1 WHERE key = ? AND pending = ?`).run(slot, pending)
    logEvent({
      level: 'warn',
      kind: 'system',
      message: 'notification webhook unreachable; will retry',
      detail: (err as Error).message,
    })
    return false
  }
}

/** Hand over whatever earlier sends could not. Called once per loop tick. */
export async function retryPendingIncidents(sink: Pick<WebhookSink, 'url_env' | 'token_env'>): Promise<number> {
  const ep = endpointOf(sink)
  if (!ep) return 0
  const latestStart = performance.now() + DRAIN_BUDGET_MS - ATTEMPT_TIMEOUT_MS
  const sent = await serialized(
    ep.url,
    async () => {
      // The lock may have been handed over before the timer had a chance to run.
      if (performance.now() > latestStart) return 0
      const db = getDb()
      // Give up on a one-shot event after a day of failures; a keyed state is kept until it
      // goes through, because the latest state of a condition is still true.
      db.prepare(`DELETE FROM incidents WHERE key LIKE '~event:%' AND attempts > 1440`).run()
      const rows = db
        .prepare(`SELECT key FROM incidents WHERE pending IS NOT NULL ORDER BY updated_at LIMIT 20`)
        .all() as {
        key: string
      }[]
      let count = 0
      for (const { key } of rows) {
        if (performance.now() > latestStart) break
        const result = await deliver(ep, key, { latestStart })
        if (result === false) break
        if (result === true) count++
      }
      return count
    },
    latestStart,
  )
  return sent ?? 0
}
