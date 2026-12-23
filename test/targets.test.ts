import { test, beforeEach, after, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * What a service is offered when its upstream releases more often than the cooldown.
 *
 * minuspod sat on 2.101.26 for five weeks while forty releases came out: each one replaced
 * the last while it was still cooling down, so nothing was ever old enough. The scan now
 * offers the newest that is old enough beside the newest, and one of them ships.
 */

const dir = mkdtempSync(join(tmpdir(), 'shipshape-targets-'))
const repo = join(dir, 'repo')
process.env.DATA_DIR = join(dir, 'data')
process.env.REPO_DIR = repo
process.env.GITHUB_REPO = 'me/homelab'
process.env.POLICY_FILE = join(dir, 'policy.yaml')
for (const k of ['ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'LLM_BASE_URL', 'NOTIFY_URL']) delete process.env[k]
after(() => rmSync(dir, { recursive: true, force: true }))

const { getDb } = await import('../src/db/index.ts')
const { loadPolicy } = await import('../src/config.ts')
const { persist } = await import('../src/scan/persist.ts')
const { scanRepo } = await import('../src/compose/scan.ts')
const { newerTags } = await import('../src/versions/compare.ts')
const { eligibleGroups, groupStatus, statusesFor } = await import('../src/gitops/eligible.ts')
const { currentDecisions, holdsForUpdate } = await import('../src/updates/holds.ts')
const { retireSiblings } = await import('../src/updates/overtaken.ts')
const { updateView } = await import('../src/updates/view.ts')
const { pendingAnalysis } = await import('../src/analyze/run.ts')

const DAY = 24 * 60 * 60_000
const T0 = Date.parse('2026-11-14T03:00:00Z')

interface Release {
  tag: string
  /** Day it was published, counted from T0. */
  day: number
}
interface Svc {
  name: string
  image: string
  tag: string
  labels?: Record<string, string>
}
interface Row {
  id: number
  service: string
  from_tag: string
  to_tag: string
  state: string
  detail: string | null
}

const compose = (stack: string, services: Svc[]) => {
  mkdirSync(join(repo, stack), { recursive: true })
  const body = services.map((s) => {
    const labels = Object.entries({ 'shipshape.watch': 'true', ...s.labels }).map(([k, v]) => `      ${k}: '${v}'`)
    return `  ${s.name}:\n    image: ${s.image}:${s.tag}\n    labels:\n${labels.join('\n')}`
  })
  writeFileSync(join(repo, stack, 'docker-compose.yaml'), `services:\n${body.join('\n')}\n`)
}

const policy = (text = '') => writeFileSync(process.env.POLICY_FILE!, `paused: false\n${text}`)

/** One scan of one service: what \`detect\` would have found, folded into the database. */
async function scan(stack: string, service: string, releases: Release[]): Promise<string> {
  const svc = scanRepo(repo, []).find((s) => s.stack === stack && s.service === service)!
  const out = releases.filter((r) => T0 + r.day * DAY <= Date.now())
  const candidates = newerTags({
    currentTag: svc.ref!.tag!,
    availableTags: out.map((r) => r.tag),
    kind: 'semver-variant',
    tagInclude: '^\\d{1,3}\\.\\d+\\.\\d+-cpu$',
  })
  const observed = out.map((r) => ({ tag: r.tag, publishedAt: new Date(T0 + r.day * DAY).toISOString() }))
  const newest = candidates[0]
  return persist(
    svc,
    newest
      ? { status: 'update', ...newest, via: 'registry', observed, candidates }
      : { status: 'up-to-date', via: 'registry', observed },
    loadPolicy().policy,
  )
}

/** The updates a ship pass would ship now. */
const ready = () =>
  eligibleGroups(loadPolicy().policy)
    .filter((g) => groupStatus(statusesFor(g, loadPolicy().policy)) === 'ready')
    .flatMap((g) => g.members)

const live = (service = 'minuspod') =>
  getDb()
    .prepare(
      `SELECT id, service, from_tag, to_tag, state, detail FROM updates
        WHERE service = ? AND state IN ('detected', 'frozen') ORDER BY to_tag`,
    )
    .all(service) as Row[]
const offered = (service?: string) => live(service).map((r) => r.to_tag)
const idOf = (tag: string, service?: string) => live(service).find((r) => r.to_tag === tag)!.id
const setState = (id: number, state: string) =>
  getDb().prepare(`UPDATE updates SET state = ?, updated_at = ? WHERE id = ?`).run(state, new Date().toISOString(), id)

const POD = (tag: string, labels?: Record<string, string>): Svc => ({
  name: 'minuspod',
  image: 'ttlequals0/minuspod',
  tag,
  labels: { 'shipshape.pattern': 'semver-variant', ...labels },
})

/** 2.101.1-cpu on day 1, 2.101.2-cpu on day 2, ... */
const daily = (n: number): Release[] => Array.from({ length: n }, (_, i) => ({ tag: `2.101.${i + 1}-cpu`, day: i + 1 }))

const clock = (t: TestContext, day: number) => {
  t.mock.timers.enable({ apis: ['Date'], now: T0 + day * DAY })
  return (d: number) => t.mock.timers.setTime(T0 + d * DAY)
}

beforeEach(() => {
  rmSync(repo, { recursive: true, force: true })
  mkdirSync(repo, { recursive: true })
  const db = getDb()
  for (const t of [
    'security_fixes',
    'security_incidents',
    'exposures',
    'updates',
    'verdicts',
    'images',
    'tags_seen',
    'events',
  ]) {
    db.prepare(`DELETE FROM ${t}`).run()
  }
  policy()
})

test('a service whose upstream releases daily moves daily, a week behind', async (t) => {
  const go = clock(t, 0)
  let current = '2.101.0-cpu'
  const shipped: [number, string][] = []
  for (let day = 1; day <= 20; day++) {
    go(day)
    compose('minuspod', [POD(current)])
    await scan('minuspod', 'minuspod', daily(40))
    assert.ok(live().length <= 2, 'the newest and the one that is old enough, never a backlog')
    const out = ready()
    assert.ok(out.length <= 1, 'one version of a service at a time')
    if (!out[0]) continue
    shipped.push([day, out[0].to_tag])
    setState(out[0].id, 'merged')
    retireSiblings(out)
    current = out[0].to_tag
  }
  assert.deepEqual(
    shipped,
    Array.from({ length: 13 }, (_, i) => [i + 8, `2.101.${i + 1}-cpu`]),
  )
})

test('catching up goes straight to the newest old enough, and is reviewed over that range', async (t) => {
  clock(t, 30)
  compose('minuspod', [POD('2.101.0-cpu')])
  await scan('minuspod', 'minuspod', daily(30))
  assert.deepEqual(offered(), ['2.101.23-cpu', '2.101.30-cpu'])
  assert.deepEqual(
    ready().map((m) => [m.from_tag, m.to_tag]),
    [['2.101.0-cpu', '2.101.23-cpu']],
  )
  // Only what ships next is read: the newest will be read over a different range later.
  assert.deepEqual(
    pendingAnalysis(10).map((p) => [p.from_tag, p.to_tag]),
    [['2.101.0-cpu', '2.101.23-cpu']],
  )
  assert.equal(updateView(idOf('2.101.30-cpu'))!.shipWhy, 'after 2.101.23-cpu')
})

test('a second scan changes nothing', async (t) => {
  clock(t, 30)
  compose('minuspod', [POD('2.101.0-cpu')])
  await scan('minuspod', 'minuspod', daily(30))
  const before = live()
  const events = () => (getDb().prepare(`SELECT COUNT(*) AS n FROM events`).get() as { n: number }).n
  const said = events()
  assert.equal(await scan('minuspod', 'minuspod', daily(30)), 'unchanged')
  assert.deepEqual(live(), before)
  assert.equal(events(), said)
})

test('one release: a single update that waits out its cooldown and ships', async (t) => {
  const go = clock(t, 2)
  const one = [{ tag: '2.101.1-cpu', day: 1 }]
  compose('minuspod', [POD('2.101.0-cpu')])
  await scan('minuspod', 'minuspod', one)
  const [row] = live()
  assert.deepEqual(offered(), ['2.101.1-cpu'])
  assert.deepEqual(ready(), [])
  assert.deepEqual(holdsForUpdate(row!.id)!.status, { status: 'waiting', why: 'cooldown: 6 days left' })
  go(8)
  await scan('minuspod', 'minuspod', one)
  assert.deepEqual(live(), [row], 'the same update')
  assert.deepEqual(
    ready().map((m) => m.id),
    [row!.id],
  )
})

test('nothing old enough: only the newest is offered, and it replaces the last', async (t) => {
  const go = clock(t, 3)
  compose('minuspod', [POD('2.101.0-cpu')])
  await scan('minuspod', 'minuspod', daily(40))
  go(4)
  await scan('minuspod', 'minuspod', daily(40))
  assert.deepEqual(offered(), ['2.101.4-cpu'])
  assert.deepEqual(ready(), [])
})

test('you can still ship the newest, and then the older one is not also shipped', async (t) => {
  clock(t, 30)
  compose('minuspod', [POD('2.101.0-cpu')])
  await scan('minuspod', 'minuspod', daily(30))
  getDb().prepare(`UPDATE updates SET approved_at = ? WHERE id = ?`).run(new Date().toISOString(), idOf('2.101.30-cpu'))
  const out = ready()
  assert.deepEqual(
    out.map((m) => m.to_tag),
    ['2.101.30-cpu'],
  )
  setState(out[0]!.id, 'merged')
  assert.deepEqual(retireSiblings(out), [{ stack: 'minuspod', service: 'minuspod' }])
  assert.deepEqual(offered(), [])
})

test('a skipped version is not replaced by an older one, and stays skipped as the service moves up', async (t) => {
  const go = clock(t, 30)
  compose('minuspod', [POD('2.101.0-cpu')])
  await scan('minuspod', 'minuspod', daily(30))
  setState(idOf('2.101.23-cpu'), 'skipped')
  await scan('minuspod', 'minuspod', daily(30))
  assert.deepEqual(offered(), ['2.101.30-cpu'], 'not 2.101.22')

  // Skip the newest too. The next day's candidate ships, from which 2.101.30 is refused still.
  setState(idOf('2.101.30-cpu'), 'skipped')
  go(31)
  await scan('minuspod', 'minuspod', daily(30))
  assert.deepEqual(offered(), ['2.101.24-cpu'])
  setState(idOf('2.101.24-cpu'), 'merged')
  compose('minuspod', [POD('2.101.24-cpu')])
  go(40)
  assert.equal(await scan('minuspod', 'minuspod', daily(30)), 'dismissed')
  assert.deepEqual(offered(), [])
  const carried = getDb()
    .prepare(`SELECT state FROM updates WHERE from_tag = '2.101.24-cpu' AND to_tag = '2.101.30-cpu'`)
    .get() as { state: string }
  assert.equal(carried.state, 'skipped', 'where Retry can find it')
})

test('a version put back on offer starts afresh', async (t) => {
  const go = clock(t, 1)
  compose('minuspod', [POD('2.101.0-cpu')])
  await scan('minuspod', 'minuspod', daily(40))
  getDb().prepare(`UPDATE updates SET approved_at = 'x', decision_since = 'x'`).run()
  go(2)
  await scan('minuspod', 'minuspod', daily(40))
  go(8)
  await scan('minuspod', 'minuspod', daily(40))
  const row = getDb()
    .prepare(`SELECT state, detected_at, approved_at, decision_since FROM updates WHERE to_tag = '2.101.1-cpu'`)
    .get()
  assert.deepEqual(
    { ...(row as object) },
    { state: 'detected', detected_at: new Date(T0 + 8 * DAY).toISOString(), approved_at: null, decision_since: null },
  )
})

test('a hold on the one old enough is the only question, and the newest does not go round it', async (t) => {
  clock(t, 30)
  compose('minuspod', [POD('2.101.0-cpu')])
  await scan('minuspod', 'minuspod', daily(30))
  getDb()
    .prepare(
      `INSERT INTO verdicts (image, from_tag, to_tag, recommendation, confidence, breaking_changes, created_at)
       SELECT image, from_tag, to_tag, 'block', 'high', '["it broke"]', 'now' FROM updates`,
    )
    .run()
  assert.deepEqual(ready(), [])
  assert.deepEqual(
    currentDecisions().map((d) => d.members.map((m) => m.to_tag)),
    [['2.101.23-cpu']],
  )
})

test('a service that always asks is offered the newest only', async (t) => {
  clock(t, 30)
  for (const cls of ['ask', 'lifeline', 'frozen']) {
    getDb().prepare(`DELETE FROM updates`).run()
    compose('minuspod', [POD('2.101.0-cpu', { 'shipshape.class': cls })])
    await scan('minuspod', 'minuspod', daily(30))
    assert.deepEqual(offered(), ['2.101.30-cpu'], cls)
  }
  policy('rules:\n  - id: r1\n    match: { service: minuspod }\n    waive: [ask]\n')
  compose('minuspod', [POD('2.101.0-cpu', { 'shipshape.class': 'ask' })])
  await scan('minuspod', 'minuspod', daily(30))
  assert.deepEqual(offered(), ['2.101.23-cpu', '2.101.30-cpu'], 'unless a rule answers for you')
})

test('a verified security fix ships on its shorter wait, through the same churn', async (t) => {
  const go = clock(t, 5)
  policy('security:\n  mode: on\n  auto_merge: true\n')
  const db = getDb()
  db.prepare(
    `INSERT INTO security_incidents (slug, category, title, severity, tags, raw, fetched_at, versions_hash)
     VALUES ('inc', 'patch', 'a hole', 'high', '[]', '{}', 'now', 'h')`,
  ).run()
  db.prepare(
    `INSERT INTO exposures (slug, stack, service, type, package, installed, first_seen_at, last_seen_at)
     VALUES ('inc', 'minuspod', 'minuspod', 'npm', 'left-pad', '1.0.0', 'now', 'now')`,
  ).run()
  compose('minuspod', [POD('2.101.0-cpu')])
  await scan('minuspod', 'minuspod', daily(40))
  assert.deepEqual(offered(), ['2.101.3-cpu', '2.101.5-cpu'], 'two days old, and the newest')
  assert.deepEqual(ready(), [], 'not a verified fix, so it has five days to go')
  db.prepare(
    `INSERT INTO security_fixes (update_id, slug, evidence, verified_at) SELECT id, 'inc', '[]', ? FROM updates`,
  ).run(new Date().toISOString())
  assert.deepEqual(
    ready().map((m) => m.to_tag),
    ['2.101.3-cpu'],
  )

  // With something past the full cooldown on offer as well, the fix goes first.
  go(12)
  db.prepare(`DELETE FROM updates`).run()
  await scan('minuspod', 'minuspod', daily(40))
  assert.deepEqual(offered(), ['2.101.10-cpu', '2.101.12-cpu', '2.101.5-cpu'])
  db.prepare(`INSERT INTO security_fixes (update_id, slug, evidence, verified_at) VALUES (?, 'inc', '[]', ?)`).run(
    idOf('2.101.10-cpu'),
    new Date().toISOString(),
  )
  assert.deepEqual(
    ready().map((m) => m.to_tag),
    ['2.101.10-cpu'],
  )
})

const PAIR = (tag: string, ml: Record<string, string> = {}, mlTag = tag): Svc[] => [
  { name: 'server', image: 'example/server', tag, labels: { 'shipshape.group': 'pair' } },
  { name: 'ml', image: 'example/ml', tag: mlTag, labels: { 'shipshape.group': 'pair', ...ml } },
]
/** The same releases, published \`hours\` later. */
const later = (rs: Release[], hours: number) => rs.map((r) => ({ ...r, day: r.day + hours / 24 }))

test('companions are offered the same version, however far apart their images were published', async (t) => {
  clock(t, 30.1)
  compose('pair', PAIR('2.101.0-cpu'))
  const ml = later(daily(30), 6)
  await scan('pair', 'ml', ml)
  await scan('pair', 'server', daily(30))
  // server's 2.101.23 is a week old; ml's is not quite.
  assert.deepEqual(offered('server'), ['2.101.22-cpu', '2.101.30-cpu'])
  assert.equal(offered('ml')[0], '2.101.22-cpu')
  assert.deepEqual(
    ready().map((m) => [m.service, m.to_tag]),
    [
      ['server', '2.101.22-cpu'],
      ['ml', '2.101.22-cpu'],
    ].sort((a, b) => idOf(a[1]!, a[0]) - idOf(b[1]!, b[0])),
  )
})

test('one of a pair never ships alone', async (t) => {
  const go = clock(t, 30)
  compose('pair', PAIR('2.101.0-cpu'))
  await scan('pair', 'ml', daily(40))
  await scan('pair', 'server', daily(40))
  // Only one of them is checked again, a day later.
  go(31)
  await scan('pair', 'server', daily(40))
  assert.deepEqual([offered('server')[0], offered('ml')[0]], ['2.101.24-cpu', '2.101.23-cpu'])
  assert.deepEqual(ready(), [])
  await scan('pair', 'ml', daily(40))
  assert.deepEqual(
    ready().map((m) => m.to_tag),
    ['2.101.24-cpu', '2.101.24-cpu'],
  )

  // Told to ship one at the newest, the other is held to the same version.
  getDb()
    .prepare(`UPDATE updates SET approved_at = ? WHERE id = ?`)
    .run(new Date().toISOString(), idOf('2.101.31-cpu', 'server'))
  const groups = eligibleGroups(loadPolicy().policy)
  assert.deepEqual(
    groups.map((g) => g.members.map((m) => m.to_tag)),
    [['2.101.31-cpu', '2.101.31-cpu']],
  )
})

test('a companion that always asks keeps the pair on the newest', async (t) => {
  clock(t, 30)
  compose('pair', PAIR('2.101.0-cpu', { 'shipshape.class': 'ask' }))
  await scan('pair', 'ml', daily(30))
  await scan('pair', 'server', daily(30))
  assert.deepEqual([offered('server'), offered('ml')], [['2.101.30-cpu'], ['2.101.30-cpu']])
})
