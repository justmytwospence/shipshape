import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { parse } from 'yaml'

/**
 * Roll back, pressed on one member of a group, against a real git checkout.
 *
 * `git revert` takes the whole merge out, so the file goes back for every member -- and the
 * deploy that follows has to be of every member too, or a running sibling stays on the
 * version the file no longer pins while its update still reads verified.
 */

const root = mkdtempSync(join(tmpdir(), 'shipshape-rollback-group-'))
const data = join(root, 'data')
const repo = join(root, 'repo')
const bin = join(root, 'bin')
for (const d of [data, repo, bin]) mkdirSync(d)

// Nothing here may reach a daemon or a network: docker always refuses, and git refuses
// anything remote, so the post-rollback sync fails where it would otherwise publish.
const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
writeFileSync(join(bin, 'docker'), '#!/bin/sh\necho "test docker: refused" >&2\nexit 1\n')
writeFileSync(
  join(bin, 'git'),
  `#!/bin/sh\ncase "$*" in *fetch*|*push*|*clone*|*ls-remote*|*pull*) echo "offline" >&2; exit 1;; esac\nexec ${realGit} "$@"\n`,
)
chmodSync(join(bin, 'docker'), 0o755)
chmodSync(join(bin, 'git'), 0o755)
process.env.PATH = `${bin}:${process.env.PATH}`
process.env.DATA_DIR = data
process.env.REPO_DIR = repo
process.env.GITHUB_REPO = 'you/repo'
process.env.POLICY_FILE = join(root, 'policy.yaml')
process.env.GIT_BRANCH = 'main'
delete process.env.NOTIFY_URL
delete process.env.NOTIFY_TOKEN
delete process.env.SMTP_URL

const g = (...args: string[]) =>
  execFileSync(realGit, ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, encoding: 'utf8' }).trim()
const file = join(repo, 'n8n/docker-compose.yaml')
const pin = (tag: string) =>
  writeFileSync(file, `services:\n  n8n:\n    image: n8nio/n8n:${tag}\n  n8n-import:\n    image: n8nio/n8n:${tag}\n`)
g('init', '-q', '-b', 'main')
mkdirSync(join(repo, 'n8n'))
pin('2.38.5')
g('add', '-A')
g('commit', '-q', '-m', 'base')
pin('2.38.7')
g('add', '-A')
g('commit', '-q', '-m', 'chore(deps): n8n 2.38.7 (#91)')
const mergeSha = g('rev-parse', 'HEAD')

const { getDb } = await import('../src/db/index.ts')
const { runVerb } = await import('../src/updates/verbs.ts')
const { withGitLock } = await import('../src/gitops/repo.ts')
const { composeCalls, fakeIo, obs } = await import('./helpers/deploy-io.ts')
const { claimJob, dueJobs, enqueueDeploy, reclaimInterrupted } = await import('../src/deploy/queue.ts')
const { runClaimedDeploy } = await import('../src/deploy/runner.ts')
const { scanRepo } = await import('../src/compose/scan.ts')
const { composeScope, ownsContainer, scopedArgs } = await import('../src/deploy/compose-scope.ts')
const { RECOVERY_CONFIG_FILES_LABEL } = await import('../src/deploy/probe.ts')

after(() => rmSync(root, { recursive: true, force: true }))

const now = () => new Date().toISOString()

test('Roll back on the left-stopped member of a group puts the running sibling back too', async () => {
  const db = getDb()
  const prId = Number(
    db
      .prepare(
        `INSERT INTO prs (number, branch, head_sha_pushed, state, scope, created_at, merged_at, merge_commit_sha)
         VALUES (91, 'b91', 'sha', 'merged', 'tag-only', ?, ?, ?)`,
      )
      .run(now(), now(), mergeSha).lastInsertRowid,
  )
  const update = (service: string, state: string) => {
    const id = Number(
      db
        .prepare(
          `INSERT INTO updates (stack, service, image, from_tag, to_tag, magnitude, tier, state, detected_at, updated_at)
           VALUES ('n8n', ?, 'n8nio/n8n', '2.38.5', '2.38.7', 'patch', 'auto', ?, ?, ?)`,
        )
        .run(service, state, now(), now()).lastInsertRowid,
    )
    db.prepare(`INSERT INTO pr_updates (pr_id, update_id) VALUES (?, ?)`).run(prId, id)
    return id
  }
  const importId = update('n8n-import', 'left-stopped')
  const n8nId = update('n8n', 'verified')
  const plan = JSON.stringify({
    v: 1,
    at: now(),
    seen: [],
    up: ['n8n'],
    left: [
      { service: 'n8n-import', state: 'exited', why: 'not-running', restartPolicy: 'no', oldRef: 'n8nio/n8n:2.38.5' },
    ],
    restored: [],
  })
  const deployed = Number(
    db
      .prepare(
        `INSERT INTO deploys (pr_number, pr_id, stack, services, strategy, ok, healthy, status, attempts,
                              created_at, finished_at, trigger, snapshot)
         VALUES (91, ?, 'n8n', 'n8n-import n8n', 'up', 1, 1, 'verified', 1, ?, ?, 'queue', ?)`,
      )
      .run(prId, now(), now(), plan).lastInsertRowid,
  )
  db.prepare(`INSERT INTO deploy_updates (deploy_id, update_id) VALUES (?, ?), (?, ?)`).run(
    deployed,
    importId,
    deployed,
    n8nId,
  )

  const io = fakeIo({
    n8n: { state: 'running', imageRef: 'n8nio/n8n:2.38.7' },
    'n8n-import': { state: 'exited', restartPolicy: 'no', exitCode: 0, imageRef: 'n8nio/n8n:2.38.5' },
  })
  const pressed = await runVerb(importId, 'rollback', { io })
  assert.equal(pressed.ok, true, pressed.message)

  type Row = { id: number; status: string; services: string }
  let row: Row | undefined
  for (let i = 0; i < 200; i++) {
    row = db.prepare(`SELECT id, status, services FROM deploys WHERE trigger = 'rollback'`).get() as Row | undefined
    if (row && row.status !== 'running') break
    await new Promise((r) => setTimeout(r, 25))
  }
  // The publish that follows holds the git lock; wait it out before the checkout goes away.
  await withGitLock('test', async () => undefined)

  assert.equal(row?.status, 'rolled-back')
  assert.match(readFileSync(file, 'utf8'), /n8n:2\.38\.5[\s\S]*n8n:2\.38\.5/, 'the revert pins both back')
  assert.deepEqual(
    composeCalls(io.calls),
    ['compose -f n8n/docker-compose.yaml up -d --no-deps n8n'],
    'n8n was running, so it goes back to 2.38.5; n8n-import was not, so it stays as it is',
  )
  assert.deepEqual(row!.services.split(' ').sort(), ['n8n', 'n8n-import'])

  const stateOf = (id: number) =>
    (db.prepare(`SELECT state FROM updates WHERE id = ?`).get(id) as { state: string }).state
  assert.equal(stateOf(importId), 'failed')
  assert.equal(stateOf(n8nId), 'failed', 'the sibling the revert took back no longer reads verified')

  const linked = db
    .prepare(`SELECT update_id FROM deploy_updates WHERE deploy_id = ? ORDER BY update_id`)
    .all(row!.id) as { update_id: number }[]
  assert.deepEqual(
    linked.map((l) => l.update_id),
    [importId, n8nId].sort((a, b) => a - b),
  )
})

for (const scenario of [
  'up',
  'rm',
  'throw',
  'unhealthy',
  'drift',
  'stale',
  'stopped',
  'stopped-after-revert',
  'suggest',
  'off',
  'wrong-checkout',
  'wrong-config-file',
  'wrong-parked-config-file',
  'verify',
  'verify-stale',
  'verify-recreated',
  'verify-replaced-after',
  'override-race',
  'timeout',
  'signal',
  'unknown-exit',
  'retagged',
  'retagged-after-revert',
  'retagged-at-launch',
  'external-config',
  'newer-unrelated',
] as const) {
  test(`queued recovery: ${scenario}`, async () => {
    const verification = scenario.startsWith('verify')
    const stale = scenario === 'stale' || scenario === 'verify-stale'
    const stack = `case-${scenario}`
    const file = join(repo, stack, 'docker-compose.yaml')
    mkdirSync(join(repo, stack))
    const compose = (tag: string) =>
      `services:\n  app:\n    image: example/app:${tag}\n    depends_on: [dependency]\n  sibling:\n    image: example/sibling:${tag}\n  parked:\n    image: example/parked:${tag}\n  dependency:\n    image: example/db:1\n${scenario === 'external-config' ? '    env_file: .env.extra\n' : ''}`
    writeFileSync(file, compose('1'))
    g('add', stack)
    g('commit', '-qm', `fixture ${stack}`)
    g('checkout', '-qb', `bump-${stack}`)
    writeFileSync(file, compose('2'))
    g('commit', '-qam', `bump ${stack}`)
    g('checkout', '-q', 'main')
    g('merge', '--no-ff', '-qm', `ship ${stack}`, `bump-${stack}`)
    const sha = g('rev-parse', 'HEAD')
    if (stale) {
      writeFileSync(file, compose('3'))
      g('commit', '-qam', 'operator changed the pins')
    } else if (scenario === 'newer-unrelated') {
      g('commit', '--allow-empty', '-qm', 'chore: record unrelated work')
    }
    const originalHead = g('rev-parse', 'HEAD')
    writeFileSync(
      process.env.POLICY_FILE!,
      `deploy:\n  rollback: ${scenario === 'off' || scenario === 'suggest' ? scenario : 'auto'}\n`,
    )
    const db = getDb()
    const pr = Number(
      db
        .prepare(`INSERT INTO prs (number, branch, head_sha_pushed, state, scope, merge_commit_sha, created_at)
        VALUES (0, ?, 'sha', 'merged', 'tag-only', ?, ?)`)
        .run(stack, sha, now()).lastInsertRowid,
    )
    const services = ['app', 'sibling', 'parked']
    for (const service of services) {
      const u = db
        .prepare(`INSERT INTO updates (stack, service, image, from_tag, to_tag, magnitude, tier, state, detected_at, updated_at)
          VALUES (?, ?, ?, '1', '2', 'patch', 'auto', 'merged', ?, ?)`)
        .run(stack, service, `example/${service}`, now(), now())
      db.prepare(`INSERT INTO pr_updates (pr_id, update_id) VALUES (?, ?)`).run(pr, u.lastInsertRowid)
    }
    const strategy = scenario === 'rm' ? 'rm-first' : 'up'
    enqueueDeploy({ prId: pr, target: { stack, services, strategy }, now: now() })
    const id = dueJobs().find((j) => j.stack === stack)!.id
    let commands = 0
    let readAfterFailure = 0
    let parkedReadsAfterFailure = 0
    let imageReads = 0
    const imageId = (ref: string) => `sha256:${createHash('sha256').update(ref).digest('hex')}`
    let retagged = false
    const running = (service: string, tag: string) =>
      obs(service, {
        imageRef: `example/${service}:${tag}`,
        imageId: imageId(`example/${service}:${tag}`),
        ...(tag === '2' ? { id: 'a'.repeat(64) } : {}),
      })
    const initial = {
      app: running('app', scenario === 'drift' ? '0' : '1'),
      sibling: running('sibling', '1'),
      parked: 'exited',
    }
    const io = fakeIo(initial, {
      pinned: () =>
        new Map(
          scanRepo(repo)
            .filter((s) => s.stack === stack)
            .map((s) => [s.service, s.imageRaw]),
        ),
      exitCode: () => (++commands === 1 && !verification ? 1 : 0),
      localImageId: async (ref) => {
        imageReads++
        if (ref.startsWith('sha256:')) return ref
        return scenario === 'retagged' || retagged || (scenario === 'retagged-after-revert' && imageReads > 4)
          ? imageId(`${ref}-retagged`)
          : imageId(ref)
      },
      verify: async (target, _project, _snapshot, _policy, pins, _scope, expectedIds) => {
        if (verification && commands === 1)
          return {
            kind: 'failed',
            detail: 'app failed its health check',
            findings:
              scenario === 'verify-recreated'
                ? [
                    {
                      service: 'app',
                      severity: 'hard',
                      code: 'recreated',
                      detail: 'the container was replaced mid-verify',
                    },
                  ]
                : [],
            containerIds: {
              app: scenario === 'verify-replaced-after' ? 'b'.repeat(64) : running('app', '2').id!,
              sibling: running('sibling', '2').id!,
            },
          }
        assert.deepEqual(target.services, ['app', 'sibling'])
        assert.deepEqual(
          [...expectedIds!],
          [
            ['app', imageId('example/app:1')],
            ['sibling', imageId('example/sibling:1')],
          ],
        )
        assert.deepEqual(
          target.services.map((s) => pins.get(s)),
          ['example/app:1', 'example/sibling:1'],
        )
        return scenario === 'unhealthy'
          ? { kind: 'failed', detail: 'sibling stayed down', findings: [] }
          : { kind: 'passed', detail: 'settled' }
      },
    })
    const { inventory, exec } = io
    io.inventory = async (project, service) => {
      const entries = await inventory(project, service)
      if (!commands) return entries
      if (service === 'parked' && scenario === 'wrong-parked-config-file' && ++parkedReadsAfterFailure >= 2)
        entries[0]!.configFiles = join(repo, stack, 'other.yaml')
      if (service === 'app') return verification ? [{ ...entries[0]!, observation: running(service, '2') }] : []
      if (service === 'sibling') {
        ++readAfterFailure
        if (scenario === 'wrong-checkout' && readAfterFailure >= 2) entries[0]!.workingDir = '/other/checkout'
        if (scenario === 'wrong-config-file' && readAfterFailure >= 2)
          entries[0]!.configFiles = join(repo, stack, 'other.yaml')
        if (
          (scenario === 'stopped' && readAfterFailure >= 2) ||
          (scenario === 'stopped-after-revert' && readAfterFailure >= 3)
        )
          entries[0]!.observation.state = 'exited'
        else if (strategy !== 'rm-first') entries[0]!.observation = running(service, '2')
      }
      return entries
    }
    io.exec = async (args, opts) => {
      if (commands === 1) {
        const row = db.prepare(`SELECT status, diagnosis FROM deploys WHERE id = ?`).get(id) as {
          status: string
          diagnosis: string
        }
        assert.equal(row.status, 'running')
        assert.match(row.diagnosis, /"remediation":"started"/, 'persisted before the recovery up')
        const journal = JSON.parse(row.diagnosis).rollback
        assert.equal(journal.state, 'reverted')
        assert.equal(journal.mergeSha, sha)
        assert.equal(journal.revertSha, g('rev-parse', 'HEAD'))
        if (scenario === 'retagged-at-launch') {
          // Simulate a retag after both local-tag checks. Compose must not read that tag.
          retagged = true
          assert.notEqual(await io.localImageId('example/app:1'), imageId('example/app:1'))
        }
        const generated = parse(opts.compose.input!).services
        for (const service of ['app', 'sibling']) {
          assert.equal(generated[service].image, imageId(`example/${service}:1`))
          assert.equal(generated[service].labels[RECOVERY_CONFIG_FILES_LABEL], file)
          const [original] = await inventory(stack, service)
          assert.ok(
            ownsContainer(composeScope(stack), service, {
              ...original!,
              configFiles: '-',
              recoveryConfigFiles: generated[service].labels[RECOVERY_CONFIG_FILES_LABEL],
            }),
            'a later deploy still recognizes the recovered container as owned by this file',
          )
        }
        assert.equal(generated.parked.image, 'example/parked:1')
        assert.equal(generated.dependency.image, 'example/db:1')
        assert.equal(readFileSync(file, 'utf8'), compose('1'), 'Git tracks the prior tag, not the one-use ID')
        assert.equal(opts.compose.workingDir, join(repo, stack))
        const override = join(repo, stack, 'compose.override.yaml')
        if (scenario === 'override-race') writeFileSync(override, 'services: {app: {image: unrelated:1}}\n')
        try {
          assert.deepEqual(scopedArgs(args, opts.compose), [
            'compose',
            '--project-directory',
            join(repo, stack),
            '-p',
            stack,
            '--env-file',
            '/dev/null',
            '-f',
            '-',
            'up',
            '--pull',
            'never',
            '--no-build',
            '-d',
            '--no-deps',
            'app',
            'sibling',
          ])
        } finally {
          if (scenario === 'override-race') rmSync(override)
        }
      }
      const result = await exec(args, opts)
      if (scenario === 'throw' && commands === 2) throw new Error('simulated interruption during rollback')
      if (commands === 1) {
        if (scenario === 'timeout') return { ...result, timedOut: true, signal: 'SIGTERM' }
        if (scenario === 'signal') return { ...result, signal: 'SIGKILL' }
        if (scenario === 'unknown-exit') return { stderr: result.stderr }
      }
      return result
    }
    await runClaimedDeploy(claimJob(id)!, { io })

    const row = db.prepare(`SELECT status, healthy, detail FROM deploys WHERE id = ?`).get(id) as {
      status: string
      healthy: number
      detail: string
    }
    const recovered = ['up', 'rm', 'verify', 'override-race', 'retagged-at-launch', 'newer-unrelated'].includes(
      scenario,
    )
    const reverted =
      recovered || ['throw', 'unhealthy', 'retagged-after-revert', 'stopped-after-revert'].includes(scenario)
    assert.equal(row.status, recovered ? 'rolled-back' : 'failed', row.detail)
    assert.equal(row.healthy, recovered ? 1 : 0)
    assert.equal(g('rev-parse', 'HEAD') !== originalHead, reverted)
    assert.equal(readFileSync(file, 'utf8'), compose(reverted ? '1' : stale ? '3' : '2'))
    assert.deepEqual(composeCalls(io.calls), [
      `compose -f ${stack}/docker-compose.yaml ${strategy === 'rm-first' ? 'rm -sf' : 'up -d --no-deps'} app sibling`,
      ...(reverted && !['retagged-after-revert', 'stopped-after-revert'].includes(scenario)
        ? [`compose -f ${stack}/docker-compose.yaml up -d --no-deps app sibling`]
        : []),
    ])
    const states = db.prepare(`SELECT state FROM updates WHERE stack = ? ORDER BY id`).all(stack) as { state: string }[]
    assert.deepEqual(
      states.map((r) => r.state),
      reverted ? ['failed', 'failed', 'failed'] : ['merged', 'merged', 'left-stopped'],
    )
    if (scenario === 'drift')
      assert.match(row.detail, /prior Compose pin example\/app:1 did not match the running image example\/app:0/)
    if (stale) assert.match(row.detail, /no longer the latest/)
    if (scenario === 'stopped') assert.match(row.detail, /sibling's container inventory changed/)
    if (scenario === 'stopped-after-revert') assert.match(row.detail, /sibling changed during rollback/)
    if (['wrong-checkout', 'wrong-config-file', 'wrong-parked-config-file'].includes(scenario))
      assert.match(row.detail, /ownership does not match/)
    if (scenario === 'verify-recreated') assert.match(row.detail, /replaced during verification/)
    if (scenario === 'verify-replaced-after') assert.match(row.detail, /not proven to be the container verified/)
    if (scenario === 'throw') assert.match(row.detail, /did not report a definite exit/)
    if (scenario === 'unhealthy') assert.match(row.detail, /did not come back healthy/)
    if (scenario === 'external-config') assert.match(row.detail, /configuration cannot be bound/)
    if (scenario === 'retagged' || scenario === 'retagged-after-revert')
      assert.match(row.detail, /does not resolve to the original image ID/)
    if (['timeout', 'signal', 'unknown-exit'].includes(scenario))
      assert.match(row.detail, /daemon may still be working/)
    assert.equal(reclaimInterrupted(), 0)
    assert.equal(claimJob(id), null, 'a failed recovery is not another deploy attempt')
  })
}
