import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import {
  DockerUnreadable,
  findForeign,
  foreignFrom,
  inspectService,
  inspectServiceContainers,
  parseInspect,
  primary,
  readInspect,
  readPs,
  stackDir,
  type ExecResult,
} from '../src/deploy/probe.ts'

/**
 * "No container" and "could not ask" are different answers.
 *
 * They were one value. A `docker ps` that failed -- no permission on the socket, a
 * daemon mid-restart -- came back as an empty list, the empty list read as absent, and
 * the verifier treats a persistent absence as a hard failure: a blind verifier failed
 * good deploys and reverted main. Everything here is pure or runs against a scripted
 * exec, so no daemon is anywhere near it.
 */

/** A docker that answers from a script, one reply per call, `ps` and `inspect` separately. */
function scripted(ps: ExecResult[], inspect: ExecResult[]) {
  const calls: string[][] = []
  const exec = async (args: string[]): Promise<ExecResult> => {
    calls.push(args)
    const next = args[0] === 'ps' ? ps.shift() : inspect.shift()
    if (!next) throw new Error(`unscripted docker ${args.join(' ')}`)
    return next
  }
  return { exec, calls }
}

test('a docker that cannot be reached is not a stopped service', () => {
  assert.throws(
    () =>
      readPs({
        exitCode: 1,
        stdout: '',
        stderr: 'Cannot connect to the Docker daemon at unix:///nonexistent.sock. Is the docker daemon running?',
      }),
    (e: unknown) => e instanceof DockerUnreadable && /Cannot connect/.test(e.message),
  )
})

test('a docker that never answers is not a stopped service', () => {
  assert.throws(() => readPs({ timedOut: true }), DockerUnreadable)
})

test('no container is absent, and only when docker said so', () => {
  assert.deepEqual(readPs({ exitCode: 0, stdout: '' }), [])
  assert.deepEqual(readPs({ exitCode: 0, stdout: 'a\n\nb\n' }), ['a', 'b'])
})

test('inspect printing [] while failing is not an empty answer', () => {
  // `docker inspect` writes `[]` to stdout even when it never reached the daemon, so the
  // exit code has to be read first or this looks exactly like "nothing there".
  assert.throws(
    () =>
      readInspect('svc', {
        exitCode: 1,
        stdout: '[]',
        stderr: 'permission denied while trying to connect to the Docker daemon socket',
      }),
    DockerUnreadable,
  )
})

test('a container that vanished is gone', () => {
  assert.equal(readInspect('svc', { exitCode: 1, stdout: '[]', stderr: 'Error: No such object: 0123456789ab' }), 'gone')
})

test('unreadable output is not a container', () => {
  assert.throws(() => readInspect('svc', { exitCode: 0, stdout: 'nope' }), DockerUnreadable)
  assert.throws(
    () => readInspect('svc', { exitCode: 0, stdout: '[{"Id":"x"}]' }),
    (e: unknown) => e instanceof DockerUnreadable && /no state/.test(e.message),
  )
})

test('any running container makes the service running', async () => {
  assert.equal(
    primary([parseInspect('s', { State: { Status: 'exited' } }), parseInspect('s', { State: { Status: 'running' } })])
      .state,
    'running',
  )

  const { exec, calls } = scripted(
    [{ exitCode: 0, stdout: 'a\nb\n' }],
    [
      {
        exitCode: 0,
        stdout: JSON.stringify([
          { Id: 'a', State: { Status: 'exited' } },
          { Id: 'b', State: { Status: 'running' } },
        ]),
      },
    ],
  )
  const obs = await inspectService('p', 's', exec)
  assert.equal(obs.state, 'running')
  assert.equal(obs.id, 'b')
  assert.deepEqual(calls[1], ['inspect', 'a', 'b'], 'every listed container is read, not the first')
})

const fullId = (char: string) => char.repeat(64)
const container = (char: string, state: string, labels: Record<string, string> = {}) => ({
  Id: fullId(char),
  Name: `/temporary_${char}_app`,
  State: { Status: state },
  Config: {
    Labels: {
      'com.docker.compose.project': 'p',
      'com.docker.compose.service': 'app',
      'com.docker.compose.oneoff': 'False',
      'com.docker.compose.container-number': '1',
      'com.docker.compose.project.working_dir': '/srv/p',
      'com.docker.compose.project.config_files': '/srv/p/compose.yaml,/srv/p/compose.override.yaml',
      ...labels,
    },
  },
})
const listed = (...chars: string[]) => ({ exitCode: 0, stdout: chars.map(fullId).join('\n') })
const inspected = (...entries: ReturnType<typeof container>[]) => ({ exitCode: 0, stdout: JSON.stringify(entries) })

test('strict inventory returns every managed match with full IDs in either order, excluding one-offs', async () => {
  for (const states of [
    ['running', 'exited', 'created'],
    ['created', 'exited', 'running'],
  ]) {
    const managed = states.map((state, i) => container(['a', 'b', 'c'][i]!, state))
    const { exec, calls } = scripted(
      [listed('a', 'b', 'c', 'd'), listed('d', 'b', 'c', 'a')],
      [inspected(...managed, container('d', 'running', { 'com.docker.compose.oneoff': 'True' }))],
    )
    const got = await inspectServiceContainers('p', 'app', exec)
    assert.deepEqual(
      got.map((c) => [c.name, c.observation.id, c.observation.state, c.number, c.workingDir, c.configFiles]),
      managed.map((c) => [
        c.Name.slice(1),
        c.Id,
        c.State.Status,
        '1',
        '/srv/p',
        '/srv/p/compose.yaml,/srv/p/compose.override.yaml',
      ]),
    )
    assert.ok(calls[0]!.includes('--no-trunc'))
    assert.deepEqual(calls[1], ['container', 'inspect', ...['a', 'b', 'c', 'd'].map(fullId)])
  }
})

test('an unstable listing, broken Docker, or mismatched ownership cannot prove inventory', async () => {
  const mismatch = inspected(container('a', 'running', { 'com.docker.compose.project': 'other' }))
  const tests = [
    scripted([{ exitCode: 1, stdout: '' }], []),
    scripted([listed('a')], [{ exitCode: 1, stdout: '[]', stderr: 'No such object' }]),
    scripted([listed('a')], [inspected(container('b', 'running'))]),
    scripted([listed('a')], [mismatch]),
    scripted([listed('a'), listed('a', 'b')], [inspected(container('a', 'running'))]),
  ]
  for (const { exec } of tests) await assert.rejects(inspectServiceContainers('p', 'app', exec), DockerUnreadable)
  assert.deepEqual(await inspectServiceContainers('p', 'app', scripted([listed()], []).exec), [])
})

test('a container from another project in the same directory is an orphan', () => {
  // Compose's own lookup and the project-scoped `ps` both miss a container started under an
  // older project name. Without this, a running orphan would read "left stopped (no container)".
  const listed = [
    'abc\tbitwarden\t/srv/homelab/bitwarden\tbitwarden',
    'def\tother\t/srv/homelab/other\tbitwarden',
    'ghi\tbw-old\t/srv/homelab/bitwarden\tbitwarden',
  ].join('\n')
  assert.equal(foreignFrom(listed, 'bitwarden', 'bitwarden'), 'compose project "bw-old" (bitwarden)')
  assert.equal(foreignFrom('', 'bitwarden', 'bitwarden'), null)
  assert.equal(foreignFrom('abc\tbw-old\t/srv/homelab/bitwarden\tbitwarden\tTrue', 'bitwarden', 'bitwarden'), null)
  assert.equal(foreignFrom('abc\t\t\tbitwarden', 'bitwarden', 'bitwarden'), null, 'no compose labels is no project')
  assert.equal(foreignFrom('abc\tbw-old\t\tbitwarden', 'homelab', ''), null, 'no working directory is no match')
})

test('the orphan check is as strict about docker as every other read', async () => {
  const blind = scripted([{ exitCode: 1, stderr: 'permission denied while trying to connect' }], [])
  await assert.rejects(findForeign('bitwarden', 'bitwarden', 'bitwarden', blind.exec), DockerUnreadable)

  const seen = scripted([{ exitCode: 0, stdout: 'ghi\tbw-old\t/srv/homelab/bitwarden\tbitwarden\n' }], [])
  assert.equal(
    await findForeign('bitwarden', 'bitwarden', 'bitwarden', seen.exec),
    'compose project "bw-old" (bitwarden)',
  )
  assert.deepEqual(seen.calls[0]!.slice(0, 4), [
    'ps',
    '--all',
    '--filter',
    'label=com.docker.compose.service=bitwarden',
  ])
})

test('a root or included stack lives in the repository directory', () => {
  const repo = mkdtempSync(join(tmpdir(), 'homelab-'))
  try {
    writeFileSync(join(repo, 'docker-compose.yaml'), 'include:\n  - pihole/docker-compose.yaml\n')
    assert.equal(stackDir('root', repo), basename(repo))
    assert.equal(stackDir('pihole', repo), basename(repo))
    assert.equal(stackDir('bitwarden', repo), 'bitwarden')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('vanished between ps and inspect reads absent', async () => {
  const { exec } = scripted(
    [
      { exitCode: 0, stdout: 'a' },
      { exitCode: 0, stdout: '' },
    ],
    [{ exitCode: 1, stdout: '[]', stderr: 'Error: No such object: a' }],
  )
  const obs = await inspectService('p', 's', exec)
  assert.equal(obs.found, false)
  assert.equal(obs.state, 'absent')
})
