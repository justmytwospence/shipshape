import { isAbsolute } from 'node:path'
import { execa } from 'execa'
import { loadPolicy } from '../config.ts'
import type { Policy } from '../policy-schema.ts'
import { env } from '../env.ts'
import {
  DockerUnreadable,
  findForeign,
  httpProbe,
  inspectService,
  inspectServiceContainers,
  missing,
  type ContainerIdentity,
  snapshotOf,
  type ServiceObservation,
  type ServiceSnapshot,
} from './probe.ts'
import { stackPeers, buildableServices } from '../compose/topology.ts'
import { scanRepo } from '../compose/scan.ts'
import { DEFAULT_VERIFY, runVerify, type Verdict } from './verify.ts'
import { dockerEnvOptions } from '../docker/env.ts'
import { getDb } from '../db/index.ts'
import { logEvent } from '../events.ts'
import { notify, resolveIncident } from '../notify/index.ts'
import type { DeployTrigger } from './queue.ts'
import {
  countsAsRunning,
  leftClause,
  observeSet,
  ownerFrom,
  planRun,
  restoredClause,
  type RecordedPlan,
  type RunPlan,
} from './runstate.ts'
import type {
  CommandExit,
  CommandFailureEvidence,
  DeployIo,
  DeployTarget,
  DeployOutcome,
  DockerResult,
} from './types.ts'
import { commandFailureSummary, dockerExit, matchesRecoveryInventory } from './command-failure.ts'
import {
  composePrefix,
  composeScope,
  ownsContainer,
  scopedArgs,
  type ComposeScope,
  type BoundComposeScope,
} from './compose-scope.ts'
import { pullArgs, buildArgs, removeArgs, composeArgs } from './compose-cmd.ts'
import { downAfter, nextStep, failureState } from './outcome.ts'

/**
 * Bringing a merged change up on the host.
 *
 * A change is not done when it is committed; it is done when it is running. Everything
 * before this point only rearranged text.
 *
 * Five things make this narrower than "run compose and hope":
 *
 * 1. **It must never deploy itself.** `docker compose up -d shipshape` replaces the
 *    container running this code, killing the process mid-command -- so the deploy
 *    reports nothing, the database records nothing, and the operator learns about it
 *    from a gap in the log. Excluded unconditionally, not by policy.
 *
 * 2. **Infrastructure comes up from the repository root.** Services in the root compose
 *    file depend on networks that file defines; running their directory's own compose
 *    fails with "refers to undefined network". They are addressed by service name from
 *    the root instead.
 *
 * 3. **An image bump does not re-read image-provided environment.** `up -d` clones the
 *    running container's config, so a variable baked into the old image survives into
 *    the new one and can point at a file that no longer exists. `shipshape.deploy:
 *    rm-first` forces the remove-then-create that re-reads it.
 *
 * 4. **A deploy that starts is not a deploy that worked.** Compose exits 0 as soon as
 *    the container is created; a service that crash-loops thirty seconds later still
 *    looks like success. Health is checked afterwards, and a failure is loud.
 *
 * 5. **It never changes whether a service is running.** Every shipshape verb chooses a
 *    version; none of them means "start my service". So each service is read from docker
 *    immediately before acting: one that is running is brought up on the new version and
 *    verified, and one that is stopped, paused or has no container is left exactly as it
 *    was -- no create, no pull, no start, no rm -- and the outcome says what compose and
 *    `docker start` would each bring back. A docker that cannot be asked fails the deploy
 *    before its first command, because guessing either way changes state. The table,
 *    and the one exception for shipshape's own failed attempts, are in runstate.ts.
 */

export const realIo: DeployIo = {
  observe: (project, service) => inspectService(project, service),
  inventory: (project, service) => inspectServiceContainers(project, service),
  foreign: (project, stack, service) => findForeign(project, stack, service),
  effectiveProject: async (scope) => {
    if (!isAbsolute(scope.cwd)) return null
    try {
      const r = await execa('docker', [...composePrefix(scope, false), 'config', '--format', 'json'], {
        cwd: scope.cwd,
        input: scope.input,
        reject: false,
        timeout: 30_000,
        ...dockerEnvOptions(),
      })
      const exit = dockerExit(r)
      if (exit.kind !== 'exited' || exit.code !== 0) return null
      const name: unknown = JSON.parse(r.stdout).name
      return typeof name === 'string' ? name : null
    } catch {
      // Resolved Compose output may contain secrets. Only the project name leaves here.
      return null
    }
  },
  localImageId: async (ref) => {
    const r = await execa('docker', ['image', 'inspect', '--format', '{{.Id}}', '--', ref], {
      reject: false,
      timeout: 15_000,
      ...dockerEnvOptions(),
    })
    const exit = dockerExit(r)
    const id = r.stdout.trim()
    return exit.kind === 'exited' && exit.code === 0 && /^sha256:[a-f0-9]{64}$/.test(id) ? id : null
  },
  exec: (args, opts) =>
    execa('docker', scopedArgs(args, opts.compose), {
      cwd: opts.cwd,
      input: opts.compose.input,
      reject: false,
      timeout: opts.timeout,
      ...dockerEnvOptions(),
    }),
  verify: (target, _project, snapshot, policy, pinned, scope, ids) =>
    verifyDeploy(target, scope, snapshot, policy, pinned, ids),
  peers: (stack) => stackPeers(stack),
  pinned: (stack, policy) => pinnedRefs(stack, policy),
  buildable: (stack, services, policy) => buildableServices(stack, services, policy),
  rebuildable: (stack, services, policy) => buildableServices(stack, services, policy, env.repoDir, { forks: false }),
  now: () => Date.now(),
}

/**
 * Why this deploy must not run, or null when it may.
 *
 * Separated from the execution so the reasons are testable without a Docker daemon,
 * and so the dashboard can explain a held deploy without attempting one.
 */
export function refuseReason(target: DeployTarget, opts: { selfStack: string; excluded: string[] }): string | null {
  if (target.stack === opts.selfStack) {
    return 'shipshape does not deploy itself — the container running the deploy would be replaced mid-command'
  }
  if (opts.excluded.includes(target.stack)) return `${target.stack} is an excluded stack`
  if (target.services.length === 0) return 'no services to deploy'
  return null
}

/**
 * Why a deploy stopped before its first command: docker could not say what is there.
 *
 * One sentence for every reader of docker on this path -- the target, its namespace
 * owners, the orphan check -- because to the operator they are the same failure.
 */
function unreadableReason(services: string[], err: Error): string {
  return `could not ask docker whether ${services.join(', ')} ${services.length === 1 ? 'is' : 'are'} running: ${err.message}`
}

type DeployFailure = Extract<DeployOutcome, { ok: false }>

/**
 * Bring up what is running, leave what is not, and verify what came up.
 *
 * The order is the promise. Read every service; plan; pull only what the plan brings up;
 * read and plan again, because a pull can take minutes and a service stopped meanwhile
 * must drop out; write the plan down; and only then remove or recreate anything. A
 * deploy that brings nothing up runs no compose command at all.
 *
 * `carried` names the services shipshape's own earlier attempt left down (see
 * `carriedFor`); `record` is called with the plan immediately before the first command
 * that changes anything, or before returning when nothing will.
 */
export async function deploy(
  target: DeployTarget,
  opts: {
    carried?: ReadonlySet<string>
    record?: (p: RecordedPlan) => void
    recordFailure?: (phase: CommandFailureEvidence['phase'], exit: CommandExit) => void
    io?: DeployIo
    recovery?: {
      scope: BoundComposeScope
      inventory: Record<string, ContainerIdentity[]>
      pins: ReadonlyMap<string, string>
      imageIds: ReadonlyMap<string, string>
    }
  } = {},
): Promise<DeployOutcome> {
  const io = opts.io ?? realIo
  const { policy } = loadPolicy()
  const refusal = refuseReason(target, {
    selfStack: env.selfStack,
    excluded: policy.exclude_stacks,
  })
  if (refusal) return { ok: false, phase: 'refused', reason: refusal }

  const { recovery } = opts
  const scope = recovery?.scope ?? composeScope(target.stack)
  const { project } = scope
  const services = [...new Set(target.services)]
  const ownerOf = ownerFrom(io.peers(target.stack))
  const carried = new Set(opts.carried)
  const started = io.now()

  // What is there now, and what that means. It cannot be recovered afterwards -- the
  // container this is about to remove is the only record of it -- and it is the plan, the
  // rollback target and the baseline the restart counter is measured against.
  const plannedServices = observeSet(services, ownerOf)
  const inspectedServices = [...new Set([...plannedServices, ...Object.keys(recovery?.inventory ?? {})])]
  type Read = { seen: Map<string, ServiceObservation>; plan: RunPlan; inventory: Record<string, ContainerIdentity[]> }
  let preceding: Map<string, ServiceObservation> | undefined
  const look = async (): Promise<Read | DeployFailure> => {
    try {
      const entries = await Promise.all(
        inspectedServices.map(async (s) => [s, await io.inventory(project, s)] as const),
      )
      const inventory = Object.fromEntries(entries)
      for (const [s, containers] of entries) {
        if (containers.length > 1) {
          return {
            ok: false,
            phase: 'inspect',
            cause: 'ambiguous',
            reason: `${s} has multiple managed containers: ${containers.map((c) => `${c.name} (${c.observation.id}, ${c.observation.state})`).join(', ')}`,
          }
        }
        const expected = recovery?.inventory[s]
        if (recovery && plannedServices.includes(s) && (!expected || !matchesRecoveryInventory(expected, containers))) {
          return {
            ok: false,
            phase: 'inspect',
            reason: `${s} changed during rollback; recovery did not touch any container`,
          }
        }
        const wrong = containers.find((c) => !ownsContainer(scope, s, c))
        if (wrong) {
          return {
            ok: false,
            phase: 'inspect',
            cause: 'ambiguous',
            reason: `${s} has a container (${wrong.name}) whose Compose project, working directory or config files do not match ${project} in ${scope.workingDir}`,
          }
        }
      }
      const seen = new Map(entries.map(([s, containers]) => [s, containers[0]?.observation ?? missing(s)]))
      for (const s of services) {
        const o = seen.get(s)!
        const previous = preceding?.get(s)
        // A long pull/build is not permission to carry a newly stopped service back up.
        if (previous && (countsAsRunning(previous.state) || previous.id !== o.id || previous.state !== o.state))
          carried.delete(s)
        if (o.found) continue
        // No container under this project is only "no container" if no other project is
        // holding one from the same directory. A running orphan would otherwise read as
        // left stopped, which is false in the one way that matters.
        const desc = await io.foreign(project, target.stack, s)
        if (desc) {
          // `foreignFrom` ends the description with the container's name in parentheses.
          const container = /\(([^()]+)\)$/.exec(desc)?.[1]
          return {
            ok: false,
            phase: 'inspect',
            reason: `${s} has a container from ${desc}, so shipshape cannot tell whether it is this service`,
            cause: 'orphan',
            ...(container ? { container } : {}),
          }
        }
      }
      preceding = seen
      const plan = planRun({ services, seen, ownerOf, carried })
      if (recovery && plan.up.length !== services.length) {
        return {
          ok: false,
          phase: 'inspect',
          reason: 'not all original services can be restored without starting a stopped service or dependency',
        }
      }
      return { seen, plan, inventory }
    } catch (err) {
      if (!(err instanceof DockerUnreadable)) throw err
      // A docker that cannot say what is there cannot say whether it is running, and
      // either guess changes state: starting a parked service, or leaving a running one
      // on the old version while reporting it stopped. Stop before the first command.
      return { ok: false, phase: 'inspect', reason: unreadableReason(target.services, err) }
    }
  }

  const checkProject = async (): Promise<DeployFailure | null> => {
    // For a bound recovery the no-override config was checked before the revert,
    // and the exact bytes and -p/--project-directory are passed to Compose on launch.
    if (recovery || (project && (await io.effectiveProject(scope)) === project)) return null
    return {
      ok: false,
      phase: 'inspect',
      cause: 'ambiguous',
      reason: `the effective Compose project could not be confirmed as ${project} in ${scope.workingDir}`,
    }
  }
  let read = await look()
  if ('ok' in read) return read
  if (read.plan.up.length) {
    const wrongProject = await checkProject()
    if (wrongProject) return wrongProject
    if (recovery) {
      const mismatch = await recoveryImageMismatch(io, recovery.pins, recovery.imageIds)
      if (mismatch) return { ok: false, phase: 'refused', reason: mismatch }
    }
    // Config evaluation and image inspection can take time. Read containers last.
    read = await look()
    if ('ok' in read) return read
  }

  // Pull and build only what is running. After every wait, check ownership and plan
  // again, including after a second pull or build for a newly running member. Each
  // preparation is done at most once per service, so changes cannot keep this looping.
  const pulled = new Set<string>()
  const built = new Set<string>()
  for (;;) {
    const { up } = read.plan
    const toPull = target.pull ? up.filter((s) => !pulled.has(s)) : []
    const toBuild = up.filter((s) => !built.has(s) && target.build?.includes(s))
    const pull = toPull.length > 0 ? pullArgs({ ...target, services: toPull }) : null
    const build = pull ? null : buildArgs({ ...target, services: toBuild })
    const prep = pull ?? build
    if (!prep) break
    const r = await io.exec(prep.args, { cwd: prep.cwd, timeout: pull ? 600_000 : 1_800_000, compose: scope })
    const exit = dockerExit(r)
    if (exit.kind !== 'exited' || exit.code !== 0) {
      return {
        ok: false,
        phase: pull ? 'pull' : 'build',
        reason: pull ? 'could not pull the new image' : 'could not build the image',
        stderr: tail(r.stderr),
        up,
      }
    }
    for (const s of pull ? toPull : toBuild) (pull ? pulled : built).add(s)
    read = await look()
    if ('ok' in read) return read
  }
  const { seen, plan, inventory } = read
  const pinned = recovery ? new Map(recovery.pins) : io.pinned(target.stack, policy)

  const recorded: RecordedPlan = {
    v: 1,
    at: new Date(io.now()).toISOString(),
    seen: services.map((s) => snapshotOf(seen.get(s) ?? missing(s))),
    inventory,
    pins: Object.fromEntries(pinned),
    ...plan,
  }
  opts.record?.(recorded)

  const notes = [
    ...plan.restored.map(restoredClause),
    ...plan.left.map((l) => leftClause(l, pinned.get(l.service) ?? null, { pull: !!target.pull })),
  ]

  if (plan.up.length === 0) {
    return {
      ok: true,
      healthy: false,
      up: [],
      left: plan.left,
      restored: [],
      notes,
      plan: recorded,
      detail: notes.join('; '),
    }
  }

  // From here on, only the running subset exists as far as compose is concerned: named
  // explicitly, under --no-deps, so nothing left stopped is reached through the graph.
  const upTarget: DeployTarget = { ...target, services: plan.up }

  const readMutationInventory = () =>
    Promise.all(
      inspectedServices.map(async (s) => {
        try {
          const containers = await io.inventory(project, s)
          const foreign = containers.length === 0 && plan.up.includes(s) && (await io.foreign(project, target.stack, s))
          return { s, containers, uncertain: !!foreign || containers.some((c) => !ownsContainer(scope, s, c)) }
        } catch {
          return { s, containers: undefined, uncertain: true }
        }
      }),
    )

  // Inventory (including left services and namespace owners) is the evidence. The
  // state-only array is retained for alert compatibility, never used to infer identity.
  const commandFailed = async (
    phase: CommandFailureEvidence['phase'],
    result: DockerResult,
    blocked?: { reason: string; readings: Awaited<ReturnType<typeof readMutationInventory>> },
  ): Promise<DeployFailure> => {
    const exit = dockerExit(result)
    opts.recordFailure?.(phase, exit)
    const readings = blocked?.readings ?? (await readMutationInventory())
    return {
      ok: false,
      phase,
      reason:
        blocked?.reason ??
        (exit.kind === 'interrupted'
          ? `${exit.reason} during Compose ${phase}; the daemon may still be working`
          : phase === 'rm'
            ? 'could not remove the old container'
            : 'compose failed'),
      stderr: tail(result.stderr),
      plan: recorded,
      after: plan.up.map((s) => {
        const reading = readings.find((r) => r.s === s)!
        const containers = reading.containers
        return {
          service: s,
          state:
            reading.uncertain || !containers || containers.length > 1
              ? 'unknown'
              : (containers[0]?.observation.state ?? 'absent'),
        }
      }),
      commandFailure: {
        phase,
        exit,
        before: inventory,
        after: Object.fromEntries(
          readings.flatMap(({ s, containers }) => (containers ? [[s, containers] as const] : [])),
        ),
        unreadable: readings.filter((r) => r.uncertain).map((r) => r.s),
      },
    }
  }

  const mutate = async (phase: CommandFailureEvidence['phase'], args: string[], timeout: number) => {
    let result: DockerResult
    try {
      result = await io.exec(args, { cwd: scope.cwd, timeout, compose: scope })
    } catch (err) {
      // A thrown execution is no proof the daemon did not accept the request.
      result = { stderr: (err as Error).message }
    }
    const exit = dockerExit(result)
    if (exit.kind !== 'exited' || exit.code !== 0) return commandFailed(phase, result)
    if (phase === 'rm') {
      // Removal can take time; don't let the subsequent up reach a container
      // that appeared under this project/service from a different config.
      const readings = await readMutationInventory()
      const wrong = readings.find((r) => r.uncertain || (r.containers?.length ?? 0) > 1)
      if (wrong)
        return commandFailed(phase, result, {
          reason: `${wrong.s}'s Compose ownership could not be confirmed after removal; up was not attempted`,
          readings,
        })
    }
    return null
  }
  if (target.strategy === 'rm-first') {
    const failure = await mutate('rm', removeArgs(upTarget).args, 120_000)
    if (failure) return failure
  }

  const failure = await mutate('up', composeArgs(upTarget).args, 600_000)
  if (failure) return failure

  const verdict = await io.verify(
    upTarget,
    project,
    recorded.seen.filter((s) => plan.up.includes(s.service)),
    policy,
    pinned,
    scope,
    recovery?.imageIds,
  )
  const secs = Math.round((io.now() - started) / 1000)
  const names = plan.up.join(', ')
  const healthy = verdict.kind === 'passed' || verdict.kind === 'degraded'
  const also = notes.length > 0 ? `; ${notes.join('; ')}` : ''
  return {
    ok: true,
    healthy,
    verdict,
    up: plan.up,
    left: plan.left,
    restored: plan.restored,
    notes,
    plan: recorded,
    detail:
      verdict.kind === 'passed'
        ? `${names} up in ${secs}s${also}`
        : verdict.kind === 'degraded'
          ? `${names} up in ${secs}s, with warnings — ${verdict.detail}${also}`
          : `${names} — ${verdict.detail}${plan.left.length ? `; left stopped: ${plan.left.map((l) => l.service).join(', ')}` : ''}`,
  }
}

/**
 * Which ref the verifier should expect a freshly-deployed container to be running.
 *
 * The file wins, and that ordering is the entire fix. `images.image_ref` is a snapshot
 * the scan takes once a day; a deploy happens seconds after a merge, so that row still
 * holds the pre-bump tag. Comparing a correctly-updated container against it reported
 * `image-mismatch` -- a hard failure -- on every unattended deploy, which then rolled
 * back a change that had worked. The database is kept only as a fallback for a service
 * the scan can see and the file read could not.
 */
export function expectedRef(
  service: string,
  fromFile: Map<string, string | null>,
  fromDb: Map<string, string | null>,
): string | null {
  return fromFile.get(service) ?? fromDb.get(service) ?? null
}

/**
 * What the compose file pins RIGHT NOW for each service of a stack, read from disk rather
 * than from the database.
 *
 * `images.image_ref` is a snapshot taken by the last scan, and the scan runs once a day. A
 * deploy happens seconds after a merge, so that row still holds the tag from before the
 * bump -- and comparing the (correct) running container against it made every single
 * unattended deploy fail `image-mismatch` and roll back. It never showed up while
 * `paused: true`, because nothing had ever deployed unattended.
 *
 * The file is the source of truth everywhere else in shipshape, and by this point it has
 * been fast-forwarded (or reverted, for a rollback), so read it. Read once per deploy,
 * before anything runs, because two readers need it: the verifier's image check, and the
 * sentence that tells an operator which version compose would bring a left service up on.
 */
function pinnedRefs(stack: string, policy: Policy): Map<string, string | null> {
  const pinned = new Map<string, string | null>()
  try {
    // `imageRaw` is the ref exactly as written in the file, which is what `image_ref`
    // stores and what the container reports -- the three have to be the same shape or
    // the comparison is meaningless.
    for (const svc of scanRepo(env.repoDir, policy.exclude_stacks)) {
      if (svc.stack === stack) pinned.set(svc.service, svc.imageRaw ?? null)
    }
  } catch {
    // Unreadable compose files are the deploy's problem, not the verifier's. Falling
    // back to the database keeps the old behaviour rather than skipping the check, and
    // a left clause without a version says "the version in the compose file".
  }
  return pinned
}

export async function recoveryImageMismatch(
  io: DeployIo,
  pins: ReadonlyMap<string, string>,
  ids: ReadonlyMap<string, string>,
): Promise<string | null> {
  for (const [service, ref] of pins) {
    const original = ids.get(service)
    const local = await io.localImageId(ref).catch(() => null)
    if (!original || original !== local) {
      return `${service}: local image ${ref} does not resolve to the original image ID (${original ?? 'unknown'}; now ${local ?? 'unavailable'})`
    }
    if ((await io.localImageId(original).catch(() => null)) !== original)
      return `${service}: the original image ID (${original}) is not available by ID locally`
  }
  return null
}

/** Wire the pure verifier to the real docker, and to this service's declared probe port. */
async function verifyDeploy(
  target: DeployTarget,
  scope: ComposeScope,
  snapshot: ServiceSnapshot[],
  policy: Policy,
  pinned: Map<string, string | null>,
  expectedIds?: ReadonlyMap<string, string>,
): Promise<Verdict> {
  const db = getDb()
  const meta = new Map(
    target.services.map((service) => {
      const row = db
        .prepare(`SELECT probe_port, image_ref FROM images WHERE stack = ? AND service = ?`)
        .get(target.stack, service) as { probe_port: number | null; image_ref: string | null } | undefined
      return [service, row ?? { probe_port: null, image_ref: null }]
    }),
  )

  const expectedImageRef = (service: string): string | null =>
    expectedRef(service, pinned, new Map([...meta].map(([k, v]) => [k, v.image_ref ?? null])))

  return runVerify(
    target.services,
    snapshot,
    { ...DEFAULT_VERIFY, windowS: policy.deploy.verify_window_s },
    {
      observe: async (service) => {
        const containers = await inspectServiceContainers(scope.project, service)
        if (containers.length > 1 || containers.some((c) => !ownsContainer(scope, service, c)))
          throw new DockerUnreadable(`ambiguous Compose ownership for ${service}`)
        return containers[0]?.observation ?? missing(service)
      },
      probe: async (obs) => {
        if (policy.deploy.probe !== 'auto') return undefined
        const port = meta.get(obs.service)?.probe_port
        if (!port) return undefined
        // The traefik network is where every routed service is reachable; fall back to
        // whatever address it has if this one is not on it.
        const ip = obs.ips.traefik ?? Object.values(obs.ips)[0]
        if (!ip) return undefined
        return httpProbe(ip, port)
      },
      expectedImageRef: (service) => (expectedIds?.has(service) ? null : expectedImageRef(service)),
      expectedImageId: (service) => expectedIds?.get(service),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: () => Date.now(),
    },
  )
}

function tail(s: unknown): string {
  return String(s ?? '')
    .split('\n')
    .filter(Boolean)
    .slice(-6)
    .join('\n')
    .slice(0, 600)
}

/** Run a deploy for a shipped change and record what happened. */
export async function deployChange(
  target: DeployTarget,
  deployId?: number,
  opts: {
    carried?: ReadonlySet<string>
    io?: DeployIo
    /** Who asked, so the alert names the button this update offers. */
    trigger?: DeployTrigger
    /** Keep ownership of failed rows and their one final alert with the queue. */
    deferFailure?: boolean
  } = {},
): Promise<DeployOutcome> {
  // Which of these are built from source is read from the file now rather than carried on
  // the queue row: a merged retire has just removed the `build:` block, and a merged bump
  // has just moved its pin, and the deploy must follow the file either way.
  if (target.build === undefined) {
    const { policy } = loadPolicy()
    target = { ...target, build: (opts.io ?? realIo).buildable(target.stack, target.services, policy) }
  }
  const outcome = await deploy(target, {
    carried: opts.carried,
    io: opts.io,
    recordFailure:
      opts.deferFailure && deployId !== undefined
        ? (phase, exit) => {
            getDb()
              .prepare(`UPDATE deploys SET diagnosis = ? WHERE id = ?`)
              .run(
                JSON.stringify({
                  remediation: 'started',
                  rollback: { state: 'assessing' },
                  commandExit: { phase, exit },
                }),
                deployId,
              )
          }
        : undefined,
    // Written before the first command rather than with the result, because the reader
    // that needs it most is the one that runs after this process did not finish: a
    // reclaimed attempt, or the next deploy of a service this one left down.
    record:
      deployId !== undefined
        ? (p) => {
            getDb().prepare(`UPDATE deploys SET snapshot = ? WHERE id = ?`).run(JSON.stringify(p), deployId)
          }
        : undefined,
  })
  const now = new Date().toISOString()
  const detail = outcome.ok ? outcome.detail : `${outcome.reason}${outcome.stderr ? `\n${outcome.stderr}` : ''}`
  const finalFailure =
    opts.deferFailure && deployId !== undefined && (!outcome.ok || (!outcome.healthy && outcome.up.length > 0))
  // Nothing brought up is its own status, not `deployed`: nothing is soaking, and nothing
  // is verified. `healthy` stays 0 for it, which is what keeps it from ever being carried.
  const status = !outcome.ok
    ? 'failed'
    : outcome.up.length === 0
      ? 'left-stopped'
      : outcome.healthy
        ? 'deployed'
        : 'failed'

  if (deployId === undefined) {
    // No queue row: a deploy asked for directly rather than by a merge. Record it as
    // finished history rather than inventing a job nobody will drain.
    getDb()
      .prepare(
        `INSERT INTO deploys (stack, services, strategy, ok, healthy, detail,
                              status, started_at, finished_at, created_at, diagnosis)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        target.stack,
        [...new Set(target.services)].join(' '),
        target.strategy,
        outcome.ok ? 1 : 0,
        outcome.ok && outcome.healthy ? 1 : 0,
        detail,
        status,
        now,
        now,
        now,
        !outcome.ok && outcome.commandFailure ? JSON.stringify({ commandFailure: outcome.commandFailure }) : null,
      )
  } else if (finalFailure) {
    // A process that stops after a failed command or an unsuccessful verification
    // must not return to generic retry, even when the evidence is too weak to revert.
    const evidence = !outcome.ok ? outcome.commandFailure : undefined
    const remediation = evidence || (outcome.ok && outcome.up.length > 0)
    getDb()
      .prepare(`UPDATE deploys SET detail = ?, diagnosis = ? WHERE id = ?`)
      .run(
        detail,
        JSON.stringify({
          commandFailure: evidence,
          remediation: remediation ? 'started' : undefined,
          rollback: remediation ? { state: 'assessing' } : undefined,
        }),
        deployId,
      )
  } else {
    getDb()
      .prepare(
        `UPDATE deploys SET ok = ?, healthy = ?, detail = ?, status = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(outcome.ok ? 1 : 0, outcome.ok && outcome.healthy ? 1 : 0, detail, status, now, deployId)
  }

  if (!outcome.ok) {
    logEvent({
      level: 'error',
      kind: 'deploy',
      stack: target.stack,
      message: `deploy of ${target.stack} failed after the change shipped`,
      detail: `${outcome.reason}${outcome.stderr ? `\n${outcome.stderr}` : ''}`,
    })
    if (finalFailure) return outcome
    await announceDeployFailure(target, outcome, opts.trigger)
    return outcome
  }

  if (outcome.up.length === 0) {
    // Nothing was running, so nothing was started, and nothing went wrong: an Activity
    // line, not an alert. The update reads Left stopped and the detail says what compose
    // and `docker start` would each bring back.
    logEvent({
      level: 'info',
      kind: 'deploy',
      stack: target.stack,
      message: `${target.stack} left stopped`,
      detail: outcome.detail,
    })
    return outcome
  }

  if (!outcome.healthy) {
    // Started but unhealthy is the dangerous outcome: it looks deployed and is not.
    logEvent({
      level: 'error',
      kind: 'deploy',
      stack: target.stack,
      message: `${target.stack} deployed but is not healthy`,
      detail: outcome.detail,
    })
    // A failed verdict is not this function's to announce. runDeployJob hands it to
    // handleFailure, which alerts on every branch with what it did about it -- rolled back,
    // rollback failed, or roll back by hand. Alerting here as well buzzed the phone at
    // priority 5 with "roll back by hand" moments before shipshape did it, and undid
    // handleFailure's deliberate priority 4 for a lab that put itself back. A blind
    // verifier (`error`) never reaches handleFailure, so this is its only alert.
    if (finalFailure) return outcome
    await announceDeployFailure(target, outcome, opts.trigger)
    return outcome
  }

  logEvent({
    level: 'info',
    kind: 'deploy',
    stack: target.stack,
    message: `${target.stack} deployed`,
    detail: outcome.detail,
  })
  // A verified deploy is the stack's recovery: close whatever an earlier one left open.
  await resolveIncident(`shipshape:deploy:${target.stack}`)
  return outcome
}

/** Direct deploys send this themselves; the queue sends it only after finishing its row. */
export async function announceDeployFailure(
  target: DeployTarget,
  outcome: DeployOutcome,
  trigger?: DeployTrigger,
): Promise<void> {
  const common = { key: `shipshape:deploy:${target.stack}`, tags: ['rotating_light'], eventClass: 'broken' as const }
  if (outcome.ok) {
    await notify({
      ...common,
      title: `shipshape: ${target.stack} unhealthy after deploy`,
      body: `${target.stack}: ${outcome.detail}\n\nCheck the running containers before retrying or rolling back.`,
      priority: 5,
    })
    return
  }
  const down = downAfter(outcome, target.strategy)
  const meant = outcome.plan?.up ?? outcome.up ?? target.services
  const next = nextStep(outcome, { ...target, services: meant }, trigger)
  const evidence = outcome.commandFailure ? `\n\n${commandFailureSummary(outcome.commandFailure, meant)}` : ''
  await notify({
    ...common,
    title: down ? `shipshape: ${target.stack} is DOWN — deploy failed` : `shipshape: deploy failed — ${target.stack}`,
    body: `The change shipped but ${(meant.length ? meant : target.services).join(', ')} did not deploy.\n\n${outcome.reason}\n\n${failureState(outcome, target.strategy)}${evidence}\n\n${next}`,
    priority: down ? 5 : 4,
  })
}
