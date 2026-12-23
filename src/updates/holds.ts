import { loadPolicy } from '../config.ts'
import type { Policy } from '../policy-schema.ts'
import { getDb } from '../db/index.ts'
import {
  applyRules,
  blocking,
  holdsFor,
  normaliseClass,
  repositoryOf,
  shipStatus,
  type Hold,
  type HoldInput,
  type HoldVerdict,
  type RuleTarget,
  type ServiceClass,
  type ShipStatus,
} from '../policy.ts'
import { cooldownFor, memberVerdict, reviewExpected } from '../gitops/policy-inputs.ts'
import { securityFixFor } from '../security/act.ts'
import { canRestore } from '../restore/index.ts'
import type { Magnitude } from '../versions/patterns.ts'
import { compareKeys, versionKey } from '../versions/key.ts'

/**
 * Where one update stands, read from the database: its class, every hold, which of them a
 * rule waives, and whether it ships, waits or needs a decision.
 *
 * The one place that assembles `HoldInput`, so the ship pass, the inbox, the verbs and the
 * cards cannot disagree about whether something is waiting on you.
 */

export interface HoldRow {
  id: number
  stack: string
  service: string
  image: string
  from_tag: string
  to_tag: string
  magnitude: string
  tier: string
  state: string
  detail: string | null
  detected_at: string
  approved_at: string | null
  snoozed_until: string | null
  restore_error: string | null
  build_error?: string | null
  decision_since: string | null
}

export const HOLD_COLUMNS = `u.id, u.stack, u.service, u.image, u.from_tag, u.to_tag, u.magnitude, u.tier, u.state,
  u.detail, u.detected_at, u.approved_at, u.snoozed_until, u.restore_error, u.build_error, u.decision_since`

export interface UpdateHolds {
  row: HoldRow
  cls: ServiceClass
  /** Holds that still ask for a person. */
  holds: Hold[]
  /** Holds a standing rule waives. */
  waived: Hold[]
  status: ShipStatus
  /** How old the release is, and how old it must be to ship on its own. */
  cooldown: { ageMs: number; requiredMs: number }
}

interface VerdictRow {
  verdict_row: string | null
  verdict_error: string | null
  recommendation: string | null
  confidence: string | null
  breaking_changes: string | null
  migration_steps: string | null
  irreversible: number | null
  provisional: number | null
  evidence: string | null
}

function list(s: string | null): string[] {
  try {
    const p = JSON.parse(s ?? '[]')
    return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function notesOf(evidence: string | null): number | null {
  if (!evidence) return null
  try {
    const e = JSON.parse(evidence) as { releases?: number; changelogSections?: number; linkedSections?: number }
    return (e.releases ?? 0) + (e.changelogSections ?? 0) + (e.linkedSections ?? 0)
  } catch {
    return null
  }
}

function verdictFor(row: HoldRow): VerdictRow {
  return (
    (getDb()
      .prepare(
        `SELECT image AS verdict_row, error AS verdict_error, recommendation, confidence,
                breaking_changes, migration_steps, irreversible, provisional, evidence
           FROM verdicts WHERE image = ? AND from_tag = ? AND to_tag = ?`,
      )
      .get(row.image, row.from_tag, row.to_tag) as VerdictRow | undefined) ?? {
      verdict_row: null,
      verdict_error: null,
      recommendation: null,
      confidence: null,
      breaking_changes: null,
      migration_steps: null,
      irreversible: null,
      provisional: null,
      evidence: null,
    }
  )
}

/**
 * When the open drafted change for this update was drafted, or null when there is none.
 * Only a successful draft that changed files counts: a notes-only proposal leaves the change
 * at scope `tag-only`, and there is nothing to read.
 */
function draftedAt(updateId: number): string | null {
  const row = getDb()
    .prepare(
      `SELECT MAX(pr2.created_at) AS at FROM proposals pr2
         JOIN prs p ON p.id = pr2.pr_id
         JOIN pr_updates pu ON pu.pr_id = p.id
        WHERE pu.update_id = ? AND p.state = 'open' AND p.scope = 'proposed'
          AND pr2.error IS NULL AND pr2.retryable = 0`,
    )
    .get(updateId) as { at: string | null } | undefined
  return row?.at ?? null
}

/** Compute everything for one row. `now` is injectable for the tests. */
export function holdsForRow(row: HoldRow, policy: Policy = loadPolicy().policy, now = Date.now()): UpdateHolds {
  const db = getDb()
  const v = verdictFor(row)
  const img = db
    .prepare(`SELECT review_label, base_dockerfile FROM images WHERE stack = ? AND service = ?`)
    .get(row.stack, row.service) as { review_label: string | null; base_dockerfile: string | null } | undefined
  const fix = securityFixFor(row.id, policy)
  // The wait for a review starts when one was first due. That is detection, except for an
  // update that turned out to be a fix later: until then its reading may have been put off
  // because an older version was ahead of it (`readingCanWait`).
  const due = fix && fix.verifiedAt > row.detected_at ? fix.verifiedAt : row.detected_at
  const state = memberVerdict({ ...v, detected_at: due }, reviewExpected(policy), now)

  const verdict: HoldVerdict | null =
    state === 'present' && v.recommendation
      ? {
          recommendation: v.recommendation as HoldVerdict['recommendation'],
          confidence: (v.confidence ?? 'low') as HoldVerdict['confidence'],
          breaking: list(v.breaking_changes),
          steps: list(v.migration_steps),
          irreversible: v.irreversible === 1,
          notesInRange: notesOf(v.evidence),
        }
      : null

  // An approval older than the draft does not cover it: the draft is what needs reading.
  const drafted = draftedAt(row.id)
  const draftPending = drafted !== null && !(row.approved_at !== null && row.approved_at > drafted)

  const cls = normaliseClass(row.tier)
  const input: HoldInput = {
    cls,
    magnitude: row.magnitude as Magnitude,
    verdict,
    verdictState: state,
    required: img?.review_label?.trim().toLowerCase() === 'required',
    hasSnapshot: canRestore(row.stack, policy),
    restoreError: row.restore_error,
    buildError: row.build_error ?? null,
    securityFix: fix !== null,
    draft: draftPending,
  }
  const target: RuleTarget = {
    image: row.image,
    stack: row.stack,
    service: row.service,
    baseBuild: !!img?.base_dockerfile,
  }
  const cooldown = cooldownFor(row, fix, policy, now)
  const status = shipStatus({
    ...input,
    target,
    rules: policy.rules,
    approved: row.approved_at !== null && !draftPending,
    paused: policy.paused,
    snoozedUntil: row.snoozed_until,
    cooldown,
    now,
  })
  const all = applyRules(holdsFor(input), policy.rules, target)
  return { row, cls, holds: blocking(all), waived: all.filter((h) => h.waivedBy), status, cooldown }
}

/** Newer version first; where two tags cannot be ordered, the later detection. */
function newestFirst(a: HoldRow, b: HoldRow): number {
  const ka = versionKey(a.to_tag)
  const kb = versionKey(b.to_tag)
  const byVersion = ka && kb ? compareKeys(kb, ka) : null
  return byVersion || b.detected_at.localeCompare(a.detected_at) || b.id - a.id
}

/**
 * Which of one service's live updates the ship pass works on, and any question is about.
 *
 * There is more than one when the newest release is still cooling down and an older one has
 * finished (src/scan/targets.ts). In order: the one you said ship to; a verified security fix
 * that has waited long enough, even if its review is still coming, so that an ordinary
 * update does not go ahead of it; the newest that is ready; the newest that has at least
 * finished its cooldown; the newest.
 */
export function shippingTarget(
  rows: readonly HoldRow[],
  policy: Policy = loadPolicy().policy,
  now = Date.now(),
): HoldRow {
  if (rows.length === 1) return rows[0]!
  const all = [...rows].sort(newestFirst).map((row) => ({ row, h: holdsForRow(row, policy, now) }))
  const ready = all.filter((x) => x.h.status.status === 'ready')
  const cooled = all.filter((x) => x.h.cooldown.ageMs >= x.h.cooldown.requiredMs)
  const pick =
    ready.find((x) => x.row.approved_at !== null) ??
    cooled.find((x) => x.h.status.status !== 'decision' && securityFixFor(x.row.id, policy) !== null) ??
    ready[0] ??
    cooled[0] ??
    all[0]!
  return pick.row
}

/** The live update this one waits behind, or null when it is the one being worked on. */
export function shipsBehind(id: number, policy: Policy = loadPolicy().policy, now = Date.now()): HoldRow | null {
  const rows = getDb()
    .prepare(
      `SELECT ${HOLD_COLUMNS} FROM updates u JOIN updates me ON me.stack = u.stack AND me.service = u.service
        WHERE me.id = ? AND me.state = 'detected' AND u.state = 'detected' AND COALESCE(u.detail, '') != 'rolling'`,
    )
    .all(id) as HoldRow[]
  if (rows.length < 2 || !rows.some((r) => r.id === id)) return null
  const target = shippingTarget(rows, policy, now)
  return target.id === id ? null : target
}

/** A reading is due this long before a release could ship: longer than a review is waited for. */
const READING_LEAD_MS = 24 * 60 * 60_000

/**
 * Whether paying for this update's review now would be early: another version of the service
 * is ahead of it, and it is still more than a day from shipping. A project that releases
 * daily would otherwise have two versions read a day, and the newest one's reading is thrown
 * away as soon as the version ahead ships and moves the range it was about.
 */
export function readingCanWait(id: number, policy: Policy = loadPolicy().policy, now = Date.now()): boolean {
  if (!shipsBehind(id, policy, now)) return false
  const h = holdsForUpdate(id, policy)
  return !!h && h.cooldown.requiredMs - h.cooldown.ageMs > READING_LEAD_MS
}

export function holdsForUpdate(id: number, policy?: Policy): UpdateHolds | null {
  const row = getDb().prepare(`SELECT ${HOLD_COLUMNS} FROM updates u WHERE u.id = ?`).get(id) as HoldRow | undefined
  return row ? holdsForRow(row, policy) : null
}

/** Live updates by service, in the order given. */
export function byService<T extends { stack: string; service: string }>(rows: readonly T[]): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const r of rows) {
    const k = `${r.stack}/${r.service}`
    out.set(k, [...(out.get(k) ?? []), r])
  }
  return out
}

/**
 * One question for you: the updates one card asks about and one tap answers.
 *
 * A decision is a stack: everything in it that needs you, shipped together as one merge
 * commit when you say ship (src/gitops/ship.ts, `eligibleGroups`). The one exception is a
 * bump fanned out across stacks -- the same image moving to the same tag in stacks that
 * have nothing else waiting (six auth-proxy sidecars) -- which is one card, not
 * six.
 */
export interface Decision {
  /** The card key's suffix: `stack:<stack>`, or the image repository for a fan-out. */
  key: string
  /** The stack, or null for a fan-out. */
  stack: string | null
  /** The image repository for a fan-out, else null. */
  repository: string | null
  members: HoldRow[]
  /** Blocking holds per member id. */
  holdsOf: Map<number, Hold[]>
  /** Blocking holds, de-duplicated across members, in first-seen order. */
  holds: Hold[]
  since: string
}

export function currentDecisions(policy: Policy = loadPolicy().policy, now = Date.now()): Decision[] {
  const rows = getDb()
    .prepare(
      `SELECT ${HOLD_COLUMNS} FROM updates u
        WHERE u.state = 'detected' AND COALESCE(u.detail, '') != 'rolling'
        ORDER BY u.detected_at DESC, u.id DESC`,
    )
    .all() as HoldRow[]

  // One update per service: the one that would ship. Another version of it is not a question.
  const byStack = new Map<string, { row: HoldRow; holds: Hold[]; repo: string }[]>()
  for (const live of byService(rows).values()) {
    const r = shippingTarget(live, policy, now)
    let repo: string
    try {
      repo = repositoryOf(r.image)
    } catch {
      continue
    }
    const h = holdsForRow(r, policy, now)
    if (h.status.status !== 'decision') continue
    const list = byStack.get(r.stack) ?? []
    list.push({ row: r, holds: h.holds, repo })
    byStack.set(r.stack, list)
  }

  // A stack whose only question is one image at one tag can share a card with every other
  // stack asking exactly that.
  const fanSig = (list: { row: HoldRow; repo: string }[]): string | null => {
    const sigs = new Set(list.map((e) => `${e.repo}|${e.row.to_tag}`))
    return sigs.size === 1 ? [...sigs][0]! : null
  }
  const fan = new Map<string, string[]>()
  for (const [stack, list] of byStack) {
    const sig = fanSig(list)
    if (sig) fan.set(sig, [...(fan.get(sig) ?? []), stack])
  }

  const build = (
    key: string,
    stack: string | null,
    repository: string | null,
    entries: { row: HoldRow; holds: Hold[] }[],
  ): Decision => {
    const sorted = [...entries].sort((a, b) => a.row.id - b.row.id)
    const holds = new Map<string, Hold>()
    for (const e of sorted) for (const h of e.holds) if (!holds.has(h.kind)) holds.set(h.kind, h)
    const members = sorted.map((e) => e.row)
    return {
      key,
      stack,
      repository,
      members,
      holdsOf: new Map(sorted.map((e) => [e.row.id, e.holds])),
      holds: [...holds.values()],
      since: members.map((m) => m.decision_since ?? m.detected_at).sort()[0]!,
    }
  }

  const out: Decision[] = []
  const fanned = new Set<string>()
  for (const [sig, stacks] of fan) {
    if (stacks.length < 2) continue
    const repo = sig.split('|')[0]!
    out.push(
      build(
        repo,
        null,
        repo,
        stacks.flatMap((s) => byStack.get(s)!),
      ),
    )
    for (const s of stacks) fanned.add(s)
  }
  for (const [stack, list] of byStack) {
    if (fanned.has(stack)) continue
    out.push(build(`stack:${stack}`, stack, null, list))
  }
  return out.sort((a, b) => a.members[0]!.id - b.members[0]!.id)
}

/**
 * Every update that one decision covers, ordered by id, so the first is the one a card and
 * its taps name. An update that is not part of a current decision (snoozed, frozen, acted
 * on from the dashboard) covers the live rows with the same image repository and target.
 */
export function decisionMembers(id: number): HoldRow[] {
  const d = currentDecisions().find((x) => x.members.some((m) => m.id === id))
  if (d) return d.members
  const db = getDb()
  const base = db.prepare(`SELECT ${HOLD_COLUMNS} FROM updates u WHERE u.id = ?`).get(id) as HoldRow | undefined
  if (!base) return []
  const repo = repositoryOf(base.image)
  const rows = db
    .prepare(
      `SELECT ${HOLD_COLUMNS} FROM updates u
        WHERE u.state IN ('detected', 'frozen') AND u.to_tag = ?
        ORDER BY u.id`,
    )
    .all(base.to_tag) as HoldRow[]
  const same = rows.filter((r) => {
    try {
      return repositoryOf(r.image) === repo
    } catch {
      return false
    }
  })
  return same.some((r) => r.id === base.id) ? same : [base, ...same].sort((a, b) => a.id - b.id)
}
