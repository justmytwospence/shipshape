import type {
  ActivityRow,
  AttentionItem,
  Inbox,
  Milestone,
  ExposureView,
  OperatorVerb,
  ScanInfo,
  ServiceDetail,
  ServiceRow,
  UpdateDetail,
  UpdateView,
} from "./types.ts";
import { OPERATOR_VERBS, isOperatorVerb } from "./types.ts";
import { safeUrl } from "./urls.ts";

export type Tone = "ok" | "warn" | "bad" | "info" | "muted";

export const updateTitle = (u: { stack: string; service: string }) => `${u.stack}/${u.service}`;

/** Digest refs are unreadable at full length: keep the tag and 12 hex, as the web UI does. */
export function shortRef(ref: string): string {
  const at = ref.indexOf("@sha256:");
  return at === -1 ? ref : `${ref.slice(0, at)}@${ref.slice(at + 8, at + 20)}`;
}

export const versionText = (u: { fromTag: string; toTag: string }) => `${shortRef(u.fromTag)} → ${shortRef(u.toTag)}`;

const DEPLOY_LABEL: Record<string, { label: string; tone: Tone }> = {
  pending: { label: "Deploy queued", tone: "info" },
  ready: { label: "Ready to deploy", tone: "warn" },
  running: { label: "Deploying", tone: "info" },
  deployed: { label: "Soaking", tone: "info" },
  verified: { label: "Verified", tone: "ok" },
  "left-stopped": { label: "Left stopped", tone: "muted" },
  degraded: { label: "Degraded", tone: "warn" },
  failed: { label: "Deploy failed", tone: "bad" },
  error: { label: "Deploy error", tone: "bad" },
  "rolled-back": { label: "Rolled back", tone: "bad" },
  superseded: { label: "Superseded", tone: "muted" },
};

/** A short status for the row: where this update stands, in the web UI's words. */
export function statusOf(u: UpdateView): { label: string; tone: Tone } {
  const deployed = ["merged", "deploying", "deployed", "verified", "failed", "left-stopped"].includes(u.state);
  if (deployed && u.deploy) {
    const known = DEPLOY_LABEL[u.deploy.status];
    if (known) return known;
  }
  switch (u.state) {
    case "skipped":
      return { label: "Skipped", tone: "muted" };
    case "superseded":
      return { label: "Superseded", tone: "muted" };
    case "frozen":
      return { label: "Frozen", tone: "muted" };
    case "verified":
      return { label: "Verified", tone: "ok" };
    case "left-stopped":
      return { label: "Left stopped", tone: "muted" };
    case "failed":
      return { label: "Failed", tone: "bad" };
    case "deploying":
      return { label: "Deploying", tone: "info" };
    case "deployed":
      return { label: "Soaking", tone: "info" };
    case "merged":
      return { label: "Shipped", tone: "info" };
    default:
      break;
  }
  if (u.snoozedUntil) return { label: "Snoozed", tone: "muted" };
  if (u.rolling) return { label: "Rolling tag moved", tone: "warn" };
  if (u.shipStatus === "decision") return { label: "Needs decision", tone: "warn" };
  if (u.shipStatus === "waiting") return { label: u.shipWhy ? `Waiting: ${u.shipWhy}` : "Waiting", tone: "info" };
  if (u.shipStatus === "ready") return { label: "Ships on its own", tone: "ok" };
  return { label: u.state, tone: "muted" };
}

export const ATTENTION_LABEL: Record<string, string> = {
  broken: "Broken",
  decision: "Decision",
  "ready-to-deploy": "Ready to deploy",
  "rolling-moved": "Rolling tag moved",
};

export interface InboxSections {
  needsYou: AttentionItem[];
  broken: AttentionItem[];
  readyToDeploy: AttentionItem[];
  parked: UpdateView[];
  recent: Inbox["recent"];
}

/** Split the inbox as the dashboard reads: decisions, failures, merged-and-waiting, parked, history. */
export function inboxSections(inbox: Inbox): InboxSections {
  const items = [...inbox.needs_you, ...inbox.broken];
  return {
    needsYou: items.filter(
      (i) => i.kind === "decision" || i.kind === "rolling-moved" || !["broken", "ready-to-deploy"].includes(i.kind),
    ),
    broken: items.filter((i) => i.kind === "broken"),
    readyToDeploy: items.filter((i) => i.kind === "ready-to-deploy"),
    parked: inbox.parked,
    recent: inbox.recent,
  };
}

/** What the menu bar counts: decisions and failures. Merged-and-waiting deploys are not decisions. */
export function attentionCount(inbox: Inbox): number {
  return inbox.needs_you.length + inbox.broken.length;
}

export function menuBarTitle(count: number): string | undefined {
  return count > 0 ? String(count) : undefined;
}

const RECENT_LABEL: Record<string, { label: string; tone: Tone }> = {
  opened: { label: "Drafted", tone: "warn" },
  merged: { label: "Shipped", tone: "info" },
  deployed: { label: "Soaking", tone: "info" },
  verified: { label: "Verified", tone: "ok" },
  "left-stopped": { label: "Left stopped", tone: "muted" },
  degraded: { label: "Degraded", tone: "warn" },
  failed: { label: "Deploy failed", tone: "bad" },
  "rolled-back": { label: "Rolled back", tone: "bad" },
  skipped: { label: "Skipped", tone: "muted" },
  superseded: { label: "Superseded", tone: "muted" },
};

export const recentLabel = (kind: string) => RECENT_LABEL[kind] ?? { label: kind, tone: "muted" as Tone };

/** Deploy statuses that are still moving; the Watch Progress poll runs while one holds. */
const IN_FLIGHT_DEPLOY = new Set(["pending", "running", "deployed"]);

export function isDeployInFlight(u: UpdateView): boolean {
  if (u.deploy && IN_FLIGHT_DEPLOY.has(u.deploy.status)) return true;
  // `transient` is the server saying something it started is still moving (a deploy that has no row yet).
  return u.state === "deploying" || u.transient === true;
}

/** One line describing deploy progress, for toasts. */
export function deployProgressText(u: UpdateView): string {
  const s = statusOf(u);
  const detail = u.deploy?.detail ? ` — ${u.deploy.detail}` : "";
  return `${updateTitle(u)}: ${s.label}${detail}`;
}

/* ------------------------------ verbs ------------------------------ */

const DEFAULT_LABEL: Record<OperatorVerb, string> = {
  ship: "Ship",
  snooze: "Snooze 1 Week",
  "always-ship": "Always Ship",
  skip: "Skip",
  deploy: "Deploy",
  redeploy: "Redeploy",
  retry: "Retry",
  rollback: "Roll Back",
  "rerun-review": "Re-Run Review",
  propose: "Propose Config Changes",
  ack: "Acknowledge",
};

const EXPLANATION: Record<OperatorVerb, string> = {
  ship: "Ships this update now, whatever is holding it back: it is recorded as a merge commit and then deployed.",
  "always-ship":
    "Ships this update now AND commits a permanent standing rule so this kind of update ships on its own from now on. The rule stays until you edit it out of the policy file.",
  deploy: "Brings the merged change up now.",
  redeploy: "Pulls the moved rolling tag and brings the service up again.",
  retry: "Goes round again after the failure: the deploy runs once more.",
  rollback: "Reverts the change and puts the previous version back, then publishes the revert.",
  skip: "Dismisses this version for good: no scan offers it again.",
  snooze: "Puts the decision off for a week.",
  "rerun-review": "Reads the changelog again.",
  propose: "Drafts the config changes this update needs onto a local branch that ships with it.",
  ack: "Marks it as seen so it stops showing as needing attention.",
};

const DESTRUCTIVE: ReadonlySet<OperatorVerb> = new Set<OperatorVerb>([
  "ship",
  "always-ship",
  "deploy",
  "redeploy",
  "retry",
  "rollback",
]);

export interface VerbPresentation {
  verb: OperatorVerb;
  label: string;
  alertTitle: string;
  alertMessage: string;
  destructive: boolean;
}

export function verbPresentation(verb: OperatorVerb, u: UpdateView): VerbPresentation {
  const presented = u.presented?.[verb];
  const label = presented?.label?.trim() || DEFAULT_LABEL[verb];
  const steps = presented?.steps?.length ? `\n\nThis will:\n${presented.steps.map((s) => `• ${s}`).join("\n")}` : "";
  return {
    verb,
    label,
    alertTitle: `${label}: ${updateTitle(u)}?`,
    alertMessage: `${versionText(u)}\n\n${EXPLANATION[verb]}${steps}`,
    destructive: DESTRUCTIVE.has(verb),
  };
}

/** The verbs to offer: the server's allowed list (else the view's own actions), primary first, known verbs only. */
export function offeredVerbs(u: UpdateView | UpdateDetail): OperatorVerb[] {
  const allowed = "allowed_verbs" in u && u.allowed_verbs.length > 0 ? u.allowed_verbs : u.actions;
  const list = allowed.filter(isOperatorVerb);
  const order = [...OPERATOR_VERBS];
  const sorted = list.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  if (u.primary && isOperatorVerb(u.primary) && sorted.includes(u.primary)) {
    return [u.primary, ...sorted.filter((v) => v !== u.primary)];
  }
  return sorted;
}

/* ------------------------------ links ------------------------------ */

export interface LinkEntry {
  title: string;
  url: string;
}

/** Release notes, sources and change links for an update. Only http(s) URLs are returned. */
export function updateLinks(u: UpdateView): LinkEntry[] {
  const out: LinkEntry[] = [];
  const seen = new Set<string>();
  const add = (title: string, value: string | null | undefined) => {
    const url = safeUrl(value);
    if (url && !seen.has(url)) {
      seen.add(url);
      out.push({ title, url });
    }
  };
  for (const s of u.verdict?.sources ?? []) add(`Source: ${hostPath(s)}`, s);
  add("Change / Merge Commit", u.change?.url);
  for (const l of [...(u.screen?.actionable ?? []), ...(u.screen?.notable ?? [])]) add(`Note ${l.version}`, l.url);
  return out;
}

function hostPath(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname === "/" ? "" : u.pathname}`.slice(0, 60);
  } catch {
    return url.slice(0, 60);
  }
}

/* ---------------------------- markdown ----------------------------- */

const when = (iso: string | null | undefined): string => {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
};

const bullets = (items: string[]): string => items.map((i) => `- ${i}`).join("\n");

function section(title: string, body: string | undefined): string {
  return body ? `## ${title}\n\n${body}\n\n` : "";
}

/** Fenced code that cannot be closed early by the content. */
function fence(body: string, lang = ""): string {
  const longest = Math.max(2, ...[...body.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = "`".repeat(longest + 1);
  return `${ticks}${lang}\n${body}\n${ticks}`;
}

export function timelineMarkdown(items: Milestone[]): string {
  return items
    .map((m) => {
      const mark = m.level === "error" ? "✗" : m.level === "warn" ? "!" : m.future ? "○" : "•";
      const at = m.at ? `${when(m.at)} ` : "";
      const detail = m.detail ? ` — ${m.detail}` : "";
      return `${mark} ${at}**${m.label}**${detail}${m.future ? " _(upcoming)_" : ""}`;
    })
    .join("  \n");
}

export function diffMarkdown(diff: UpdateDetail["diff"] | undefined, maxLines = 80): string | undefined {
  if (!diff || "error" in diff) return undefined;
  if (!diff.hunks.length) return undefined;
  const lines: string[] = [];
  for (const h of diff.hunks) {
    lines.push(`--- ${h.file}`, h.header);
    for (const l of h.lines) lines.push(`${l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}${l.text}`);
  }
  const shown = lines.slice(0, maxLines);
  if (lines.length > maxLines) shown.push(`… ${lines.length - maxLines} more lines`);
  return fence(shown.join("\n"), "diff");
}

/**
 * The detail pane for an update. `detail` (get_update) adds the timeline and diff; without it the
 * pane is built from the list row so it renders instantly and the rest arrives lazily.
 */
export function updateMarkdown(u: UpdateView, detail?: UpdateDetail | null): string {
  const v = u.verdict;
  const status = statusOf(u);
  let md = `# ${updateTitle(u)}\n\n\`${versionText(u)}\` · ${u.magnitude} · ${status.label}\n\n`;
  if (u.securityFix) md += `> **Security fix** — this update was verified to remove a known exposure.\n\n`;
  if (v?.summary) md += section("Release Notes Summary", v.summary);
  else if (v?.error) md += section("Review", `The review failed: ${v.error}`);
  else if (u.reviewOff) md += section("Review", `No review: ${u.reviewOff}`);
  if (v) {
    const bits = [
      v.recommendation && `**Recommendation:** ${v.recommendation}`,
      v.confidence && `**Confidence:** ${v.confidence}`,
      v.severity && `**Severity:** ${v.severity}`,
      v.irreversible && "**Irreversible:** applying it changes stored data a rollback cannot undo",
      v.provisional && "_provisional: only the screen has judged it_",
    ].filter(Boolean) as string[];
    if (bits.length) md += `${bits.join("  \n")}\n\n`;
    md += section("Breaking Changes", v.breakingChanges.length ? bullets(v.breakingChanges) : undefined);
    md += section("Migration Steps", v.migrationSteps.length ? bullets(v.migrationSteps) : undefined);
    md += section("New Features", v.newFeatures.length ? bullets(v.newFeatures) : undefined);
  }
  if (u.holds.length) {
    md += section(
      "Why It Needs You",
      bullets(u.holds.map((h) => `${h.text}${h.waivable ? " _(a standing rule can waive this)_" : ""}`)),
    );
  }
  if (u.waived.length)
    md += section(
      "Waived Holds",
      bullets(u.waived.map((h) => `${h.text}${h.waivedBy ? ` (rule ${h.waivedBy})` : ""}`)),
    );
  if (u.shipStatus === "waiting" && u.shipWhy) md += section("Waiting", u.shipWhy);
  if (u.snoozedUntil) md += section("Snoozed", `Until ${when(u.snoozedUntil)}`);
  const s = u.screen;
  if (s) {
    const lines: string[] = [];
    if (s.decision) lines.push(`**Screen:** ${s.decision}${s.mode === "shadow" ? " _(shadow mode)_" : ""}`);
    if (s.reason) lines.push(s.reason);
    if (s.error) lines.push(`Screen error: ${s.error}`);
    if (s.flags.length) lines.push(bullets(s.flags.map((f) => `${f.label} (${Math.round(f.p * 100)}%)`)));
    if (s.actionable.length)
      lines.push(`**Asks for work**\n\n${bullets(s.actionable.map((a) => `${a.version}: ${a.text}`))}`);
    if (s.notable.length)
      lines.push(`**Worth noticing**\n\n${bullets(s.notable.map((a) => `${a.version}: ${a.text}`))}`);
    md += section("Screen", lines.join("\n\n"));
  }
  if (u.deploy) {
    const d = u.deploy;
    const lines = [
      `**Status:** ${DEPLOY_LABEL[d.status]?.label ?? d.status}`,
      d.startedAt && `**Started:** ${when(d.startedAt)}`,
      d.finishedAt && `**Finished:** ${when(d.finishedAt)}`,
      d.recheckAt && `**Recheck:** ${when(d.recheckAt)}`,
      d.detail && d.detail,
    ].filter(Boolean) as string[];
    md += section("Deploy", lines.join("  \n"));
  }
  if (u.forkConflict) md += section("Fork Conflict", u.forkConflict);
  if (u.restorePoints.length)
    md += section("Restore Points", bullets(u.restorePoints.map((p) => `${p.service}: \`${p.path}\``)));
  if (detail?.timeline?.length) md += section("Timeline", timelineMarkdown(detail.timeline));
  const diff = diffMarkdown(detail?.diff);
  if (diff) md += section("Compose Diff", diff);
  md += `\n_${u.image} · ${u.cls} · detected ${when(u.detectedAt)}_`;
  return md;
}

export function serviceMarkdown(row: ServiceRow, detail?: ServiceDetail | null): string {
  let md = `# ${updateTitle(row)}\n\n`;
  md += `${[row.image && `\`${row.image}${row.tag ? `:${row.tag}` : ""}\``, row.watched ? "watched" : "not watched"].filter(Boolean).join(" · ")}\n\n`;
  if (row.unwatchable) md += section("Unwatchable", row.unwatchable);
  if (row.lastStatus) md += section("Last Check", `${row.lastStatus}${row.lastDetail ? `: ${row.lastDetail}` : ""}`);
  if (row.constrainedFrom)
    md += section("Tag Filter", `A tag filter is suppressing releases newer than \`${row.constrainedFrom}\`.`);
  const fork = detail?.fork;
  if (fork)
    md += section(
      "Fork",
      `Upstream: \`${fork.upstream}\`${fork.conflict ? `\n\nLast replay conflicted: ${fork.conflict}` : ""}`,
    );
  if (detail?.config.length) {
    md += section(
      "Policy Configuration",
      detail.config.map((c) => `- **${c.key}:** ${c.value} _(${c.source})_${c.note ? ` — ${c.note}` : ""}`).join("\n"),
    );
  }
  if (detail?.watchPattern) md += section("Tag Pattern", `\`${detail.watchPattern}\``);
  if (detail?.history.length) {
    md += section(
      "Recent History",
      detail.history
        .slice(0, 12)
        .map((h) => `- ${versionText(h)} · ${h.magnitude} · ${statusOf(h).label} _(${when(h.updatedAt)})_`)
        .join("\n"),
    );
  }
  if (detail?.composeFile ?? row.composeFile) md += `\n_${detail?.composeFile ?? row.composeFile}_`;
  return md;
}

export function serviceStatus(row: ServiceRow): { label: string; tone: Tone } {
  if (row.unwatchable) return { label: "Unwatchable", tone: "muted" };
  if (!row.watched) return { label: "Unwatched", tone: "muted" };
  if (row.lastStatus && /error|fail/i.test(row.lastStatus)) return { label: row.lastStatus, tone: "bad" };
  if (row.constrainedFrom) return { label: "Tag filter", tone: "warn" };
  return { label: row.lastStatus ?? "Watched", tone: "ok" };
}

export function activityMarkdown(a: ActivityRow): string {
  let md = `## ${a.message}\n\n`;
  md += `**${a.level}** · ${a.kind}${a.stack ? ` · ${a.stack}${a.service ? `/${a.service}` : ""}` : ""}\n\n`;
  md += `${when(a.at)}${a.count > 1 ? ` · repeated ${a.count}× until ${when(a.lastAt)}` : ""}\n\n`;
  if (a.detail) md += fence(a.detail);
  return md;
}

export const activityTone = (level: string): Tone => (level === "error" ? "bad" : level === "warn" ? "warn" : "muted");

const SEVERITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, moderate: 2, low: 3 };
export const severityTone = (severity: string | null | undefined): Tone => {
  switch ((severity ?? "").toLowerCase()) {
    case "critical":
    case "high":
      return "bad";
    case "medium":
    case "moderate":
      return "warn";
    case "low":
      return "info";
    default:
      return "muted";
  }
};
export const severityRank = (severity: string | null | undefined) => SEVERITY_RANK[(severity ?? "").toLowerCase()] ?? 9;

export function exposureMarkdown(e: ExposureView): string {
  let md = `# ${e.title}\n\n`;
  md += `${[e.severity && `**${e.severity}**`, e.exploited && "**actively exploited**", `\`${e.slug}\``].filter(Boolean).join(" · ")}\n\n`;
  for (const s of e.services) {
    md += `## ${updateTitle(s)}\n\n`;
    md += bullets(
      s.packages.map(
        (p) => `\`${p.name}\` (${p.type}) ${p.installed}${p.fixed ? ` → fixed in ${p.fixed}` : " — no fix listed"}`,
      ),
    );
    md += `\n\n`;
    md += s.fix
      ? `Fix: update **#${s.fix.updateId}** to \`${s.fix.toTag}\` (${s.fix.state})\n\n`
      : `No verified fix update yet.\n\n`;
    md += `_exposed since ${when(s.since)}_\n\n`;
  }
  return md;
}

export function scanSubtitle(scan: ScanInfo | null | undefined): string | undefined {
  if (!scan) return undefined;
  if (scan.running) return "Scan running…";
  if (!scan.lastAt) return "No scan yet";
  const d = new Date(scan.lastAt);
  if (Number.isNaN(d.getTime())) return undefined;
  const mins = Math.max(0, Math.round((Date.now() - d.getTime()) / 60_000));
  const ago =
    mins < 60 ? `${mins}m ago` : mins < 48 * 60 ? `${Math.round(mins / 60)}h ago` : `${Math.round(mins / 1440)}d ago`;
  const took = scan.durationS ? ` in ${Math.round(scan.durationS)}s` : "";
  return `Last scan ${ago}${took}`;
}
