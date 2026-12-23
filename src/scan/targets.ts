import type { Policy } from '../policy-schema.ts'
import { env } from '../env.ts'
import { getDb } from '../db/index.ts'
import { scanRepo, type ScannedService } from '../compose/scan.ts'
import type { Detection } from '../detect.ts'
import { tagReleasedAt } from '../gitops/policy-inputs.ts'
import { makeLookups } from '../groups.ts'
import { classFor, shipsUnasked, type ServiceClass } from '../policy.ts'
import type { NewerTag } from '../versions/compare.ts'

/**
 * Which versions of one service are on offer after a scan.
 *
 * The newest, always: it is what the pages show and what a person ships. But an update ships
 * on its own only once its release is `ship.cooldown_days` old, and a project that releases
 * more often than that never has a newest release that old: each one replaced the last while
 * it was still waiting, and the service never moved. So a service that ships on its own is
 * also offered the newest version that has finished waiting. The two are separate update
 * rows; `shippingTarget` (src/updates/holds.ts) says which of them the ship pass works on.
 */

const DAY_MS = 24 * 60 * 60_000

/**
 * A release this close to the end of its wait counts as having finished it. A registry with
 * no publish dates is aged from the scan that first saw the tag, so at a nightly scan every
 * age is a whole number of days give or take the seconds the sweep takes, and a tag would
 * miss its turn by those seconds. Nothing ships early: the ship pass checks the exact age.
 */
const ALMOST_MS = 10 * 60_000

export function chooseTargets(o: {
  svc: ScannedService
  d: Extract<Detection, { status: 'update' }>
  cls: ServiceClass
  policy: Policy
  /** Rolled back or dismissed before: never offered again. */
  refused: (tag: string) => boolean
  now?: number
}): NewerTag[] {
  const { svc, d, cls, policy } = o
  const newest: NewerTag = { tag: d.tag, magnitude: d.magnitude as NewerTag['magnitude'] }
  const candidates = d.candidates ?? []
  if (candidates.length < 2 || !svc.ref) return [newest]

  const target = {
    image: svc.fork?.upstream ?? svc.base?.ref ?? svc.imageRaw ?? '',
    stack: svc.stack,
    service: svc.service,
    baseBuild: !!svc.base,
  }
  const waits: number[] = []
  if (shipsUnasked(cls, policy.rules, target)) waits.push(policy.ship.cooldown_days)
  if (fixCanShip(svc, cls, policy)) waits.push(policy.security.fix_cooldown_days)
  if (waits.length === 0) return [newest]

  const together = companions(svc, policy)
  // One of them always asks, so the pair moves when a person says so, and then to the newest.
  if (together.some((c) => !c.unasked)) return [newest]

  const now = o.now ?? Date.now()
  const refs = [svc.ref, ...together.map((c) => c.ref)]
  const aged = (tag: string, days: number): boolean =>
    refs.every((ref, i) => {
      const at = Date.parse(tagReleasedAt(ref, tag) ?? '')
      // A companion that never published this version does not hold it back.
      if (!Number.isFinite(at)) return i > 0
      return now - at >= days * DAY_MS - ALMOST_MS
    })

  const out = [newest]
  for (const days of waits) {
    // Only the newest that is old enough. Were it refused, an older one would be a version the
    // operator, or a rollback, has already moved past.
    const pick = candidates.find((c) => aged(c.tag, days))
    if (pick && !o.refused(pick.tag) && !out.some((t) => t.tag === pick.tag)) out.push(pick)
  }
  return out
}

/**
 * Whether a verified security fix could ship this service on its shorter wait. It has the
 * same trap as the cooldown: a fix is verified on the version on offer, and that version is
 * replaced before `security.fix_cooldown_days` are up. A fix that does not wait at all
 * (critical, exploited) cannot be caught by it.
 */
function fixCanShip(svc: ScannedService, cls: ServiceClass, policy: Policy): boolean {
  if (policy.security.mode !== 'on' || !policy.security.auto_merge) return false
  if (cls !== 'normal' && cls !== 'stateful' && cls !== 'ask') return false
  return !!getDb()
    .prepare(`SELECT 1 FROM exposures WHERE stack = ? AND service = ? LIMIT 1`)
    .get(svc.stack, svc.service)
}

/**
 * The services this one is updated in step with (src/groups.ts): same stack, same upstream or
 * `shipshape.group`, on the same version now. They have to be offered the same version, or
 * one of a pair would ship without the other. Frozen and unwatched ones stay where they are
 * whatever happens, so they do not count.
 */
function companions(
  svc: ScannedService,
  policy: Policy,
): { ref: NonNullable<ScannedService['ref']>; unasked: boolean }[] {
  const services = scanRepo(env.repoDir, policy.exclude_stacks)
  const near = services.filter(
    (s) => s.stack === svc.stack && s.service !== svc.service && s.watched && s.ref?.tag === svc.ref?.tag,
  )
  if (near.length === 0) return []
  const { sourceRepoFor, groupLabelFor } = makeLookups(services)
  const identity = (service: string) => groupLabelFor(svc.stack, service) ?? sourceRepoFor(svc.stack, service)
  const mine = identity(svc.service)
  if (!mine) return []
  return near
    .filter((s) => identity(s.service) === mine)
    .map((s) => ({
      s,
      cls: classFor({ classLabel: s.classLabel, legacy: s.legacyLabels.length > 0, dormant: s.dormant }),
    }))
    .filter(({ cls }) => cls !== 'frozen' && cls !== 'skip')
    .map(({ s, cls }) => ({
      ref: s.ref!,
      unasked: shipsUnasked(cls, policy.rules, {
        image: s.fork?.upstream ?? s.base?.ref ?? s.imageRaw ?? '',
        stack: s.stack,
        service: s.service,
        baseBuild: !!s.base,
      }),
    }))
}
