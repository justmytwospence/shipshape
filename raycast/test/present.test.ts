import assert from "node:assert/strict";
import { test } from "node:test";
import {
  activityMarkdown,
  attentionCount,
  deployProgressText,
  diffMarkdown,
  exposureMarkdown,
  inboxSections,
  isDeployInFlight,
  menuBarTitle,
  offeredVerbs,
  scanSubtitle,
  serviceMarkdown,
  serviceStatus,
  severityTone,
  shortRef,
  statusOf,
  updateLinks,
  updateMarkdown,
  verbPresentation,
  versionText,
} from "../src/lib/present.ts";
import { activityUrl, safeUrl, servicePageUrl, updatePageUrl, updatesUrl } from "../src/lib/urls.ts";
import { normalizeInbox, normalizeUpdate } from "../src/lib/shipshape.ts";
import { inboxFixture, updateDetail, updateView } from "./fixtures.ts";

const deploy = (status: string, detail: string | null = null) => ({
  id: 1,
  status,
  trigger: "ship",
  startedAt: null,
  finishedAt: null,
  recheckAt: null,
  detail,
});

test("version text shortens digests", () => {
  assert.equal(shortRef("1.2@sha256:" + "a".repeat(64)), "1.2@aaaaaaaaaaaa");
  assert.equal(versionText(updateView()), "10.9.11 → 10.10.0");
});

test("statusOf follows the deploy first, then the decision state", () => {
  assert.deepEqual(statusOf(updateView()), { label: "Needs decision", tone: "warn" });
  assert.equal(statusOf(updateView({ state: "merged", deploy: deploy("ready") })).label, "Ready to deploy");
  assert.equal(statusOf(updateView({ state: "deployed", deploy: deploy("deployed") })).label, "Soaking");
  assert.equal(statusOf(updateView({ state: "merged", deploy: deploy("rolled-back") })).tone, "bad");
  assert.equal(statusOf(updateView({ state: "frozen", shipStatus: null })).label, "Frozen");
  assert.equal(statusOf(updateView({ snoozedUntil: "2026-12-20T00:00:00Z" })).label, "Snoozed");
  assert.equal(statusOf(updateView({ shipStatus: "waiting", shipWhy: "cooldown 2h" })).label, "Waiting: cooldown 2h");
  assert.equal(statusOf(updateView({ shipStatus: "ready" })).tone, "ok");
});

test("inbox sections split the way the dashboard does", () => {
  const inbox = normalizeInbox(inboxFixture());
  const s = inboxSections(inbox);
  assert.deepEqual(
    s.needsYou.map((i) => i.update.id),
    [42, 43],
  );
  assert.deepEqual(
    s.broken.map((i) => i.update.id),
    [45],
  );
  assert.deepEqual(
    s.readyToDeploy.map((i) => i.update.id),
    [44],
  );
  assert.equal(s.parked.length, 1);
  assert.equal(s.recent.length, 1);
  // The badge counts decisions and failures (needs_you includes ready-to-deploy rows).
  assert.equal(attentionCount(inbox), 4);
  assert.equal(menuBarTitle(0), undefined);
  assert.equal(menuBarTitle(4), "4");
});

test("verbs: only known, server-allowed verbs, primary first, labels from the server", () => {
  const u = updateView();
  assert.deepEqual(offeredVerbs(u), ["ship", "snooze", "always-ship", "skip", "rollback", "ack"]);
  const detail = updateDetail({ allowed_verbs: ["snooze", "ack", "ship", "bogus"], primary: "ship" });
  assert.deepEqual(offeredVerbs(detail), ["ship", "snooze", "ack"]);
  assert.deepEqual(offeredVerbs(updateDetail({ allowed_verbs: [], actions: ["ack"], primary: null })), ["ack"]);

  const ship = verbPresentation("ship", u);
  assert.equal(ship.label, "Ship");
  assert.equal(ship.destructive, true);
  assert.match(ship.alertMessage, /• record it as a merge commit on main/);
  assert.match(ship.alertMessage, /10\.9\.11 → 10\.10\.0/);
  assert.equal(verbPresentation("snooze", u).label, "Snooze 1 week");
  assert.equal(verbPresentation("snooze", u).destructive, false);
  assert.match(verbPresentation("always-ship", u).alertMessage, /permanent standing rule/);
  assert.match(verbPresentation("rollback", u).alertMessage, /Reverts/);
  for (const v of ["ship", "always-ship", "deploy", "redeploy", "retry", "rollback"] as const) {
    assert.equal(verbPresentation(v, u).destructive, true, v);
  }
  for (const v of ["skip", "snooze", "ack", "rerun-review", "propose"] as const) {
    assert.equal(verbPresentation(v, u).destructive, false, v);
  }
});

test("deploy progress", () => {
  assert.equal(isDeployInFlight(updateView({ state: "merged", deploy: deploy("running") })), true);
  assert.equal(isDeployInFlight(updateView({ state: "deployed", deploy: deploy("deployed") })), true);
  assert.equal(isDeployInFlight(updateView({ state: "verified", deploy: deploy("verified") })), false);
  assert.equal(isDeployInFlight(updateView({ state: "merged", deploy: deploy("failed") })), false);
  assert.equal(isDeployInFlight(updateView({ state: "merged", deploy: deploy("ready") })), false);
  assert.equal(
    deployProgressText(updateView({ state: "merged", deploy: deploy("running", "pulling") })),
    "media/jellyfin: Deploying — pulling",
  );
});

test("links: only http(s), deduplicated", () => {
  const links = updateLinks(
    updateView({
      change: {
        id: 1,
        state: "merged",
        scope: "tag-only",
        branch: "main",
        mergeCommitSha: "abc",
        url: "https://github.com/o/r/commit/abc",
      },
    }),
  );
  assert.deepEqual(
    links.map((l) => l.url),
    [
      "https://github.com/jellyfin/jellyfin/releases/tag/v10.10.0",
      "https://github.com/o/r/commit/abc",
      "https://example.com/notes",
    ],
  );
  assert.equal(safeUrl("javascript:alert(1)"), undefined);
  assert.equal(safeUrl(null), undefined);
});

test("dashboard deep links", () => {
  assert.equal(updatePageUrl("https://d.example.com/", 42), "https://d.example.com/updates/42");
  assert.equal(
    servicePageUrl("https://d.example.com", "my stack", "web/ui"),
    "https://d.example.com/services/my%20stack/web%2Fui",
  );
  assert.equal(
    activityUrl("https://d.example.com", { kind: "deploy", problems: true }),
    "https://d.example.com/activity?kind=deploy&level=problems",
  );
  assert.equal(activityUrl("https://d.example.com", { kind: "all" }), "https://d.example.com/activity");
  assert.equal(
    updatesUrl("https://d.example.com", { stage: "open", q: "a b" }),
    "https://d.example.com/updates?stage=open&q=a+b",
  );
});

test("update markdown shows the review, holds, screen, and lazily the timeline and diff", () => {
  const u = updateView();
  const md = updateMarkdown(u);
  assert.match(md, /# media\/jellyfin/);
  assert.match(md, /## Release Notes Summary/);
  assert.match(md, /Hardware\.Accel/);
  assert.match(md, /\*\*Recommendation:\*\* caution/);
  assert.match(md, /## Breaking Changes/);
  assert.match(md, /## Migration Steps/);
  assert.match(md, /## Why It Needs You/);
  assert.match(md, /a standing rule can waive this/);
  assert.match(md, /Setting removed or renamed \(93%\)/);
  assert.doesNotMatch(md, /## Timeline/);
  const full = updateMarkdown(u, updateDetail());
  assert.match(full, /## Timeline/);
  assert.match(full, /_\(upcoming\)_/);
  assert.match(full, /```diff/);
  assert.match(full, /\+    image: jellyfin\/jellyfin:10\.10\.0/);
});

test("markdown tolerates a bare update, a failed review and fenced content", () => {
  const bare = normalizeUpdate({
    id: 1,
    stack: "a",
    service: "b",
    fromTag: "1",
    toTag: "2",
    magnitude: "patch",
    state: "detected",
  });
  assert.match(updateMarkdown(bare), /# a\/b/);
  const failed = updateView({ verdict: { ...updateView().verdict!, summary: null, error: "rate limited" } });
  assert.match(updateMarkdown(failed), /The review failed: rate limited/);
  assert.equal(diffMarkdown({ error: "no" }), undefined);
  const md = activityMarkdown({
    id: 1,
    at: "2026-12-06T00:00:00Z",
    lastAt: null,
    count: 3,
    level: "error",
    kind: "deploy",
    stack: "a",
    service: "b",
    message: "boom",
    detail: "```\nx\n```",
  });
  assert.match(md, /````/);
});

test("service, exposure and scan formatting", () => {
  const row = {
    stack: "media",
    service: "jellyfin",
    image: "jellyfin/jellyfin",
    tag: "10.9.11",
    watched: true,
    unwatchable: null,
    lastStatus: "up to date",
    lastDetail: null,
    constrainedFrom: null,
  };
  assert.deepEqual(serviceStatus(row), { label: "up to date", tone: "ok" });
  assert.equal(serviceStatus({ ...row, watched: false }).label, "Unwatched");
  assert.equal(serviceStatus({ ...row, unwatchable: "no tag" }).label, "Unwatchable");
  assert.equal(serviceStatus({ ...row, lastStatus: "registry error" }).tone, "bad");
  assert.match(
    serviceMarkdown(row, {
      svc: row,
      composeFile: "media/compose.yaml",
      config: [{ key: "cooldown", value: "2d", source: "default" }],
      history: [updateView()],
      canEdit: false,
    }),
    /cooldown:\*\* 2d _\(default\)_/,
  );

  const md = exposureMarkdown({
    slug: "cve-1",
    title: "Bad bug",
    severity: "critical",
    url: null,
    exploited: true,
    services: [
      {
        stack: "a",
        service: "b",
        since: "2026-12-01T00:00:00Z",
        packages: [{ type: "npm", name: "left-pad", installed: "1.0.0", fixed: "1.0.1" }],
        fix: { updateId: 9, toTag: "2.0", state: "detected" },
      },
    ],
  });
  assert.match(md, /actively exploited/);
  assert.match(md, /fixed in 1\.0\.1/);
  assert.match(md, /update \*\*#9\*\*/);
  assert.equal(severityTone("critical"), "bad");
  assert.equal(severityTone("Medium"), "warn");
  assert.equal(severityTone(null), "muted");

  assert.equal(scanSubtitle(null), undefined);
  assert.equal(
    scanSubtitle({ lastAt: null, durationS: null, counts: null, running: true, composeFiles: 1 }),
    "Scan running…",
  );
  const ago = new Date(Date.now() - 3 * 3600_000).toISOString();
  assert.equal(
    scanSubtitle({ lastAt: ago, durationS: 41.2, counts: null, running: false, composeFiles: 1 }),
    "Last scan 3h ago in 41s",
  );
});
