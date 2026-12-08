import assert from "node:assert/strict";
import { test } from "node:test";
import {
  authServerMetadataUrls,
  DeviceFlowError,
  discover,
  OAuthError,
  pollDeviceToken,
  protectedResourceMetadataUrls,
  refreshTokens,
  requestDeviceAuthorization,
  tokensFromResponse,
  verificationTarget,
} from "../src/lib/oauth.ts";
import { sendJson, startServer, type MockServer } from "./mock-server.ts";

function form(body: string): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(body));
}

test("metadata URLs follow RFC 9728 and RFC 8414 path insertion", () => {
  assert.deepEqual(protectedResourceMetadataUrls("https://s.example.com/mcp"), [
    "https://s.example.com/.well-known/oauth-protected-resource/mcp",
    "https://s.example.com/.well-known/oauth-protected-resource",
  ]);
  assert.deepEqual(protectedResourceMetadataUrls("https://s.example.com"), [
    "https://s.example.com/.well-known/oauth-protected-resource",
  ]);
  assert.deepEqual(authServerMetadataUrls("https://auth.example.com"), [
    "https://auth.example.com/.well-known/oauth-authorization-server",
    "https://auth.example.com/.well-known/openid-configuration",
  ]);
  assert.deepEqual(authServerMetadataUrls("https://auth.example.com/tenant1"), [
    "https://auth.example.com/.well-known/oauth-authorization-server/tenant1",
    "https://auth.example.com/tenant1/.well-known/openid-configuration",
    "https://auth.example.com/.well-known/openid-configuration/tenant1",
  ]);
});

async function discoveryServer(opts: { device?: boolean; oidcOnly?: boolean } = {}): Promise<MockServer> {
  const server: MockServer = await startServer((req, res) => {
    if (req.url === "/.well-known/oauth-protected-resource/mcp") {
      return sendJson(res, 200, {
        resource: `${server.url}/mcp`,
        authorization_servers: [server.url],
        scopes_supported: ["openid", "profile", "offline_access"],
      });
    }
    const meta = {
      issuer: server.url,
      token_endpoint: `${server.url}/token`,
      revocation_endpoint: `${server.url}/revoke`,
      ...(opts.device === false ? {} : { device_authorization_endpoint: `${server.url}/device` }),
    };
    if (req.url === "/.well-known/openid-configuration") return sendJson(res, 200, meta);
    if (req.url === "/.well-known/oauth-authorization-server" && !opts.oidcOnly) return sendJson(res, 200, meta);
    return sendJson(res, 404, {});
  });
  return server;
}

test("discover resolves the authorization server from protected-resource metadata", async () => {
  const server = await discoveryServer();
  try {
    const d = await discover(`${server.url}/mcp`);
    assert.equal(d.authorizationServer, server.url);
    assert.equal(d.server.tokenEndpoint, `${server.url}/token`);
    assert.equal(d.server.deviceAuthorizationEndpoint, `${server.url}/device`);
    assert.equal(d.server.revocationEndpoint, `${server.url}/revoke`);
    assert.deepEqual(d.scopesSupported, ["openid", "profile", "offline_access"]);
  } finally {
    await server.close();
  }
});

test("discover falls back to OpenID configuration when RFC 8414 metadata is absent", async () => {
  const server = await discoveryServer({ oidcOnly: true });
  try {
    const d = await discover(`${server.url}/mcp`);
    assert.equal(d.server.tokenEndpoint, `${server.url}/token`);
  } finally {
    await server.close();
  }
});

test("discover explains a server without device flow, and a resource without metadata", async () => {
  const noDevice = await discoveryServer({ device: false });
  try {
    await assert.rejects(
      discover(`${noDevice.url}/mcp`),
      (e: unknown) => e instanceof OAuthError && e.code === "device_flow_unsupported",
    );
  } finally {
    await noDevice.close();
  }
  const none = await startServer((_req, res) => sendJson(res, 404, {}));
  try {
    await assert.rejects(discover(`${none.url}/mcp`), /does not publish OAuth metadata/);
  } finally {
    await none.close();
  }
});

test("requestDeviceAuthorization posts client_id and scope and parses the response", async () => {
  const server = await startServer((_req, res) =>
    sendJson(res, 200, {
      device_code: "DEV",
      user_code: "ABCD-EFGH",
      verification_uri: "https://auth.example.com/device",
      verification_uri_complete: "https://auth.example.com/device?user_code=ABCD-EFGH",
      expires_in: 600,
      interval: 5,
    }),
  );
  try {
    const d = await requestDeviceAuthorization(
      { deviceAuthorizationEndpoint: `${server.url}/device` },
      { clientId: "shipshape-mcp", scope: "openid offline_access" },
    );
    assert.equal(d.userCode, "ABCD-EFGH");
    assert.equal(verificationTarget(d), "https://auth.example.com/device?user_code=ABCD-EFGH");
    assert.deepEqual(form(server.requests[0]!.body), { client_id: "shipshape-mcp", scope: "openid offline_access" });
    assert.equal(server.requests[0]!.headers["content-type"], "application/x-www-form-urlencoded");
  } finally {
    await server.close();
  }
});

test("requestDeviceAuthorization reports OAuth errors", async () => {
  const server = await startServer((_req, res) =>
    sendJson(res, 400, { error: "invalid_client", error_description: "unknown client" }),
  );
  try {
    await assert.rejects(
      requestDeviceAuthorization({ deviceAuthorizationEndpoint: `${server.url}/d` }, { clientId: "x" }),
      (e: unknown) => e instanceof OAuthError && e.code === "invalid_client" && /unknown client/.test(e.message),
    );
  } finally {
    await server.close();
  }
});

const device = { deviceCode: "DEV", userCode: "U", verificationUri: "https://x/device", expiresIn: 600, interval: 5 };

function scriptedTokenServer(script: Array<{ status: number; body: unknown }>) {
  let i = 0;
  return startServer((_req, res) => {
    const step = script[Math.min(i++, script.length - 1)]!;
    sendJson(res, step.status, step.body);
  });
}

test("pollDeviceToken waits through authorization_pending and slow_down, then returns tokens", async () => {
  const server = await scriptedTokenServer([
    { status: 400, body: { error: "authorization_pending" } },
    { status: 400, body: { error: "slow_down" } },
    { status: 400, body: { error: "authorization_pending" } },
    {
      status: 200,
      body: { access_token: "AT", refresh_token: "RT", expires_in: 3600, token_type: "bearer", scope: "openid" },
    },
  ]);
  try {
    const sleeps: number[] = [];
    const polls: number[] = [];
    const tokens = await pollDeviceToken({
      tokenEndpoint: `${server.url}/token`,
      clientId: "c",
      device,
      sleep: async (ms) => void sleeps.push(ms),
      onPoll: (s) => polls.push(s.intervalSeconds),
    });
    assert.equal(tokens.accessToken, "AT");
    assert.equal(tokens.refreshToken, "RT");
    assert.equal(tokens.expiresIn, 3600);
    // 5s twice, then +5s from the slow_down onwards.
    assert.deepEqual(sleeps, [5000, 5000, 10000, 10000]);
    assert.deepEqual(polls, [5, 10, 10]);
    const sent = form(server.requests[0]!.body);
    assert.equal(sent.grant_type, "urn:ietf:params:oauth:grant-type:device_code");
    assert.equal(sent.device_code, "DEV");
    assert.equal(sent.client_id, "c");
  } finally {
    await server.close();
  }
});

test("pollDeviceToken maps expired_token, access_denied and other errors", async () => {
  for (const [error, reason] of [
    ["expired_token", "expired"],
    ["access_denied", "denied"],
    ["invalid_client", "failed"],
  ] as const) {
    const server = await scriptedTokenServer([{ status: 400, body: { error } }]);
    try {
      await assert.rejects(
        pollDeviceToken({ tokenEndpoint: `${server.url}/t`, clientId: "c", device, sleep: async () => undefined }),
        (e: unknown) => e instanceof DeviceFlowError && e.reason === reason,
      );
    } finally {
      await server.close();
    }
  }
});

test("pollDeviceToken stops when the device code's lifetime passes and when aborted", async () => {
  const server = await scriptedTokenServer([{ status: 400, body: { error: "authorization_pending" } }]);
  try {
    let t = 0;
    await assert.rejects(
      pollDeviceToken({
        tokenEndpoint: `${server.url}/t`,
        clientId: "c",
        device: { ...device, expiresIn: 12 },
        now: () => t,
        sleep: async (ms) => void (t += ms),
      }),
      (e: unknown) => e instanceof DeviceFlowError && e.reason === "expired",
    );
    const controller = new AbortController();
    await assert.rejects(
      pollDeviceToken({
        tokenEndpoint: `${server.url}/t`,
        clientId: "c",
        device,
        signal: controller.signal,
        sleep: async () => controller.abort(),
      }),
      (e: unknown) => e instanceof DeviceFlowError && e.reason === "aborted",
    );
  } finally {
    await server.close();
  }
});

test("refreshTokens sends the refresh grant and surfaces invalid_grant", async () => {
  const ok = await scriptedTokenServer([{ status: 200, body: { access_token: "AT2", expires_in: 100 } }]);
  try {
    const t = await refreshTokens({ tokenEndpoint: `${ok.url}/t`, clientId: "c", refreshToken: "RT" });
    assert.equal(t.accessToken, "AT2");
    assert.deepEqual(form(ok.requests[0]!.body), { grant_type: "refresh_token", refresh_token: "RT", client_id: "c" });
  } finally {
    await ok.close();
  }
  const bad = await scriptedTokenServer([{ status: 400, body: { error: "invalid_grant" } }]);
  try {
    await assert.rejects(
      refreshTokens({ tokenEndpoint: `${bad.url}/t`, clientId: "c", refreshToken: "RT" }),
      (e: unknown) => e instanceof OAuthError && e.code === "invalid_grant",
    );
  } finally {
    await bad.close();
  }
});

test("tokensFromResponse keeps the previous refresh token when the response omits one", () => {
  const ctx = { tokenEndpoint: "t", clientId: "c", issuer: "i", mcpUrl: "u", scope: "s" };
  const prev = tokensFromResponse({ accessToken: "a", refreshToken: "r", expiresIn: 60 }, ctx, 1000);
  assert.equal(prev.expiresAt, 61_000);
  const next = tokensFromResponse({ accessToken: "b" }, ctx, 2000, prev);
  assert.equal(next.refreshToken, "r");
  assert.equal(next.expiresAt, 2000 + 3600_000);
});
