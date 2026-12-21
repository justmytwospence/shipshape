import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * What the push says when a deploy goes wrong, captured at the wire.
 *
 * An alert is read at 3am by someone deciding whether to get up, so every sentence in it is
 * a claim about the host: DOWN or not, which services, which button, which command. These
 * pin the claims against a docker that records what it was asked.
 */

const root = mkdtempSync(join(tmpdir(), 'shipshape-deploy-alerts-'))
const data = join(root, 'data')
// Not a git checkout, so a rollback reached from here fails at its first git command
// rather than reverting anything.
const repo = join(root, 'repo')
const bin = join(root, 'bin')
for (const d of [data, repo, bin]) mkdirSync(d)
// Anything that reaches past the fake io -- log collection, say -- meets a docker that refuses.
writeFileSync(join(bin, 'docker'), '#!/bin/sh\necho "test docker: refused" >&2\nexit 1\n')
chmodSync(join(bin, 'docker'), 0o755)
process.env.PATH = `${bin}:${process.env.PATH}`
process.env.DATA_DIR = data
process.env.REPO_DIR = repo
process.env.GITHUB_REPO = 'you/repo'
process.env.NOTIFY_URL = 'http://n8n.invalid/webhook/notify'
process.env.NOTIFY_TOKEN = 'test'
process.env.POLICY_FILE = join(root, 'policy.yaml')
writeFileSync(process.env.POLICY_FILE, 'notify:\n  sinks:\n    - { type: webhook }\n')
delete process.env.SMTP_URL

const sent: { title: string; body: string; priority: string; key?: string; status: string }[] = []
let onDelivery: (() => void) | undefined
globalThis.fetch = (async (_url: unknown, init: { body: unknown }) => {
  const p = JSON.parse(String(init.body)) as {
    title?: string
    message?: string
    priority?: number
    key?: string
    status: string
  }
  onDelivery?.()
  // Resolutions are bookkeeping, not messages: kept apart so counts mean "what was said".
  if (p.status === 'resolved') resolved.push(p.key!)
  else sent.push({ title: p.title!, body: p.message!, priority: String(p.priority), key: p.key, status: p.status })
  return new Response('ok', { status: 200 })
}) as unknown as typeof fetch
const resolved: string[] = []

const { getDb } = await import('../src/db/index.ts')
const { deployChange } = await import('../src/deploy/run.ts')
const { claimJob, dueJobs, enqueueDeploy, linkDeployUpdates, runDeployJob } = await import('../src/deploy/queue.ts')
const { contextFor } = await import('../src/updates/verbs.ts')
const { actionsFor } = await import('../src/updates/actions.ts')
const { composeCalls, fakeIo, identity, obs } = await import('./helpers/deploy-io.ts')
type DeployTarget = import('../src/deploy/types.ts').DeployTarget

after(() => rmSync(root, { recursive: true, force: true }))

beforeEach(() => {
  getDb().exec(
    `DELETE FROM deploy_updates; DELETE FROM deploys; DELETE FROM pr_updates; DELETE FROM prs;
     DELETE FROM updates; DELETE FROM events; DELETE FROM incidents;`,
  )
  sent.length = 0
  resolved.length = 0
  onDelivery = undefined
})

/** The block an operator would paste, one command per line. */
const retryLines = (body: string): string[] => body.split('Retry with:\n')[1]?.split('\n') ?? []

// ---------------------------------------------------------------- a pull that fails

const actual: DeployTarget = { stack: 'actual', services: ['actual', 'actual-sync'], strategy: 'up', pull: true }
const pullFails = (c: string) => (c.includes(' pull ') ? 1 : 0)

test('a pull that fails under rm-first removed nothing and is not DOWN', async () => {
  const io = fakeIo({ actual: 'running' }, { exitCode: pullFails })
  const out = await deployChange({ ...actual, services: ['actual'], strategy: 'rm-first' }, undefined, { io })

  assert.ok(!out.ok)
  assert.equal(out.phase, 'pull')
  assert.ok(!io.calls.some((c) => / rm -sf /.test(c)), io.calls.join('\n'))
  assert.equal(sent.length, 1)
  assert.doesNotMatch(sent[0]!.title, /DOWN/)
  assert.equal(sent[0]!.priority, '4')
  assert.doesNotMatch(sent[0]!.body, /DOWN/)
  assert.match(sent[0]!.body, /Nothing was removed or recreated/)
})

test('a pull that fails names only what it meant to bring up', async () => {
  const io = fakeIo({ actual: 'running', 'actual-sync': 'exited' }, { exitCode: pullFails })
  await deployChange(actual, undefined, { io })

  assert.deepEqual(composeCalls(io.calls), ['compose -f actual/docker-compose.yaml pull actual'])
  assert.equal(sent.length, 1)
  assert.match(sent[0]!.body, /^The change shipped but actual did not deploy\./)
  const lines = retryLines(sent[0]!.body)
  assert.ok(lines.length > 0, sent[0]!.body)
  assert.ok(
    lines.every((l) => !l.includes('actual-sync')),
    `a pasted command must not start what the deploy left stopped:\n${lines.join('\n')}`,
  )
})

// ---------------------------------------------------------------- docker answered, unhelpfully

test('an orphan container says how to clear it, not to wait for docker', async () => {
  const io = fakeIo({ bitwarden: 'absent' }, { foreign: async () => 'compose project "bw-old" (bitwarden)' })
  await deployChange({ stack: 'bitwarden', services: ['bitwarden'], strategy: 'up' }, undefined, { io })

  assert.equal(sent.length, 1)
  assert.doesNotMatch(sent[0]!.body, /once docker answers/)
  assert.match(
    sent[0]!.body,
    /\n\nRemove that container \(docker rm -f bitwarden\) or bring it up from its own compose project, then press Try again on the update\.$/,
  )
})

test('a Redeploy that could not ask docker names the button a rolling update offers', async () => {
  const db = getDb()
  const now = new Date().toISOString()
  const updateId = Number(
    db
      .prepare(
        `INSERT INTO updates (stack, service, image, from_tag, to_tag, magnitude, tier, state, detail, detected_at, updated_at)
         VALUES ('actual', 'actual', 'actualbudget/actual-server', 'latest@sha256:aaaa', 'latest@sha256:bbbb',
                 'digest', 'manual', 'detected', 'rolling', ?, ?)`,
      )
      .run(now, now).lastInsertRowid,
  )
  const deployId = Number(
    db
      .prepare(
        `INSERT INTO deploys (pr_number, pr_id, stack, services, strategy, ok, healthy, status, attempts, created_at, trigger)
         VALUES (NULL, NULL, 'actual', 'actual', 'up', 0, 0, 'pending', 0, ?, 'redeploy')`,
      )
      .run(now).lastInsertRowid,
  )
  linkDeployUpdates(deployId, null, [updateId])

  await runDeployJob(claimJob(deployId)!, { pull: true, io: fakeIo({ actual: 'unreadable' }) })

  assert.equal(sent.length, 1)
  assert.match(sent[0]!.body, /\n\nPress Redeploy on the update once docker answers\.$/)
  assert.doesNotMatch(sent[0]!.body, /Try again/)
  // And the button it names is really there.
  assert.ok(actionsFor(contextFor(updateId)!.ctx).includes('redeploy'))
  assert.ok(!actionsFor(contextFor(updateId)!.ctx).includes('retry'))
})

// ---------------------------------------------------------------- an up that fails

test('a plain up that fails after recreating pages that the service is DOWN', async () => {
  const io = fakeIo({ app: ['running', 'running', 'created'] }, { exitCode: (c) => (c.includes(' up ') ? 1 : 0) })
  await deployChange({ stack: 'scratch', services: ['app'], strategy: 'up' }, undefined, { io })

  assert.equal(sent.length, 1)
  // One incident per stack: a later message about it edits this one, a good deploy closes it.
  assert.equal(sent[0]!.title, 'shipshape: scratch is DOWN — deploy failed')
  assert.equal(sent[0]!.key, 'shipshape:deploy:scratch')
  assert.equal(sent[0]!.status, 'firing')
  assert.equal(sent[0]!.priority, '5')
  assert.match(sent[0]!.body, /The old container was replaced and the new one did not start — the service is DOWN\./)
  assert.doesNotMatch(sent[0]!.body, /running whatever it was/)
})

test('a plain up that fails before recreating is not DOWN', async () => {
  const io = fakeIo({ app: 'running' }, { exitCode: (c) => (c.includes(' up ') ? 1 : 0) })
  await deployChange({ stack: 'scratch', services: ['app'], strategy: 'up' }, undefined, { io })

  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.title, 'shipshape: deploy failed — scratch')
  assert.equal(sent[0]!.priority, '4')
  assert.match(sent[0]!.body, /running whatever it was/)
})

// ---------------------------------------------------------------- verification said no

test('a failed verdict alerts once, from the rollback, not also "roll back by hand"', async () => {
  const db = getDb()
  const now = new Date().toISOString()
  const prId = Number(
    db
      .prepare(
        `INSERT INTO prs (number, branch, head_sha_pushed, state, scope, created_at, merge_commit_sha)
         VALUES (44, 'b44', 'sha', 'merged', 'tag-only', ?, 'abc1234')`,
      )
      .run(now).lastInsertRowid,
  )
  const updateId = Number(
    db
      .prepare(
        `INSERT INTO updates (stack, service, image, from_tag, to_tag, magnitude, tier, state, detected_at, updated_at)
         VALUES ('scratch', 'app', 'img/app', '1.0.0', '1.0.1', 'patch', 'auto', 'merged', ?, ?)`,
      )
      .run(now, now).lastInsertRowid,
  )
  db.prepare(`INSERT INTO pr_updates (pr_id, update_id) VALUES (?, ?)`).run(prId, updateId)
  enqueueDeploy({ prId, target: { stack: 'scratch', services: ['app'], strategy: 'up' }, now })
  const { id } = db.prepare(`SELECT MAX(id) id FROM deploys`).get() as { id: number }

  const io = fakeIo(
    { app: 'running' },
    { verify: async () => ({ kind: 'failed' as const, detail: 'app: exited', findings: [] }) },
  )
  await runDeployJob(claimJob(id)!, { io })

  // An unproven merge cannot authorize a revert. The queue reports the refusal once.
  assert.equal(sent.length, 1, sent.map((s) => s.title).join('\n'))
  assert.match(sent[0]!.title, /failed verification/)
  assert.match(sent[0]!.body, /recorded merge commit cannot be read/)
})

test('a verifier that could not see still alerts, because nothing else will', async () => {
  const io = fakeIo({ app: 'running' }, { verify: async () => ({ kind: 'error' as const, detail: 'could not see' }) })
  await deployChange({ stack: 'scratch', services: ['app'], strategy: 'up' }, undefined, { io })

  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.title, 'shipshape: scratch unhealthy after deploy')
})

// ---------------------------------------------------------------- an attempt that throws

test('a throwing mutating command is an unknown exit, not an automatic retry', async () => {
  const db = getDb()
  const now = new Date().toISOString()
  const prId = Number(
    db
      .prepare(
        `INSERT INTO prs (number, branch, head_sha_pushed, state, scope, created_at, merge_commit_sha)
         VALUES (46, 'b46', 'sha', 'merged', 'tag-only', ?, 'abc1234')`,
      )
      .run(now).lastInsertRowid,
  )
  enqueueDeploy({ prId, target: { stack: 'minuspod', services: ['minuspod'], strategy: 'rm-first' }, now })
  const { id } = db.prepare(`SELECT MAX(id) id FROM deploys`).get() as { id: number }

  /** A docker that removes the old container and then dies before the up can report. */
  const crashing = (states: Parameters<typeof fakeIo>[0]) => {
    const io = fakeIo(states)
    const exec = io.exec
    io.exec = async (args, opts) => {
      const r = await exec(args, opts)
      if (args.includes('up')) throw new Error('simulated crash before up')
      return r
    }
    return io
  }

  const io = crashing({ minuspod: 'running' })
  await runDeployJob(claimJob(id)!, { io })
  assert.deepEqual(db.prepare(`SELECT status, attempts FROM deploys WHERE id = ?`).get(id), {
    status: 'failed',
    attempts: 1,
  })
  assert.equal(claimJob(id), null)
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.priority, '5')
  assert.match(sent[0]!.body, /did not report a definite exit; the daemon may still be working/)
})

test('a failed Synapse recreation reports both real identities and refuses instead of guessing from a temporary name', async () => {
  const db = getDb()
  const now = new Date().toISOString()
  const pr = db
    .prepare(`INSERT INTO prs (number, branch, head_sha_pushed, state, scope, created_at, merge_commit_sha)
    VALUES (474, 'synapse-1.167', 'sha', 'merged', 'tag-only', ?, ?)`)
    .run(now, 'c'.repeat(40)).lastInsertRowid
  const update = db
    .prepare(`INSERT INTO updates (stack, service, image, from_tag, to_tag, magnitude, tier, state, detected_at, updated_at)
    VALUES ('matrix', 'synapse', 'matrixdotorg/synapse', 'v1.166.0', 'v1.167.0', 'minor', 'auto', 'merged', ?, ?)`)
    .run(now, now).lastInsertRowid
  db.prepare(`INSERT INTO pr_updates (pr_id, update_id) VALUES (?, ?)`).run(pr, update)
  enqueueDeploy({ prId: Number(pr), target: { stack: 'matrix', services: ['synapse'], strategy: 'up' }, now })
  const id = dueJobs()[0]!.id
  const old = obs('synapse', {
    id: '95d1f2874cf5563c375dab34b16ca9ee476a94d1a076aa080d75244a65fdd567',
    imageRef: 'matrixdotorg/synapse:v1.165.0',
    imageId: 'sha256:old',
  })
  const temporary = obs('synapse', {
    id: '0278b7f3bbd48c48044ad3ac81311198911922b78cbb787a0cdc62ce71fc7a8c',
    state: 'created',
    imageRef: 'matrixdotorg/synapse:v1.167.0',
  })
  const ownership = { workingDir: join(repo, 'matrix'), configFiles: join(repo, 'matrix/docker-compose.yaml') }
  const io = fakeIo(
    {},
    {
      exitCode: () => 1,
      inventory: async (project) =>
        composeCalls(io.calls).length === 0
          ? [identity(project, old, ownership)]
          : [
              identity(project, { ...old, state: 'exited' }, ownership),
              identity(project, temporary, { ...ownership, name: '407a206c3e10_synapse' }),
            ],
      pinned: () => new Map([['synapse', 'matrixdotorg/synapse:v1.167.0']]),
    },
  )
  let finishedAtDelivery: unknown
  let updateAtDelivery: unknown
  onDelivery = () => {
    finishedAtDelivery = db.prepare(`SELECT status FROM deploys WHERE id = ?`).get(id)
    updateAtDelivery = db.prepare(`SELECT state FROM updates WHERE id = ?`).get(update)
  }
  await runDeployJob(claimJob(id)!, { io })
  assert.deepEqual(composeCalls(io.calls), ['compose -f matrix/docker-compose.yaml up -d --no-deps synapse'])
  assert.deepEqual(finishedAtDelivery, { status: 'failed' })
  assert.deepEqual(updateAtDelivery, { state: 'merged' })
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.key, 'shipshape:deploy:matrix')
  assert.match(sent[0]!.body, /multiple managed containers for synapse/)
  assert.match(sent[0]!.body, /synapse \(95d1f2874cf5, exited, matrixdotorg\/synapse:v1\.165\.0\)/)
  assert.match(sent[0]!.body, /407a206c3e10_synapse \(0278b7f3bbd4, created, matrixdotorg\/synapse:v1\.167\.0\)/)
  assert.doesNotMatch(sent[0]!.body, /docker (rm|start)|git revert/)
})
