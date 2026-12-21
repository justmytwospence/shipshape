import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validateRecoveryConfig } from '../src/deploy/command-failure-git.ts'
import { commandFailurePlan, dockerExit } from '../src/deploy/command-failure.ts'
import { gitBranch } from '../src/env.ts'
import { snapshotOf } from '../src/deploy/probe.ts'
import { readRecordedPlan, type RecordedPlan } from '../src/deploy/runstate.ts'
import type { CommandFailureEvidence } from '../src/deploy/types.ts'
import { identity, obs } from './helpers/deploy-io.ts'

function fixture(phase: 'rm' | 'up' = 'up') {
  const original = (s: string) => identity('stack', obs(s, { imageRef: 'image:1', imageId: 'sha256:1' }))
  const a = original('a')
  const b = original('b')
  const left = identity('stack', obs('parked', { state: 'exited' }))
  const before = { a: [a], b: [b], parked: [left] }
  const after = {
    a: [],
    b: [
      phase === 'up'
        ? identity('stack', obs('b', { id: 'f'.repeat(64), imageRef: 'image:2', imageId: 'sha256:2' }))
        : b,
    ],
    parked: [left],
  }
  const plan: RecordedPlan = {
    v: 1,
    at: '',
    seen: [a, b, left].map((c) => snapshotOf(c.observation)),
    up: ['a', 'b'],
    left: [{ service: 'parked', state: 'exited', why: 'not-running', restartPolicy: 'unless-stopped', oldRef: null }],
    restored: [],
    inventory: before,
  }
  const evidence: CommandFailureEvidence = {
    phase,
    exit: dockerExit({ exitCode: 1 }),
    before: structuredClone(before),
    after,
    unreadable: [],
  }
  const opts = {
    plan,
    evidence,
    mode: 'auto' as const,
    scope: 'tag-only',
    mergeSha: 'merge',
    currentPinsMatch: true,
    priorPinsMatch: true,
  }
  return opts
}

test('recovery config rejects an image-backed mount even when only the service image changed', async (t) => {
  for (const type of ['bind', 'image']) {
    const repo = mkdtempSync(join(tmpdir(), 'shipshape-recovery-mount-'))
    t.after(() => rmSync(repo, { recursive: true, force: true }))
    const g = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
    const workingDir = join(repo, 'stack')
    const file = join(workingDir, 'compose.yaml')
    mkdirSync(workingDir)
    g('init', '-q', '-b', gitBranch())
    const compose = (tag: string) =>
      `services:\n  app:\n    image: example/app:${tag}\n    volumes:\n      - type: ${type}\n        source: ${type === 'bind' ? './assets' : 'example/assets:latest'}\n        target: /assets\n        read_only: true\n`
    for (const tag of ['1', '2']) {
      writeFileSync(file, compose(tag))
      g('add', 'stack/compose.yaml')
      g('commit', '-qm', `pin app:${tag}`)
    }
    const original = obs('app', { imageRef: 'example/app:1', imageId: `sha256:${'a'.repeat(64)}` })
    const plan: RecordedPlan = {
      v: 1,
      at: new Date().toISOString(),
      seen: [snapshotOf(original)],
      up: ['app'],
      left: [],
      restored: [],
      pins: { app: 'example/app:2' },
      inventory: { app: [identity('stack', original, { workingDir, configFiles: file })] },
    }
    const result = await validateRecoveryConfig(repo, 'stack', g('rev-parse', 'HEAD'), plan, { app: [] })
    if (type === 'bind') assert.equal(result.ok, true, result.ok ? undefined : result.reason)
    else
      assert.deepEqual(result, {
        ok: false,
        reason: 'the effective Compose configuration cannot be bound from the recorded files',
      })
  }
})

test('safe partial up and rm failures authorize exactly the original up-set', () => {
  for (const phase of ['rm', 'up'] as const) {
    const opts = fixture(phase)
    assert.deepEqual(commandFailurePlan(opts), {
      action: 'auto',
      reason: `Compose ${phase} partially applied the change`,
      services: ['a', 'b'],
    })
    assert.equal(commandFailurePlan({ ...opts, mode: 'suggest' }).action, 'suggest')
    assert.match(commandFailurePlan({ ...opts, mode: 'off' }).reason, /off/)
    assert.deepEqual(readRecordedPlan(JSON.stringify(opts.plan)), opts.plan)
  }
})

test('partial application does not authorize recovery without a definite Docker exit', () => {
  const opts = fixture()
  for (const [result, reason] of [
    [{ exitCode: 1, timedOut: true, signal: 'SIGTERM' }, /timed out/],
    [{ exitCode: 1, signal: 'SIGKILL' }, /SIGKILL/],
    [{ exitCode: 143 }, /did not report a definite exit/],
    [{}, /did not report a definite exit/],
  ] as const) {
    const exit = dockerExit(result)
    assert.equal(exit.kind, 'interrupted')
    const decision = commandFailurePlan({ ...opts, evidence: { ...opts.evidence, exit } })
    assert.equal(decision.action, 'none')
    assert.match(decision.reason, reason)
    assert.match(decision.reason, /daemon may still be working/)
  }
})

test('unchanged, stale, non-tag-only, and legacy plans are not eligible', () => {
  const opts = fixture()
  for (const [change, reason] of [
    [{ currentPinsMatch: false }, /current checkout/],
    [{ priorPinsMatch: false }, /prior Compose pins/],
    [{ scope: 'proposed' }, /more than image lines/],
    [{ mergeSha: null }, /merge commit/],
    [
      { plan: readRecordedPlan(JSON.stringify({ ...opts.plan, inventory: undefined }))! },
      /did not record its container identities/,
    ],
    [{ evidence: { ...opts.evidence, after: opts.evidence.before } }, /still running on their original images/],
  ] as const) {
    const result = commandFailurePlan({ ...opts, ...change })
    assert.equal(result.action, 'none')
    assert.match(result.reason, reason)
  }
})

test('uncertain, foreign, stopped, paused, removing and Created survivors never authorize a start', () => {
  const opts = fixture()
  for (const state of ['exited', 'paused', 'created', 'removing', 'dead']) {
    const b = { ...opts.evidence.after.b![0]!, observation: { ...opts.evidence.after.b![0]!.observation, state } }
    const result = commandFailurePlan({
      ...opts,
      evidence: { ...opts.evidence, after: { ...opts.evidence.after, b: [b] } },
    })
    assert.equal(result.action, 'none')
    assert.match(result.reason, new RegExp(`has a ${state} container`))
  }
  const unreadable = commandFailurePlan({ ...opts, evidence: { ...opts.evidence, unreadable: ['a'] } })
  assert.equal(unreadable.action, 'none')
  assert.match(unreadable.reason, /could not be read for a/)
  const foreign = structuredClone(opts)
  foreign.evidence.after.b![0]!.workingDir = '/another/repo'
  assert.match(commandFailurePlan(foreign).reason, /ownership changed/)
  const otherFile = structuredClone(opts)
  otherFile.evidence.after.b![0]!.configFiles = '/repo/stack/other.yaml'
  assert.match(commandFailurePlan(otherFile).reason, /ownership changed/)
  const duplicate = structuredClone(opts)
  duplicate.evidence.after.b!.push(opts.evidence.before.b![0]!)
  assert.match(commandFailurePlan(duplicate).reason, /multiple managed containers for b/)
  const image = structuredClone(opts)
  image.evidence.before.a![0]!.observation.imageId = null
  image.plan.inventory!.a![0]!.observation.imageId = null
  assert.match(commandFailurePlan(image).reason, /prior running image of a was not recorded/)
  assert.equal(
    commandFailurePlan({ ...opts, evidence: { ...opts.evidence, phase: 'rm' } }).action,
    'none',
    'rm does not create replacements',
  )
})
