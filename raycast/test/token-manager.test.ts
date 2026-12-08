import assert from "node:assert/strict";
import { test } from "node:test";
import { McpAuthError } from "../src/lib/mcp-client.ts";
import { createSession } from "../src/lib/session.ts";
import { TOKEN_KEY, TokenManager, type AuthConfig, type KeyValueStore } from "../src/lib/token-manager.ts";
import type { StoredTokens } from "../src/lib/oauth.ts";
import { sendJson, startMockMcp, startServer, toolText, type MockServer } from "./mock-server.ts";

class MemoryStore implements KeyValueStore {
  data = new Map<string, string>();
  async get(key: string) {
    return this.data.get(key);
  }
  async set(key: string, value: string) {
    this.data.set(key, value);
  }
  async remove(key: string) {
    this.data.delete(key);
  }
  tokens(): StoredTokens | undefined {
    const raw = this.data.get(TOKEN_KEY);
    return raw ? (JSON.parse(raw) as StoredTokens) : undefined;
  }
}

const config = (over: Partial<AuthConfig> = {}): AuthConfig => ({
  mode: "oauth",
  mcpUrl: "https://s.example.com/mcp",
  clientId: "shipshape-mcp",
  scope: "openid profile offline_access",
  ...over,
});

const tokens = (over: Partial<StoredTokens> = {}): StoredTokens => ({
  accessToken: "AT1",
  refreshToken: "RT1",
  expiresAt: 10_000_000,
  tokenEndpoint: "TOKEN",
  clientId: "shipshape-mcp",
  issuer: "https://auth.example.com",
  mcpUrl: "https://s.example.com/mcp",
  ...over,
});

async function tokenEndpoint(handler: (form: Record<string, string>, n: number) => { status: number; body: unknown }) {
  let n = 0;
  const server = await startServer((req, res) => {
    const r = handler(Object.fromEntries(new URLSearchParams(req.body)), ++n);
    sendJson(res, r.status, r.body);
  });
  return server;
}

test("bearer mode sends the static token and never refreshes", async () => {
  const m = new TokenManager({ store: new MemoryStore(), config: config({ mode: "bearer", token: "static" }) });
  assert.equal(await m.getAuthorization(), "Bearer static");
  assert.equal(await m.handleUnauthorized(), false);
  assert.equal(await m.isSignedIn(), true);
  const empty = new TokenManager({ store: new MemoryStore(), config: config({ mode: "bearer" }) });
  assert.equal(await empty.getAuthorization(), undefined);
  assert.equal(await empty.isSignedIn(), false);
});

test("oauth mode: signed out without tokens, or with tokens for another URL or client", async () => {
  const store = new MemoryStore();
  const m = new TokenManager({ store, config: config(), now: () => 0 });
  assert.equal(await m.getAuthorization(), undefined);
  await store.set(TOKEN_KEY, JSON.stringify(tokens({ mcpUrl: "https://other/mcp" })));
  assert.equal(await m.isSignedIn(), false);
  await store.set(TOKEN_KEY, JSON.stringify(tokens({ clientId: "other" })));
  assert.equal(await m.isSignedIn(), false);
  await store.set(TOKEN_KEY, "not json");
  assert.equal(await m.getAuthorization(), undefined);
});

test("a fresh token is used as is; one near expiry is refreshed first and persisted", async () => {
  const ep = await tokenEndpoint(() => ({
    status: 200,
    body: { access_token: "AT2", refresh_token: "RT2", expires_in: 3600 },
  }));
  try {
    const store = new MemoryStore();
    let now = 0;
    await store.set(TOKEN_KEY, JSON.stringify(tokens({ tokenEndpoint: `${ep.url}/t`, expiresAt: 3_600_000 })));
    const m = new TokenManager({ store, config: config(), now: () => now });
    assert.equal(await m.getAuthorization(), "Bearer AT1");
    assert.equal(ep.requests.length, 0);

    now = 3_600_000 - 30_000; // inside the 60 s skew
    assert.equal(await m.getAuthorization(), "Bearer AT2");
    assert.equal(store.tokens()!.refreshToken, "RT2");
    assert.equal(store.tokens()!.expiresAt, now + 3_600_000);
    assert.equal(ep.requests.length, 1);
  } finally {
    await ep.close();
  }
});

test("concurrent callers share one refresh request", async () => {
  const ep = await tokenEndpoint(() => ({ status: 200, body: { access_token: "AT2", expires_in: 3600 } }));
  try {
    const store = new MemoryStore();
    await store.set(TOKEN_KEY, JSON.stringify(tokens({ tokenEndpoint: `${ep.url}/t`, expiresAt: 100 })));
    const m = new TokenManager({ store, config: config(), now: () => 1000 });
    const results = await Promise.all([m.getAuthorization(), m.getAuthorization(), m.getAuthorization()]);
    assert.deepEqual(results, ["Bearer AT2", "Bearer AT2", "Bearer AT2"]);
    assert.equal(ep.requests.length, 1);
    assert.equal(store.tokens()!.refreshToken, "RT1"); // kept when the response has none
  } finally {
    await ep.close();
  }
});

test("invalid_grant signs out (clears the store); a transient failure keeps a still-valid token", async () => {
  const gone = await tokenEndpoint(() => ({ status: 400, body: { error: "invalid_grant" } }));
  try {
    const store = new MemoryStore();
    await store.set(TOKEN_KEY, JSON.stringify(tokens({ tokenEndpoint: `${gone.url}/t`, expiresAt: 100 })));
    const m = new TokenManager({ store, config: config(), now: () => 1000 });
    assert.equal(await m.getAuthorization(), undefined);
    assert.equal(store.data.has(TOKEN_KEY), false);
  } finally {
    await gone.close();
  }

  const flaky = await tokenEndpoint(() => ({ status: 503, body: {} }));
  try {
    const store = new MemoryStore();
    await store.set(TOKEN_KEY, JSON.stringify(tokens({ tokenEndpoint: `${flaky.url}/t`, expiresAt: 1_030_000 })));
    const m = new TokenManager({ store, config: config(), now: () => 1_000_000 });
    assert.equal(await m.getAuthorization(), "Bearer AT1"); // refresh failed, token has 30 s left
    assert.ok(store.data.has(TOKEN_KEY)); // not signed out by a 503
    const expired = new TokenManager({ store, config: config(), now: () => 2_000_000 });
    await assert.rejects(expired.getAuthorization());
    assert.ok(store.data.has(TOKEN_KEY));
  } finally {
    await flaky.close();
  }
});

test("a refresh that races with another process adopts the other process's tokens", async () => {
  const store = new MemoryStore();
  const ep = await tokenEndpoint(() => {
    // The other process wrote new tokens while our request was in flight, and our refresh token is now spent.
    store.data.set(TOKEN_KEY, JSON.stringify(tokens({ accessToken: "ATX", expiresAt: 9_999_999_999 })));
    return { status: 400, body: { error: "invalid_grant" } };
  });
  try {
    await store.set(TOKEN_KEY, JSON.stringify(tokens({ tokenEndpoint: `${ep.url}/t`, expiresAt: 100 })));
    const m = new TokenManager({ store, config: config(), now: () => 1000 });
    assert.equal(await m.getAuthorization(), "Bearer ATX");
    assert.ok(store.data.has(TOKEN_KEY));
  } finally {
    await ep.close();
  }
});

test("device sign-in end to end against a mock authorization server, then sign-out revokes", async () => {
  let polls = 0;
  const auth: MockServer = await startServer((req, res) => {
    const f = Object.fromEntries(new URLSearchParams(req.body));
    switch (req.url) {
      case "/.well-known/oauth-protected-resource/mcp":
        return sendJson(res, 200, { authorization_servers: [auth.url], scopes_supported: ["openid"] });
      case "/.well-known/oauth-authorization-server":
        return sendJson(res, 200, {
          issuer: auth.url,
          token_endpoint: `${auth.url}/token`,
          device_authorization_endpoint: `${auth.url}/device`,
          revocation_endpoint: `${auth.url}/revoke`,
        });
      case "/device":
        return sendJson(res, 200, {
          device_code: "D",
          user_code: "WXYZ-1234",
          verification_uri: `${auth.url}/verify`,
          expires_in: 300,
          interval: 1,
        });
      case "/token":
        assert.equal(f.grant_type, "urn:ietf:params:oauth:grant-type:device_code");
        return ++polls < 3
          ? sendJson(res, 400, { error: "authorization_pending" })
          : sendJson(res, 200, { access_token: "AT", refresh_token: "RT", expires_in: 3600 });
      default:
        return sendJson(res, 200, {});
    }
  });
  try {
    const store = new MemoryStore();
    const m = new TokenManager({ store, config: config({ mcpUrl: `${auth.url}/mcp` }), sleep: async () => undefined });
    const session = await m.startSignIn();
    assert.equal(session.device.userCode, "WXYZ-1234");
    assert.equal(await m.isSignedIn(), false);
    await session.complete();
    assert.equal(store.tokens()!.accessToken, "AT");
    assert.equal(store.tokens()!.mcpUrl, `${auth.url}/mcp`);
    assert.equal(await m.getAuthorization(), "Bearer AT");

    await m.signOut();
    assert.equal(store.data.has(TOKEN_KEY), false);
    const revoke = auth.requests.find((r) => r.url === "/revoke")!;
    assert.deepEqual(Object.fromEntries(new URLSearchParams(revoke.body)), {
      token: "RT",
      client_id: "shipshape-mcp",
      token_type_hint: "refresh_token",
    });
  } finally {
    await auth.close();
  }
});

test("session: a 401 from the MCP endpoint refreshes the token and retries the call", async () => {
  let valid = "AT2";
  const mcp = await startMockMcp({
    token: () => valid,
    tools: { inbox: () => toolText({ needs_you: [], broken: [], parked: [], recent: [] }) },
  });
  const ep = await tokenEndpoint(() => ({
    status: 200,
    body: { access_token: "AT2", refresh_token: "RT2", expires_in: 3600 },
  }));
  try {
    const store = new MemoryStore();
    const url = `${mcp.url}/mcp`;
    // The stored token looks valid locally but the server has already rejected it.
    await store.set(
      TOKEN_KEY,
      JSON.stringify(tokens({ mcpUrl: url, tokenEndpoint: `${ep.url}/t`, expiresAt: Date.now() + 3_600_000 })),
    );
    const { client } = createSession({ store, config: config({ mcpUrl: url }) });
    const inbox = await client.inbox();
    assert.deepEqual(inbox.needs_you, []);
    assert.equal(ep.requests.length, 1);
    assert.equal(store.tokens()!.accessToken, "AT2");

    // Refresh impossible (spent): the call ends in McpAuthError and the store is cleared.
    valid = "something-else";
    const bad = await tokenEndpoint(() => ({ status: 400, body: { error: "invalid_grant" } }));
    try {
      await store.set(
        TOKEN_KEY,
        JSON.stringify(tokens({ mcpUrl: url, tokenEndpoint: `${bad.url}/t`, expiresAt: Date.now() + 3_600_000 })),
      );
      const second = createSession({ store, config: config({ mcpUrl: url }) });
      await assert.rejects(second.client.inbox(), McpAuthError);
      assert.equal(store.data.has(TOKEN_KEY), false);
    } finally {
      await bad.close();
    }
  } finally {
    await mcp.close();
    await ep.close();
  }
});
