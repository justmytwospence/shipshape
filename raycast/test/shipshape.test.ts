import assert from "node:assert/strict";
import { test } from "node:test";
import { McpClient, McpToolError } from "../src/lib/mcp-client.ts";
import { normalizeInbox, normalizeUpdate, ShipshapeClient } from "../src/lib/shipshape.ts";
import { normalizeUrl } from "../src/lib/session.ts";
import { inboxFixture, updateDetail, updateView } from "./fixtures.ts";
import { startMockMcp, toolText } from "./mock-server.ts";

test("ShipshapeClient maps every read tool and its arguments", async () => {
  const server = await startMockMcp({
    mode: "sse",
    tools: {
      inbox: () => toolText(inboxFixture()),
      list_updates: () => toolText([updateView()]),
      get_update: (a) => toolText(updateDetail({ id: a.id })),
      list_services: () =>
        toolText([
          {
            stack: "media",
            service: "jellyfin",
            image: "jellyfin/jellyfin",
            tag: "10.9.11",
            watched: true,
            unwatchable: null,
            lastStatus: "ok",
            lastDetail: null,
            constrainedFrom: null,
          },
        ]),
      get_service: () =>
        toolText({
          svc: { stack: "media", service: "jellyfin" },
          history: [updateView()],
          config: [{ key: "cooldown", value: "2d", source: "default" }],
        }),
      check_service: () => toolText({ svc: { stack: "media", service: "jellyfin" } }),
      activity: () =>
        toolText([
          {
            id: 1,
            at: "2026-12-06T00:00:00Z",
            lastAt: null,
            count: 1,
            level: "warn",
            kind: "deploy",
            stack: "media",
            service: null,
            message: "m",
            detail: null,
          },
        ]),
      scan_status: () =>
        toolText({ lastAt: "2026-12-06T00:00:00Z", durationS: 41, counts: null, running: false, composeFiles: 9 }),
      list_exposures: () =>
        toolText({
          status: null,
          exposures: [
            {
              slug: "x",
              title: "X",
              severity: "high",
              url: null,
              exploited: true,
              services: [{ stack: "a", service: "b", since: "2026-12-01T00:00:00Z", fix: null }],
            },
          ],
        }),
      list_security_incidents: () => toolText([]),
    },
  });
  try {
    const client = new ShipshapeClient(new McpClient({ url: `${server.url}/mcp` }));
    const inbox = await client.inbox(48);
    assert.equal(inbox.needs_you.length, 3);
    assert.equal(inbox.broken.length, 1);
    assert.equal(inbox.recent[0]!.kind, "verified");

    const updates = await client.listUpdates({ stage: "rolling", q: "jelly", magnitude: "major" });
    assert.equal(updates.length, 1);
    const detail = await client.getUpdate(7);
    assert.equal(detail.id, 7);
    assert.ok(detail.timeline.length > 0);

    assert.equal((await client.listServices({ filter: "attention", q: "j" })).length, 1);
    const svc = await client.getService("media", "jellyfin");
    assert.equal(svc.history.length, 1);
    assert.equal(svc.config[0]!.key, "cooldown");
    await client.checkService("media", "jellyfin");
    assert.equal((await client.activity({ kind: "deploy", problems: true, q: "x" })).length, 1);
    assert.equal((await client.scanStatus()).durationS, 41);
    const exposures = await client.exposures();
    assert.deepEqual(exposures.exposures[0]!.services[0]!.packages, []);
    assert.deepEqual(await client.incidents(true), []);

    const argsOf = (name: string) => server.calls.find((c) => c.name === name)!.args;
    assert.deepEqual(argsOf("inbox"), { recent_hours: 48 });
    assert.deepEqual(argsOf("list_updates"), { limit: 100, stage: "rolling", q: "jelly", magnitude: "major" });
    assert.deepEqual(argsOf("list_services"), { filter: "attention", q: "j" });
    assert.deepEqual(argsOf("activity"), { limit: 100, kind: "deploy", problems: true, q: "x" });
    assert.deepEqual(argsOf("list_security_incidents"), { matched_only: true });
  } finally {
    await server.close();
  }
});

test('"all" filters are not sent to the server', async () => {
  const server = await startMockMcp({
    tools: { list_updates: () => toolText([]), list_services: () => toolText([]), activity: () => toolText([]) },
  });
  try {
    const client = new ShipshapeClient(new McpClient({ url: `${server.url}/mcp` }));
    await client.listUpdates({ stage: "all", magnitude: "all" });
    await client.listServices({ filter: "all" });
    await client.activity({ kind: "all" });
    assert.deepEqual(server.calls[0]!.args, { limit: 100, stage: "all" });
    assert.deepEqual(server.calls[1]!.args, {});
    assert.deepEqual(server.calls[2]!.args, { limit: 100 });
  } finally {
    await server.close();
  }
});

test("actions return {ok, message} for both successes and refusals, without throwing", async () => {
  const server = await startMockMcp({
    tools: {
      update_action: (a) =>
        a.verb === "ship"
          ? toolText({ ok: true, message: "Shipped. Deploying in the background.", transient: true })
          : toolText({ ok: false, message: "snooze is not available for this update" }, true),
      stack_action: () => toolText({ ok: false, message: "no deploy to retry" }, true),
      scan_now: () => toolText({ ok: true, message: "Scanning. Poll scan_status for the result." }),
    },
  });
  try {
    const client = new ShipshapeClient(new McpClient({ url: `${server.url}/mcp` }));
    assert.deepEqual(await client.updateAction(1, "ship"), {
      ok: true,
      message: "Shipped. Deploying in the background.",
      transient: true,
    });
    assert.deepEqual(await client.updateAction(1, "snooze"), {
      ok: false,
      message: "snooze is not available for this update",
      transient: undefined,
    });
    assert.equal((await client.stackAction("media", "retry")).ok, false);
    assert.equal((await client.scanNow()).ok, true);
    assert.deepEqual(server.calls.find((c) => c.name === "update_action")!.args, { id: 1, verb: "ship" });
  } finally {
    await server.close();
  }
});

test("a missing update is a McpToolError the UI can show", async () => {
  const server = await startMockMcp({ tools: { get_update: () => toolText({ error: "no update 99" }, true) } });
  try {
    const client = new ShipshapeClient(new McpClient({ url: `${server.url}/mcp` }));
    await assert.rejects(
      client.getUpdate(99),
      (e: unknown) => e instanceof McpToolError && e.message === "no update 99",
    );
  } finally {
    await server.close();
  }
});

test("normalizers tolerate missing collections from other server versions", () => {
  const sparse = normalizeUpdate({ id: 1, stack: "a", service: "b" });
  assert.deepEqual(sparse.holds, []);
  assert.deepEqual(sparse.actions, []);
  assert.deepEqual(sparse.presented, {});
  assert.equal(sparse.verdict, null);
  const inbox = normalizeInbox({
    needs_you: [
      { kind: "decision", update: { id: 1, stack: "a", service: "b", verdict: { summary: "s" } } },
      { kind: "x" },
    ],
  });
  assert.equal(inbox.needs_you.length, 1);
  assert.deepEqual(inbox.needs_you[0]!.update.verdict!.breakingChanges, []);
  assert.deepEqual(normalizeInbox(null), { needs_you: [], broken: [], parked: [], recent: [] });
});

test("normalizeUrl validates and trims", () => {
  assert.equal(normalizeUrl(" https://s.example.com/mcp/ "), "https://s.example.com/mcp");
  assert.equal(normalizeUrl("https://s.example.com"), "https://s.example.com");
  assert.throws(() => normalizeUrl("not a url"), /not a valid URL/);
  assert.throws(() => normalizeUrl("ftp://x"), /https/);
});
