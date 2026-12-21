import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * A change shipshape merged itself is a true merge commit, and undoing it is
 * `git revert -m 1` -- a squash-merged pull request from v1 is an ordinary commit and
 * keeps the plain revert. Which one applies is a property of the change record.
 */

const dir = mkdtempSync(join(tmpdir(), 'shipshape-rollback-local-'))
const live = join(dir, 'live')
process.env.DATA_DIR = join(dir, 'data')
process.env.REPO_DIR = live
process.env.GITHUB_REPO = 'me/homelab'
delete process.env.NOTIFY_URL
after(() => rmSync(dir, { recursive: true, force: true }))

const { getDb } = await import('../src/db/index.ts')
const { performRollback } = await import('../src/deploy/rollback.ts')
const { changeUrl } = await import('../src/gitops/change.ts')
const { fakeIo, composeCalls } = await import('./helpers/deploy-io.ts')

const g = (args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: live, encoding: 'utf8' }).trim()
const COMPOSE = (tag: string) => `services:\n  web:\n    image: example/web:${tag}\n`

mkdirSync(join(live, 'web'), { recursive: true })
writeFileSync(join(live, 'web', 'docker-compose.yaml'), COMPOSE('1.0.0'))
g(['init', '-q', '-b', 'main'])
g(['add', '-A'])
g(['commit', '-qm', 'fixture'])
g(['checkout', '-q', '-b', 'shipshape/web--web--1.0.1'])
writeFileSync(join(live, 'web', 'docker-compose.yaml'), COMPOSE('1.0.1'))
g(['commit', '-qam', 'chore(deps): web: bump web 1.0.0 -> 1.0.1'])
g(['checkout', '-q', 'main'])
g(['merge', '--no-ff', '-m', 'chore(deps): web: bump web 1.0.0 -> 1.0.1', 'shipshape/web--web--1.0.1'])
const mergeSha = g(['rev-parse', 'HEAD'])

function change(sha: string | null = null): number {
  return Number(
    getDb()
      .prepare(
        `INSERT INTO prs (number, branch, head_sha_pushed, state, scope, merge_commit_sha, created_at) VALUES (0, 'b', 'x', 'merged', 'tag-only', ?, 'now')`,
      )
      .run(sha).lastInsertRowid,
  )
}

test('a local change points at its merge commit', () => {
  const local = change(mergeSha)
  assert.equal(changeUrl(local), `https://github.com/me/homelab/commit/${mergeSha}`)
})

test('rolling back a merge undoes the first-parent change and brings the old version up', async () => {
  const io = fakeIo({ web: 'running' })
  const r = await performRollback({ stack: 'web', services: ['web'], strategy: 'up' }, mergeSha, { io })
  assert.equal(r.ok, true, r.detail)
  assert.equal(readFileSync(join(live, 'web', 'docker-compose.yaml'), 'utf8'), COMPOSE('1.0.0'))
  assert.match(g(['log', '-1', '--format=%s']), /^Revert "chore\(deps\): web: bump web 1\.0\.0 -> 1\.0\.1"/)
  assert.equal(
    g(['rev-list', '--count', '--merges', 'HEAD']),
    '1',
    'the merge stays in the history; the revert sits on top',
  )
  assert.deepEqual(composeCalls(io.calls), ['compose -f web/docker-compose.yaml up -d --no-deps web'])
})

test('a single-parent change is also reverted', async () => {
  writeFileSync(join(live, 'web', 'docker-compose.yaml'), COMPOSE('1.0.2'))
  g(['commit', '-qam', 'chore(deps): web: bump web 1.0.0 -> 1.0.2'])
  const plain = g(['rev-parse', 'HEAD'])
  const r = await performRollback({ stack: 'web', services: ['web'], strategy: 'up' }, plain, {
    io: fakeIo({ web: 'running' }),
  })
  assert.equal(r.ok, true, r.detail)
  assert.equal(r.reverted, true)
  assert.equal(r.recovered, true)
  assert.equal(readFileSync(join(live, 'web', 'docker-compose.yaml'), 'utf8'), COMPOSE('1.0.0'))
  assert.equal(g(['status', '--porcelain']), '')
})

test('a recovery command that throws does not erase the fact that Git was reverted', async () => {
  writeFileSync(join(live, 'web', 'docker-compose.yaml'), COMPOSE('1.0.3'))
  g(['commit', '-qam', 'chore(deps): web: bump web 1.0.0 -> 1.0.3'])
  const bump = g(['rev-parse', 'HEAD'])
  const io = fakeIo({ web: 'running' })
  io.exec = async () => {
    throw new Error('container disappeared during recovery')
  }
  const result = await performRollback({ stack: 'web', services: ['web'], strategy: 'up' }, bump, { io })
  assert.deepEqual([result.ok, result.reverted, result.recovered], [false, true, false])
  assert.match(result.detail, /did not report a definite exit.*container disappeared/)
  assert.equal(readFileSync(join(live, 'web', 'docker-compose.yaml'), 'utf8'), COMPOSE('1.0.0'))
})

for (const race of ['branch-switch', 'branch-advance'] as const) {
  test(`the published-ref CAS handles a ${race} after the last checkout check`, async (t) => {
    const compose = join(live, 'web', 'docker-compose.yaml')
    writeFileSync(compose, COMPOSE('1.0.4'))
    g(['commit', '-qam', `test: prepare ${race}`])
    const bump = g(['rev-parse', 'HEAD'])
    g(['branch', 'other', bump])
    const later = g(['commit-tree', `${bump}^{tree}`, '-p', bump, '-m', 'test: concurrent commit'])

    // A local wrapper can race exactly at update-ref without hooks or another agent.
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
    const shim = mkdtempSync(join(dir, 'cas-'))
    const oldPath = process.env.PATH
    const concurrent = race === 'branch-switch' ? 'switch --quiet other' : `update-ref refs/heads/main ${later} ${bump}`
    writeFileSync(
      join(shim, 'git'),
      `#!/bin/sh
if [ "$1" = update-ref ]; then
  "${realGit}" ${concurrent} || exit $?
fi
exec "${realGit}" "$@"
`,
      { mode: 0o700 },
    )
    process.env.PATH = `${shim}:${oldPath}`
    const io = fakeIo({ web: 'running' })
    t.after(() => {
      process.env.PATH = oldPath
      g(['switch', '--quiet', 'main'])
      // In the branch-switch case no worktree update was done on 'other'.
      assert.equal(g(['status', '--porcelain']), '')
      g(['branch', '-D', 'other'])
    })

    const result = await performRollback({ stack: 'web', services: ['web'], strategy: 'up' }, bump, { io })
    assert.equal(result.recovered, false)
    assert.deepEqual(composeCalls(io.calls), [])
    assert.equal(g(['rev-parse', 'other']), bump, 'a revert must never land on an unvalidated branch')
    assert.equal(readFileSync(compose, 'utf8'), COMPOSE('1.0.4'))
    if (race === 'branch-switch') {
      assert.equal(result.reverted, true)
      assert.equal(g(['symbolic-ref', '--short', 'HEAD']), 'other')
      assert.equal(g(['rev-parse', 'main^1']), bump)
      assert.match(result.detail, /restored checkout and Compose file could not be confirmed/)
    } else {
      assert.equal(result.reverted, false)
      assert.equal(g(['rev-parse', 'main']), later)
      assert.match(result.detail, /published branch could not be updated from its validated commit/)
      // Reset only this scratch fixture so the next test has a fresh image bump.
      g(['reset', '--hard', `${bump}^1`])
    }
  })
}

for (const race of ['branch-switch', 'working-edit'] as const) {
  test(`the checkout update protects against a ${race} at read-tree`, async (t) => {
    const compose = join(live, 'web', 'docker-compose.yaml')
    const composePath = 'web/docker-compose.yaml'
    const bumpText = COMPOSE('1.0.5')
    writeFileSync(compose, bumpText)
    g(['commit', '-qam', `test: prepare checkout ${race}`])
    const bump = g(['rev-parse', 'HEAD'])
    g(['branch', 'other', bump])
    const index = g(['rev-parse', '--path-format=absolute', '--git-path', 'index'])
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
    const shim = mkdtempSync(join(dir, 'checkout-'))
    const attempted = join(shim, 'attempted')
    const oldPath = process.env.PATH
    const concurrent =
      race === 'branch-switch'
        ? `(unset GIT_INDEX_FILE; "${realGit}" switch --quiet other) >"${attempted}" 2>&1`
        : `printf '# concurrent edit\\n' >> "${composePath}"; touch "${attempted}"`
    writeFileSync(
      join(shim, 'git'),
      `#!/bin/sh
if [ "$1" = read-tree ]; then
  ${concurrent}
fi
exec "${realGit}" "$@"
`,
      { mode: 0o700 },
    )
    process.env.PATH = `${shim}:${oldPath}`
    t.after(() => {
      process.env.PATH = oldPath
      g(['switch', '--quiet', 'main'])
      g(['reset', '--hard', 'main'])
      g(['branch', '-D', 'other'])
    })

    const io = fakeIo({ web: 'running' })
    const result = await performRollback({ stack: 'web', services: ['web'], strategy: 'up' }, bump, { io })
    assert.ok(existsSync(attempted), 'the concurrent action must run immediately before read-tree')
    assert.equal(result.reverted, true, result.detail)
    assert.equal(g(['symbolic-ref', '--short', 'HEAD']), 'main')
    assert.equal(g(['rev-parse', 'other']), bump)
    assert.equal(existsSync(`${index}.lock`), false)
    assert.equal(existsSync(join(live, '.git', 'HEAD.lock')), false)
    assert.ok(!readdirSync(join(live, '.git')).some((name) => name.startsWith('shipshape-index-')))
    if (race === 'branch-switch') {
      assert.match(readFileSync(attempted, 'utf8'), /index\.lock.*File exists/)
      assert.equal(result.recovered, true, result.detail)
      assert.equal(g(['status', '--porcelain']), '')
      assert.equal(readFileSync(compose, 'utf8'), COMPOSE('1.0.0'))
      assert.deepEqual(composeCalls(io.calls), ['compose -f web/docker-compose.yaml up -d --no-deps web'])
    } else {
      assert.equal(result.ok, false)
      assert.equal(result.recovered, false)
      assert.equal(readFileSync(compose, 'utf8'), `${bumpText}# concurrent edit\n`)
      assert.equal(g(['show', `:${composePath}`]), bumpText.trim())
      assert.deepEqual(composeCalls(io.calls), [])
    }
  })
}

test('rollback does not remove an index lock held by another Git operation', async (t) => {
  const compose = join(live, 'web', 'docker-compose.yaml')
  writeFileSync(compose, COMPOSE('1.0.6'))
  g(['commit', '-qam', 'test: prepare busy checkout'])
  const bump = g(['rev-parse', 'HEAD'])
  const lock = `${g(['rev-parse', '--path-format=absolute', '--git-path', 'index'])}.lock`
  t.after(() => {
    rmSync(lock, { force: true })
    g(['reset', '--hard', 'main'])
  })

  const io = fakeIo({ web: 'running' })
  const result = await performRollback({ stack: 'web', services: ['web'], strategy: 'up' }, bump, {
    io,
    journal: (entry) => {
      if (entry.state === 'reverted') writeFileSync(lock, 'owned by another process', { flag: 'wx' })
    },
  })
  assert.equal(result.reverted, true, result.detail)
  assert.equal(result.recovered, false)
  assert.equal(readFileSync(lock, 'utf8'), 'owned by another process')
  assert.equal(readFileSync(compose, 'utf8'), COMPOSE('1.0.6'))
  assert.deepEqual(composeCalls(io.calls), [])
})
