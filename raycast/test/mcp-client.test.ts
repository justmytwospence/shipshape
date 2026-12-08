import assert from "node:assert/strict";
import { test } from "node:test";
import {
  McpAuthError,
  McpClient,
  McpHttpError,
  McpNetworkError,
  McpRpcError,
  McpToolError,
  parseToolResult,
} from "../src/lib/mcp-client.ts";
import { SseParser } from "../src/lib/sse.ts";
import { sendJson, startMockMcp, startServer, toolText } from "./mock-server.ts";

test("SseParser handles chunk splits, CRLF, comments and multi-line data", () => {
  const p = new SseParser();
  assert.deepEqual(p.push(": ping\r\nevent: message\r\nda"), []);
  const events = p.push('ta: {"a":1}\r\ndata: x\r\n\r\ndata: second\n\n');
  assert.equal(events.length, 2);
  assert.equal(events[0]!.event, "message");
  assert.equal(events[0]!.data, '{"a":1}\nx');
  assert.equal(events[1]!.data, "second");
  assert.deepEqual(new SseParser().end(), []);
  const tail = new SseParser();
  tail.push("data: last");
  assert.equal(tail.end()[0]!.data, "last");
});

test("parseToolResult prefers the text JSON and unwraps {data} structured content", () => {
  assert.deepEqual(parseToolResult(toolText([1, 2])).data, [1, 2]);
  const structuredOnly = parseToolResult({ content: [], structuredContent: { data: [3] } });
  assert.deepEqual(structuredOnly.data, [3]);
  assert.equal(parseToolResult({ content: [{ type: "text", text: "plain words" }] }).data, "plain words");
  assert.equal(parseToolResult({ content: [{ type: "text", text: "{}" }], isError: true }).isError, true);
});

for (const mode of ["json", "sse", "sse-chunked"] as const) {
  test(`McpClient calls tools over ${mode} responses with session handling`, async () => {
    const server = await startMockMcp({
      mode,
      sessionId: "sess-1",
      token: "secret",
      tools: {
        inbox: () => toolText({ needs_you: [], broken: [], parked: [], recent: [] }),
        list_updates: () => toolText([{ id: 1 }]),
      },
    });
    try {
      const client = new McpClient({ url: `${server.url}/mcp`, getAuthorization: () => "Bearer secret" });
      const inbox = await client.callToolData<{ needs_you: unknown[] }>("inbox");
      assert.deepEqual(inbox.needs_you, []);
      assert.deepEqual(await client.callToolData("list_updates", { stage: "open" }), [{ id: 1 }]);

      const methods = server.requests.map((r) => r.json?.method ?? r.method);
      assert.deepEqual(methods, ["initialize", "notifications/initialized", "tools/call", "tools/call"]);
      assert.equal(client.session, "sess-1");
      const call = server.requests[2]!;
      assert.equal(call.headers["mcp-session-id"], "sess-1");
      assert.equal(call.headers["mcp-protocol-version"], "2025-06-18");
      assert.match(String(call.headers.accept), /application\/json/);
      assert.match(String(call.headers.accept), /text\/event-stream/);
      assert.equal(call.headers.authorization, "Bearer secret");
      assert.deepEqual(server.requests[3]!.json.params, { name: "list_updates", arguments: { stage: "open" } });
    } finally {
      await server.close();
    }
  });
}

test("a stateless server (no session id) works and initializes once", async () => {
  const server = await startMockMcp({ tools: { scan_status: () => toolText({ running: false }) } });
  try {
    const client = new McpClient({ url: `${server.url}/mcp` });
    await client.callToolData("scan_status");
    await client.callToolData("scan_status");
    assert.equal(server.requests.filter((r) => r.json?.method === "initialize").length, 1);
    assert.equal(client.session, undefined);
    assert.equal(server.requests.at(-1)!.headers["mcp-session-id"], undefined);
  } finally {
    await server.close();
  }
});

test("401 raises McpAuthError with the advertised resource metadata", async () => {
  const server = await startMockMcp({ token: "right", tools: {} });
  try {
    const client = new McpClient({ url: `${server.url}/mcp`, getAuthorization: () => "Bearer wrong" });
    await assert.rejects(client.callToolData("inbox"), (e: unknown) => {
      assert.ok(e instanceof McpAuthError);
      assert.match(e.resourceMetadata ?? "", /oauth-protected-resource\/mcp$/);
      return true;
    });
    const none = new McpClient({ url: `${server.url}/mcp` });
    await assert.rejects(none.callToolData("inbox"), McpAuthError);
  } finally {
    await server.close();
  }
});

test("401 triggers onUnauthorized once and retries with the new credentials", async () => {
  let current = "old";
  const server = await startMockMcp({ token: "new", tools: { inbox: () => toolText({ ok: 1 }) } });
  try {
    let refreshes = 0;
    const client = new McpClient({
      url: `${server.url}/mcp`,
      getAuthorization: () => `Bearer ${current}`,
      onUnauthorized: () => {
        refreshes++;
        current = "new";
        return true;
      },
    });
    assert.deepEqual(await client.callToolData("inbox"), { ok: 1 });
    assert.equal(refreshes, 1);

    // A refresh that does not help must not loop.
    current = "bad";
    let again = 0;
    const stubborn = new McpClient({
      url: `${server.url}/mcp`,
      getAuthorization: () => "Bearer bad",
      onUnauthorized: () => {
        again++;
        return true;
      },
    });
    await assert.rejects(stubborn.callToolData("inbox"), McpAuthError);
    assert.equal(again, 1);
  } finally {
    await server.close();
  }
});

test("tool errors: callTool returns them, callToolData throws McpToolError with the server message", async () => {
  const server = await startMockMcp({
    tools: {
      get_update: () => toolText({ error: "no update 9" }, true),
      update_action: () => toolText({ ok: false, message: "ship is not allowed right now" }, true),
    },
  });
  try {
    const client = new McpClient({ url: `${server.url}/mcp` });
    await assert.rejects(client.callToolData("get_update", { id: 9 }), (e: unknown) => {
      assert.ok(e instanceof McpToolError);
      assert.equal(e.message, "no update 9");
      return true;
    });
    const raw = await client.callTool("update_action", { id: 1, verb: "ship" });
    assert.equal(raw.isError, true);
    assert.deepEqual(raw.data, { ok: false, message: "ship is not allowed right now" });
  } finally {
    await server.close();
  }
});

test("JSON-RPC errors raise McpRpcError", async () => {
  const server = await startMockMcp({ tools: {} });
  try {
    const client = new McpClient({ url: `${server.url}/mcp` });
    await assert.rejects(client.callTool("nope"), (e: unknown) => e instanceof McpRpcError && e.code === -32602);
  } finally {
    await server.close();
  }
});

test("an expired session (404) is replaced once", async () => {
  let initializations = 0;
  let killed = false;
  const server = await startMockMcp({
    sessionId: "s",
    tools: { scan_status: () => toolText({ running: false }) },
    intercept: (req, res) => {
      if (req.json?.method === "initialize") initializations++;
      if (req.json?.method === "tools/call" && !killed) {
        killed = true;
        sendJson(res, 404, { error: "session not found" });
        return true;
      }
      return false;
    },
  });
  try {
    const client = new McpClient({ url: `${server.url}/mcp` });
    assert.deepEqual(await client.callToolData("scan_status"), { running: false });
    assert.equal(initializations, 2);
  } finally {
    await server.close();
  }
});

test("non-JSON and HTTP failures surface as McpHttpError", async () => {
  const server = await startServer((req, res) => {
    if (req.json?.method === "initialize")
      return sendJson(res, 200, { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } });
    if (req.json?.method === "notifications/initialized") {
      res.writeHead(202);
      return void res.end();
    }
    res.writeHead(502, { "content-type": "text/plain" });
    res.end("bad gateway");
  });
  try {
    const client = new McpClient({ url: `${server.url}/mcp` });
    await assert.rejects(client.callTool("inbox"), (e: unknown) => e instanceof McpHttpError && e.status === 502);
  } finally {
    await server.close();
  }
});

test("connection failures and timeouts become McpNetworkError", async () => {
  const closed = await startServer(() => undefined);
  const url = `${closed.url}/mcp`;
  await closed.close();
  await assert.rejects(new McpClient({ url }).callTool("inbox"), McpNetworkError);

  const slow = await startServer(() => undefined); // never answers
  try {
    await assert.rejects(new McpClient({ url: `${slow.url}/mcp`, timeoutMs: 100 }).callTool("inbox"), (e: unknown) => {
      assert.ok(e instanceof McpNetworkError);
      assert.match(e.message, /timed out/);
      return true;
    });
  } finally {
    await slow.close();
  }
});

test("close() deletes the session", async () => {
  const server = await startMockMcp({ sessionId: "abc", tools: { scan_status: () => toolText({}) } });
  try {
    const client = new McpClient({ url: `${server.url}/mcp` });
    await client.callTool("scan_status");
    await client.close();
    const del = server.requests.at(-1)!;
    assert.equal(del.method, "DELETE");
    assert.equal(del.headers["mcp-session-id"], "abc");
  } finally {
    await server.close();
  }
});
