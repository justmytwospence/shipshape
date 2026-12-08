/**
 * Shapes of the Shipshape MCP tool results, as src/updates/view.ts and friends define them.
 * Everything optional on the server side is optional here, and the parsers in shipshape.ts
 * tolerate missing fields so an older or newer server degrades instead of crashing a view.
 */

export const OPERATOR_VERBS = [
  "ship",
  "snooze",
  "always-ship",
  "skip",
  "deploy",
  "redeploy",
  "retry",
  "rollback",
  "rerun-review",
  "propose",
  "ack",
] as const;

export type OperatorVerb = (typeof OPERATOR_VERBS)[number];

export function isOperatorVerb(value: string): value is OperatorVerb {
  return (OPERATOR_VERBS as readonly string[]).includes(value);
}

export type Magnitude = "major" | "minor" | "patch" | "digest" | string;

export interface Hold {
  kind: string;
  waivable: boolean;
  text: string;
  waivedBy?: string;
}

export interface Verdict {
  recommendation: "approve" | "caution" | "block" | null;
  confidence: "low" | "medium" | "high" | null;
  severity: string | null;
  summary: string | null;
  breakingChanges: string[];
  migrationSteps: string[];
  newFeatures: string[];
  sources: string[];
  model: string | null;
  createdAt: string | null;
  error: string | null;
  attempts: number;
  nextAttemptAt: string | null;
  notesInRange: number | null;
  irreversible: boolean;
  source: "reader" | "screen";
  provisional: boolean;
}

export interface DeployInfo {
  id: number;
  status: string;
  trigger: string;
  startedAt: string | null;
  finishedAt: string | null;
  recheckAt: string | null;
  detail: string | null;
}

export interface ChangeInfo {
  id: number;
  state: string;
  scope: "tag-only" | "proposed";
  branch: string;
  mergeCommitSha: string | null;
  url: string | null;
}

export interface ScreenLine {
  text: string;
  version: string;
  url: string | null;
}

export interface ScreenView {
  mode: "shadow" | "on";
  decision: "routine" | "finding" | "escalate" | "no-notes" | null;
  reason: string | null;
  error: string | null;
  model: string | null;
  createdAt: string;
  flags: { label: string; p: number }[];
  actionable: ScreenLine[];
  notable: ScreenLine[];
}

export interface Presentation {
  label: string;
  steps?: string[];
}

export interface SecurityFix {
  [key: string]: unknown;
}

export interface UpdateView {
  id: number;
  stack: string;
  service: string;
  image: string;
  fromTag: string;
  toTag: string;
  magnitude: Magnitude;
  cls: string;
  state: string;
  detail: string | null;
  rolling: boolean;
  fork: boolean;
  forkConflict: string | null;
  detectedAt: string;
  updatedAt: string;
  ackedAt: string | null;
  change: ChangeInfo | null;
  holds: Hold[];
  waived: Hold[];
  shipStatus: "ready" | "waiting" | "decision" | null;
  shipWhy: string | null;
  reviewOff: string | null;
  snoozedUntil: string | null;
  approvedAt: string | null;
  restorePoints: { service: string; path: string; createdAt: string }[];
  verdict: Verdict | null;
  deploy: DeployInfo | null;
  actions: string[];
  primary: string | null;
  transient: boolean;
  presented: Record<string, Presentation | undefined>;
  screen: ScreenView | null;
  securityFix?: SecurityFix | null;
}

export interface Milestone {
  at: string | null;
  kind: string;
  label: string;
  detail?: string | null;
  future?: boolean;
  level?: "info" | "warn" | "error";
}

export interface DiffLine {
  kind: "ctx" | "del" | "add";
  no: number | null;
  text: string;
}

export interface DiffHunk {
  file: string;
  header: string;
  lines: DiffLine[];
}

export type UpdateDiff = { hunks: DiffHunk[]; fork?: Record<string, unknown> } | { error: string };

/** get_update: the view plus what can be done to it right now. */
export interface UpdateDetail extends UpdateView {
  allowed_verbs: string[];
  timeline: Milestone[];
  diff: UpdateDiff | null;
}

export type AttentionKind = "broken" | "decision" | "ready-to-deploy" | "rolling-moved" | string;

export interface AttentionItem {
  kind: AttentionKind;
  update: UpdateView;
}

export interface RecentItem {
  at: string;
  kind: string;
  stack: string;
  service: string;
  fromTag: string;
  toTag: string;
  updateId: number;
  detail: string | null;
}

export interface Inbox {
  needs_you: AttentionItem[];
  broken: AttentionItem[];
  parked: UpdateView[];
  recent: RecentItem[];
}

export interface ServiceRow {
  stack: string;
  service: string;
  image: string | null;
  tag: string | null;
  watched: boolean;
  unwatchable: string | null;
  lastStatus: string | null;
  lastDetail: string | null;
  constrainedFrom: string | null;
  lastSeenAt?: string | null;
  composeFile?: string | null;
  legacyLabels?: string | null;
  policy?: string | null;
  upstream?: "linked" | "likely" | "none";
  fork?: boolean;
}

export interface ConfigLine {
  key: string;
  value: string;
  source: string;
  note?: string;
}

export interface ServiceDetail {
  svc: ServiceRow;
  fork?: { upstream: string; refs: unknown[]; conflict?: string | null } | null;
  composeFile: string | null;
  config: ConfigLine[];
  history: UpdateView[];
  canEdit: boolean;
  canWatch?: boolean;
  watchPattern?: string | null;
  link?: { source: string | null; changelog: string | null; inferred: string | null };
}

export interface ActivityRow {
  id: number;
  at: string;
  lastAt: string | null;
  count: number;
  level: "info" | "warn" | "error";
  kind: string;
  stack: string | null;
  service: string | null;
  message: string;
  detail: string | null;
}

export interface ScanInfo {
  lastAt: string | null;
  durationS: number | null;
  counts: Record<string, number> | null;
  running: boolean;
  composeFiles: number | null;
}

export interface ExposureService {
  stack: string;
  service: string;
  packages: { type: string; name: string; installed: string; fixed: string | null }[];
  since: string;
  fix: { updateId: number; toTag: string; state: string } | null;
}

export interface ExposureView {
  slug: string;
  title: string;
  severity: string | null;
  url: string | null;
  exploited: boolean;
  services: ExposureService[];
}

export interface SecurityStatus {
  incidents: number;
  withTargets: number;
  inventories: number;
  running: number;
  uninventoried: number;
  exposures: number;
  fixes: number;
  nextAt: string | null;
}

export interface Exposures {
  status: SecurityStatus | null;
  exposures: ExposureView[];
}

export interface IncidentView {
  slug: string;
  title: string;
  category: string;
  severity: string | null;
  status: string | null;
  url: string | null;
  relevant: boolean | null;
  targets: unknown[] | null;
  extractError: string | null;
}

export interface VerbResult {
  ok: boolean;
  message: string;
  transient?: boolean;
}

export type UpdateStage = "open" | "rolling" | "done" | "closed" | "all" | "releases";
export type MagnitudeFilter = "major" | "minor" | "patch" | "digest" | "all";
export type ServiceFilter = "all" | "watched" | "unwatched" | "unwatchable" | "unlinked" | "attention";
export const EVENT_KINDS = ["scan", "policy", "ship", "analysis", "deploy", "sync", "system"] as const;
