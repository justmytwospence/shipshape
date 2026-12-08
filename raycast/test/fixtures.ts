import type { UpdateDetail, UpdateView } from "../src/lib/types.ts";

/** Shaped like src/updates/view.ts toView(), with a pending decision. */
export function updateView(overrides: Partial<UpdateView> = {}): UpdateView {
  return {
    id: 42,
    stack: "media",
    service: "jellyfin",
    image: "jellyfin/jellyfin",
    fromTag: "10.9.11",
    toTag: "10.10.0",
    magnitude: "minor",
    cls: "normal",
    state: "detected",
    detail: null,
    rolling: false,
    fork: false,
    forkConflict: null,
    detectedAt: "2026-12-06T04:00:00.000Z",
    updatedAt: "2026-12-06T04:00:00.000Z",
    ackedAt: null,
    change: null,
    holds: [
      { kind: "breaking", waivable: true, text: "the review found breaking changes" },
      { kind: "lifeline", waivable: false, text: "lifeline service: deploys only when you ship it" },
    ],
    waived: [],
    shipStatus: "decision",
    shipWhy: null,
    reviewOff: null,
    snoozedUntil: null,
    approvedAt: null,
    restorePoints: [],
    verdict: {
      recommendation: "caution",
      confidence: "medium",
      severity: "moderate",
      summary: "Adds a new transcoding pipeline; the config key `Hardware.Accel` was renamed.",
      breakingChanges: ["Config key Hardware.Accel renamed to Transcode.Accel"],
      migrationSteps: ["Rename the key before upgrading"],
      newFeatures: ["Trickplay generation"],
      sources: ["https://github.com/jellyfin/jellyfin/releases/tag/v10.10.0", "javascript:alert(1)"],
      model: "m",
      createdAt: "2026-12-06T04:05:00.000Z",
      error: null,
      attempts: 1,
      nextAttemptAt: null,
      notesInRange: 3,
      irreversible: false,
      source: "reader",
      provisional: false,
    },
    deploy: null,
    actions: ["ship", "snooze", "skip", "always-ship", "ack", "rollback", "not-a-verb"],
    primary: "ship",
    transient: false,
    presented: {
      ship: { label: "Ship", steps: ["record it as a merge commit on main", "watch it for up to 5 minutes"] },
      snooze: { label: "Snooze 1 week" },
    },
    screen: {
      mode: "on",
      decision: "finding",
      reason: "A setting was renamed",
      error: null,
      model: "m",
      createdAt: "2026-12-06T04:06:00.000Z",
      flags: [{ label: "Setting removed or renamed", p: 0.93 }],
      actionable: [{ text: "Rename Hardware.Accel", version: "10.10.0", url: "https://example.com/notes" }],
      notable: [],
    },
    ...overrides,
  };
}

export function updateDetail(overrides: Partial<UpdateDetail> = {}): UpdateDetail {
  return {
    ...updateView(),
    allowed_verbs: ["ship", "snooze", "skip", "always-ship", "ack"],
    timeline: [
      { at: "2026-12-06T04:00:00.000Z", kind: "detected", label: "detected 10.10.0" },
      { at: null, kind: "deploying", label: "deploy", future: true },
    ],
    diff: {
      hunks: [
        {
          file: "media/compose.yaml",
          header: "@@ -3,1 +3,1 @@",
          lines: [
            { kind: "del", no: 3, text: "    image: jellyfin/jellyfin:10.9.11" },
            { kind: "add", no: null, text: "    image: jellyfin/jellyfin:10.10.0" },
          ],
        },
      ],
    },
    ...overrides,
  };
}

export const inboxFixture = () => ({
  needs_you: [
    { kind: "decision", update: updateView() },
    { kind: "rolling-moved", update: updateView({ id: 43, service: "pihole", rolling: true }) },
    {
      kind: "ready-to-deploy",
      update: updateView({
        id: 44,
        service: "grafana",
        state: "merged",
        deploy: {
          id: 1,
          status: "ready",
          trigger: "ship",
          startedAt: null,
          finishedAt: null,
          recheckAt: null,
          detail: null,
        },
      }),
    },
  ],
  broken: [
    {
      kind: "broken",
      update: updateView({
        id: 45,
        service: "nextcloud",
        state: "failed",
        deploy: {
          id: 2,
          status: "rolled-back",
          trigger: "ship",
          startedAt: "2026-12-06T05:00:00.000Z",
          finishedAt: "2026-12-06T05:03:00.000Z",
          recheckAt: null,
          detail: "health check failed",
        },
      }),
    },
  ],
  parked: [updateView({ id: 46, service: "plex", state: "frozen", shipStatus: null, holds: [] })],
  recent: [
    {
      at: "2026-12-06T06:00:00.000Z",
      kind: "verified",
      stack: "media",
      service: "sonarr",
      fromTag: "4.0.1",
      toTag: "4.0.2",
      updateId: 40,
      detail: null,
    },
  ],
});
