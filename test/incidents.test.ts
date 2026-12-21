import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'

/**
 * The incident channel: keyed messages to a webhook receiver, resolved
 * silently, and kept for retry when the router cannot take them.
 */

const root = mkdtempSync(join(tmpdir(), 'shipshape-incidents-'))
process.env.DATA_DIR = root
process.env.NOTIFY_URL = 'http://n8n.invalid/webhook/notify'
process.env.NOTIFY_TOKEN = 'k'
process.env.POLICY_FILE = join(root, 'policy.yaml')
writeFileSync(process.env.POLICY_FILE, 'notify:\n  sinks:\n    - { type: webhook }\n')
delete process.env.SMTP_URL

let up = true
const wire: Record<string, unknown>[] = []
globalThis.fetch = (async (_url: unknown, init: { body: unknown; headers: Record<string, string> }) => {
  assert.equal(init.headers.authorization, 'Bearer k')
  if (!up) throw new Error('connect ECONNREFUSED')
  wire.push(JSON.parse(String(init.body)))
  return new Response('ok', { status: 200 })
}) as unknown as typeof fetch

const { getDb } = await import('../src/db/index.ts')
const { notify, resolveIncident, retryPendingIncidents } = await import('../src/notify/index.ts')

after(() => rmSync(root, { recursive: true, force: true }))
beforeEach(() => {
  getDb().exec(`DELETE FROM incidents; DELETE FROM events;`)
  wire.length = 0
  up = true
})

test('a keyed alert is a firing incident from shipshape', async () => {
  await notify({ key: 'shipshape:sync', title: 'sync blocked', body: 'why', priority: 4 })
  assert.deepEqual(wire, [
    {
      key: 'shipshape:sync',
      source: 'shipshape',
      title: 'sync blocked',
      message: 'why',
      priority: 4,
      status: 'firing',
    },
  ])
})

test('resolving something that was never opened sends nothing', async () => {
  await resolveIncident('shipshape:deploy:never')
  assert.equal(wire.length, 0)
})

test('resolving an open incident sends one bare resolution, once', async () => {
  await notify({ key: 'shipshape:deploy:app', title: 'deploy failed', body: 'x', priority: 4 })
  await resolveIncident('shipshape:deploy:app')
  await resolveIncident('shipshape:deploy:app')
  assert.equal(wire.length, 2)
  assert.deepEqual(wire[1], { key: 'shipshape:deploy:app', source: 'shipshape', status: 'resolved' })
})

test('an unkeyed message is a one-shot event', async () => {
  await notify({ title: 'note', body: 'y' })
  assert.equal(wire[0]!.status, 'event')
  assert.equal((getDb().prepare(`SELECT COUNT(*) c FROM incidents`).get() as { c: number }).c, 0)
})

test('a sink only hears the events it asks for', async () => {
  writeFileSync(process.env.POLICY_FILE!, 'notify:\n  sinks:\n    - { type: webhook, events: [decision] }\n')
  await notify({ key: 'shipshape:sync', title: 'sync blocked', body: 'why', priority: 4 })
  assert.equal(wire.length, 0, 'a system message is not a decision')
  await notify({ key: 'shipshape:decision:x', title: 'x 1 -> 2', body: 'Ship?', priority: 3, eventClass: 'decision' })
  assert.equal(wire.length, 1)
  assert.equal(wire[0]!.key, 'shipshape:decision:x')
  writeFileSync(process.env.POLICY_FILE!, 'notify:\n  sinks:\n    - { type: webhook }\n')
})

test('with no sinks configured nothing is sent', async () => {
  writeFileSync(process.env.POLICY_FILE!, 'notify:\n  sinks: []\n')
  await notify({ key: 'shipshape:sync', title: 'sync blocked', body: 'why' })
  assert.equal(wire.length, 0)
  writeFileSync(process.env.POLICY_FILE!, 'notify:\n  sinks:\n    - { type: webhook }\n')
})

test('a send the router cannot take is retried on the next tick, latest state winning', async () => {
  up = false
  await notify({ key: 'shipshape:budget', title: 'budget spent', body: 'a', priority: 4 })
  await resolveIncident('shipshape:budget')
  assert.equal(wire.length, 0)
  up = true
  assert.equal(await retryPendingIncidents(), 1)
  assert.deepEqual(wire, [{ key: 'shipshape:budget', source: 'shipshape', status: 'resolved' }])
  assert.equal(await retryPendingIncidents(), 0)
})

test('a webhook can succeed after ten seconds and times out at sixty', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 60_000)
    const controller = new AbortController()
    setTimeout(() => controller.abort(), ms)
    return controller.signal
  })
  let finish!: (response: Response) => void
  t.mock.method(
    globalThis,
    'fetch',
    ((_url: unknown, init: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        finish = resolve
        init.signal!.addEventListener('abort', () => reject(new Error('timeout')))
      })) as typeof fetch,
  )
  const slow = notify({ key: 'slow', title: 'slow', body: 'x' })
  await Promise.resolve()
  t.mock.timers.tick(10_001)
  finish(new Response('ok'))
  await slow
  assert.equal(
    (getDb().prepare('SELECT pending FROM incidents WHERE key = ?').get('slow') as { pending: string | null }).pending,
    null,
  )
  const hung = notify({ key: 'hung', title: 'hung', body: 'x' })
  await Promise.resolve()
  t.mock.timers.tick(59_999)
  assert.equal(
    (getDb().prepare('SELECT attempts FROM incidents WHERE key = ?').get('hung') as { attempts: number }).attempts,
    0,
  )
  t.mock.timers.tick(1)
  await hung
  assert.equal(
    (getDb().prepare('SELECT attempts FROM incidents WHERE key = ?').get('hung') as { attempts: number }).attempts,
    1,
  )
})

test('a drain stops when another full attempt no longer fits', async (t) => {
  up = false
  await notify({ key: 'one', title: 'one', body: 'x' })
  await notify({ key: 'two', title: 'two', body: 'x' })
  let now = 0
  t.mock.method(performance, 'now', () => now)
  let calls = 0
  t.mock.method(globalThis, 'fetch', (async () => {
    calls++
    now += 5_001
    return new Response('ok')
  }) as typeof fetch)
  assert.equal(await retryPendingIncidents(), 1)
  assert.equal(calls, 1)
  assert.equal(
    (getDb().prepare('SELECT COUNT(*) c FROM incidents WHERE pending IS NOT NULL').get() as { c: number }).c,
    1,
  )
})

test('a drain gives up waiting when a full attempt no longer fits and does not block later sends', async (t) => {
  up = false
  await notify({ key: 'pending', title: 'pending', body: 'x' })
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  t.mock.method(performance, 'now', () => Date.now())
  let finish!: (response: Response) => void
  const held = new Promise<Response>((resolve) => {
    finish = resolve
  })
  const keys: string[] = []
  t.mock.method(globalThis, 'fetch', ((_url: unknown, init: RequestInit) => {
    const { key } = JSON.parse(String(init.body))
    keys.push(key)
    return key === 'held' ? held : Promise.resolve(new Response('ok'))
  }) as typeof fetch)

  const running = notify({ key: 'held', title: 'held', body: 'x' })
  await Promise.resolve()
  const drain = retryPendingIncidents()
  let sent: number | undefined
  void drain.then((count) => {
    sent = count
  })
  const later = notify({ key: 'later', title: 'later', body: 'x' })
  try {
    t.mock.timers.tick(4_999)
    await setImmediate()
    assert.equal(sent, undefined, 'the drain can still acquire the lock')
    t.mock.timers.tick(1)
    await setImmediate()
    assert.equal(sent, 0, 'the drain returns while the lock is still held')
    assert.deepEqual(keys, ['held'])
  } finally {
    finish(new Response('ok'))
    await Promise.all([running, drain, later])
  }
  assert.deepEqual(keys, ['held', 'later'])
  assert.equal(await retryPendingIncidents(), 1)
  assert.deepEqual(keys, ['held', 'later', 'pending'])
})

test('superseded queued updates send only the latest payload once before the next tick', async (t) => {
  let finish!: (response: Response) => void
  const held = new Promise<Response>((resolve) => {
    finish = resolve
  })
  const titles: string[] = []
  let fail = true
  t.mock.method(globalThis, 'fetch', ((_url: unknown, init: RequestInit) => {
    const { title } = JSON.parse(String(init.body))
    titles.push(title)
    if (title === 'held') return held
    return Promise.resolve(fail ? new Response('unavailable', { status: 503 }) : new Response('ok'))
  }) as typeof fetch)

  const running = notify({ key: 'held', title: 'held', body: 'x' })
  await Promise.resolve()
  const queued = ['superseded', 'latest', 'latest'].map((title) => notify({ key: 'race', title, body: 'x' }))
  finish(new Response('ok'))
  await Promise.all([running, ...queued])
  assert.deepEqual(titles, ['held', 'latest'])
  const row = getDb().prepare('SELECT pending, attempts FROM incidents WHERE key = ?').get('race') as {
    pending: string
    attempts: number
  }
  assert.equal(JSON.parse(row.pending).title, 'latest')
  assert.equal(row.attempts, 1)
  fail = false
  assert.equal(await retryPendingIncidents(), 1)
  assert.deepEqual(titles, ['held', 'latest', 'latest'])
})

test('in-flight firing cannot erase a newer resolution and sends are serialized', async (t) => {
  let finish!: (response: Response) => void
  const bodies: string[] = []
  t.mock.method(globalThis, 'fetch', ((_url: unknown, init: RequestInit) => {
    bodies.push(String(init.body))
    if (bodies.length === 1)
      return new Promise<Response>((resolve) => {
        finish = resolve
      })
    return Promise.resolve(new Response('ok'))
  }) as typeof fetch)
  const firing = notify({ key: 'race', title: 'failure', body: 'x' })
  await Promise.resolve()
  const resolution = resolveIncident('race')
  const retry = retryPendingIncidents()
  await Promise.resolve()
  assert.equal(bodies.length, 1)
  finish(new Response('ok'))
  await Promise.all([firing, resolution, retry])
  assert.deepEqual(
    bodies.map((body) => JSON.parse(body).status),
    ['firing', 'resolved'],
  )
  assert.equal(
    (getDb().prepare('SELECT pending FROM incidents WHERE key = ?').get('race') as { pending: string | null }).pending,
    null,
  )
})
