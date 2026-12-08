import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { inboxFixture, updateDetail, updateView } from "./fixtures.ts";
import { startMockMcp, toolText } from "./mock-server.ts";

test("the smoke script completes a read-only session and never calls a mutating tool", async () => {
  const server = await startMockMcp({
    mode: "sse",
    token: "tok-123",
    tools: {
      inbox: () => toolText(inboxFixture()),
      list_updates: () => toolText([updateView()]),
      get_update: (a) => toolText(updateDetail({ id: a.id })),
      list_services: () => toolText([]),
      activity: () => toolText([]),
      scan_status: () => toolText({ lastAt: null, durationS: null, counts: null, running: false, composeFiles: 3 }),
      list_exposures: () => toolText({ status: null, exposures: [] }),
      list_security_incidents: () => toolText([]),
      update_action: () => toolText({ ok: true, message: "should never be called" }),
    },
  });
  try {
    const child = spawn(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "scripts/smoke.ts"], {
      env: { ...process.env, SHIPSHAPE_MCP_URL: `${server.url}/mcp`, SHIPSHAPE_TOKEN: "tok-123" },
    });
    let out = "";
    child.stdout.on("data", (c: Buffer) => (out += c));
    child.stderr.on("data", (c: Buffer) => (out += c));
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    assert.equal(code, 0, out);
    assert.match(out, /ok\s+get_update\(42\)/);
    assert.match(out, /needs_you=3 broken=1 parked=1 recent=1/);
    assert.doesNotMatch(out, /tok-123/);
    assert.deepEqual([...new Set(server.calls.map((c) => c.name))].sort(), [
      "activity",
      "get_update",
      "inbox",
      "list_exposures",
      "list_security_incidents",
      "list_services",
      "list_updates",
      "scan_status",
    ]);
  } finally {
    await server.close();
  }
});
