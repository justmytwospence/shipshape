/**
 * OAuth for a protected MCP server, without a browser redirect: RFC 9728 protected-resource
 * metadata finds the authorization server, RFC 8414 / OpenID discovery finds its endpoints,
 * and the device authorization grant (RFC 8628) signs the user in. Refresh uses RFC 6749 §6.
 *
 * Nothing here knows about Raycast: storage and timing are injected so it can be tested.
 */

export class OAuthError extends Error {
  /** The OAuth `error` code when the server sent one (authorization_pending, invalid_grant, ...). */
  readonly code: string | undefined;
  readonly status: number | undefined;
  constructor(message: string, code?: string, status?: number) {
    super(message);
    this.name = "OAuthError";
    this.code = code;
    this.status = status;
  }
}

/** The device flow ended without tokens. */
export class DeviceFlowError extends Error {
  readonly reason: "expired" | "denied" | "aborted" | "failed";
  constructor(reason: "expired" | "denied" | "aborted" | "failed", message: string) {
    super(message);
    this.name = "DeviceFlowError";
    this.reason = reason;
  }
}

export interface AuthServerMetadata {
  issuer: string;
  tokenEndpoint: string;
  deviceAuthorizationEndpoint: string;
  revocationEndpoint?: string;
  scopesSupported?: string[];
}

export interface DiscoveryResult {
  resource: string;
  authorizationServer: string;
  scopesSupported: string[];
  server: AuthServerMetadata;
}

export interface DeviceAuthorization {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresIn: number;
  interval: number;
}

/** What is persisted. Never log it. */
export interface StoredTokens {
  accessToken: string;
  refreshToken?: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  clientId: string;
  scope?: string;
  issuer: string;
  /** The MCP URL the tokens were issued for; tokens are ignored when the preference changes. */
  mcpUrl: string;
}

export interface TokenResponse {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  scope?: string;
  tokenType?: string;
}

type FetchFn = typeof fetch;

const DEFAULT_TIMEOUT_MS = 15_000;

async function getJson(fetchFn: FetchFn, url: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchFn(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw new OAuthError(
      `Could not reach ${new URL(url).host}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new OAuthError(`${url} answered HTTP ${res.status}`, undefined, res.status);
  }
  try {
    return await res.json();
  } catch {
    throw new OAuthError(`${url} did not return JSON`);
  }
}

/** RFC 9728 §3.1: insert /.well-known/oauth-protected-resource between host and path. */
export function protectedResourceMetadataUrls(mcpUrl: string): string[] {
  const u = new URL(mcpUrl);
  const path = u.pathname.replace(/\/+$/, "");
  const base = `${u.origin}/.well-known/oauth-protected-resource`;
  return path ? [`${base}${path}`, base] : [base];
}

/** RFC 8414 §3.1 and OpenID Connect Discovery, in the order clients try them. */
export function authServerMetadataUrls(issuer: string): string[] {
  const u = new URL(issuer);
  const path = u.pathname.replace(/\/+$/, "");
  const urls = [`${u.origin}/.well-known/oauth-authorization-server${path}`];
  urls.push(`${u.origin}${path}/.well-known/openid-configuration`);
  if (path) urls.push(`${u.origin}/.well-known/openid-configuration${path}`);
  return urls;
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

function parseAuthServerMetadata(issuer: string, body: unknown): AuthServerMetadata {
  const o = (body ?? {}) as Record<string, unknown>;
  const tokenEndpoint = asString(o.token_endpoint);
  const device = asString(o.device_authorization_endpoint);
  if (!tokenEndpoint) throw new OAuthError("The authorization server metadata has no token endpoint.");
  if (!device) {
    throw new OAuthError(
      "The authorization server does not offer the device authorization grant. Switch Authentication to Bearer token.",
      "device_flow_unsupported",
    );
  }
  return {
    issuer: asString(o.issuer) ?? issuer,
    tokenEndpoint,
    deviceAuthorizationEndpoint: device,
    revocationEndpoint: asString(o.revocation_endpoint),
    scopesSupported: Array.isArray(o.scopes_supported)
      ? o.scopes_supported.filter((s): s is string => typeof s === "string")
      : undefined,
  };
}

export async function discoverAuthServer(issuer: string, fetchFn: FetchFn = fetch): Promise<AuthServerMetadata> {
  let lastError: unknown;
  for (const url of authServerMetadataUrls(issuer)) {
    try {
      return parseAuthServerMetadata(issuer, await getJson(fetchFn, url));
    } catch (error) {
      // A server that answers but lacks the device endpoint is final; only transport and 404 fall through.
      if (error instanceof OAuthError && error.code === "device_flow_unsupported") throw error;
      lastError = error;
    }
  }
  throw new OAuthError(
    `Could not discover the authorization server at ${issuer}: ${lastError instanceof Error ? lastError.message : "no metadata"}`,
  );
}

/** Discover the authorization server of an MCP endpoint from its RFC 9728 metadata. */
export async function discover(mcpUrl: string, fetchFn: FetchFn = fetch): Promise<DiscoveryResult> {
  let metadata: Record<string, unknown> | undefined;
  let lastError: unknown;
  for (const url of protectedResourceMetadataUrls(mcpUrl)) {
    try {
      metadata = (await getJson(fetchFn, url)) as Record<string, unknown>;
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!metadata) {
    throw new OAuthError(
      `This MCP server does not publish OAuth metadata (${lastError instanceof Error ? lastError.message : "unreachable"}). Use Bearer token authentication.`,
    );
  }
  const servers = Array.isArray(metadata.authorization_servers) ? metadata.authorization_servers : [];
  const authorizationServer = servers.find((s): s is string => typeof s === "string");
  if (!authorizationServer) throw new OAuthError("The MCP server's metadata names no authorization server.");
  const server = await discoverAuthServer(authorizationServer, fetchFn);
  return {
    resource: asString(metadata.resource) ?? mcpUrl,
    authorizationServer,
    scopesSupported: Array.isArray(metadata.scopes_supported)
      ? metadata.scopes_supported.filter((s): s is string => typeof s === "string")
      : [],
    server,
  };
}

async function postForm(
  fetchFn: FetchFn,
  url: string,
  params: Record<string, string>,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<{ status: number; body: Record<string, unknown> }> {
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new OAuthError(
      `Could not reach ${new URL(url).host}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await res.json();
    if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
  } catch {
    body = {};
  }
  return { status: res.status, body };
}

function oauthErrorFrom(status: number, body: Record<string, unknown>): OAuthError {
  const code = asString(body.error);
  const description = asString(body.error_description);
  return new OAuthError(description ?? code ?? `Token endpoint answered HTTP ${status}`, code, status);
}

export async function requestDeviceAuthorization(
  server: Pick<AuthServerMetadata, "deviceAuthorizationEndpoint">,
  params: { clientId: string; scope?: string },
  fetchFn: FetchFn = fetch,
): Promise<DeviceAuthorization> {
  const form: Record<string, string> = { client_id: params.clientId };
  if (params.scope) form.scope = params.scope;
  const { status, body } = await postForm(fetchFn, server.deviceAuthorizationEndpoint, form);
  if (status < 200 || status >= 300) throw oauthErrorFrom(status, body);
  const deviceCode = asString(body.device_code);
  const userCode = asString(body.user_code);
  const verificationUri = asString(body.verification_uri) ?? asString(body.verification_url);
  if (!deviceCode || !userCode || !verificationUri) {
    throw new OAuthError("The device authorization response was missing required fields.");
  }
  const expiresIn = typeof body.expires_in === "number" ? body.expires_in : 600;
  const interval = typeof body.interval === "number" && body.interval > 0 ? body.interval : 5;
  return {
    deviceCode,
    userCode,
    verificationUri,
    verificationUriComplete: asString(body.verification_uri_complete),
    expiresIn,
    interval,
  };
}

function parseTokenResponse(body: Record<string, unknown>): TokenResponse {
  const accessToken = asString(body.access_token);
  if (!accessToken) throw new OAuthError("The token response had no access token.");
  return {
    accessToken,
    refreshToken: asString(body.refresh_token),
    expiresIn: typeof body.expires_in === "number" ? body.expires_in : undefined,
    scope: asString(body.scope),
    tokenType: asString(body.token_type),
  };
}

export interface PollOptions {
  tokenEndpoint: string;
  clientId: string;
  device: DeviceAuthorization;
  fetch?: FetchFn;
  /** Resolves after ms; rejects with an AbortError-like when the signal fires. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
  /** Called after each pending/slow_down poll (for UI countdowns). */
  onPoll?: (state: { intervalSeconds: number; attempt: number }) => void;
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DeviceFlowError("aborted", "Sign-in was cancelled."));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DeviceFlowError("aborted", "Sign-in was cancelled."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Poll the token endpoint per RFC 8628 §3.5: wait `interval` between requests, add five seconds on
 * slow_down, keep going on authorization_pending, stop on expired_token, access_denied or the
 * device code's own lifetime.
 */
export async function pollDeviceToken(opts: PollOptions): Promise<TokenResponse> {
  const fetchFn = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? Date.now;
  const deadline = now() + opts.device.expiresIn * 1000;
  let interval = opts.device.interval;
  let attempt = 0;
  for (;;) {
    await sleep(interval * 1000, opts.signal);
    if (opts.signal?.aborted) throw new DeviceFlowError("aborted", "Sign-in was cancelled.");
    if (now() >= deadline) throw new DeviceFlowError("expired", "The sign-in code expired. Start again.");
    attempt += 1;
    const { status, body } = await postForm(fetchFn, opts.tokenEndpoint, {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: opts.device.deviceCode,
      client_id: opts.clientId,
    });
    if (status >= 200 && status < 300 && body.access_token) return parseTokenResponse(body);
    const code = asString(body.error);
    if (code === "authorization_pending") {
      opts.onPoll?.({ intervalSeconds: interval, attempt });
      continue;
    }
    if (code === "slow_down") {
      interval += 5;
      opts.onPoll?.({ intervalSeconds: interval, attempt });
      continue;
    }
    if (code === "expired_token") throw new DeviceFlowError("expired", "The sign-in code expired. Start again.");
    if (code === "access_denied") throw new DeviceFlowError("denied", "Sign-in was denied.");
    const err = oauthErrorFrom(status, body);
    throw new DeviceFlowError("failed", err.message);
  }
}

export async function refreshTokens(
  stored: Pick<StoredTokens, "tokenEndpoint" | "clientId" | "refreshToken" | "scope">,
  fetchFn: FetchFn = fetch,
): Promise<TokenResponse> {
  if (!stored.refreshToken) throw new OAuthError("No refresh token.", "invalid_grant");
  const form: Record<string, string> = {
    grant_type: "refresh_token",
    refresh_token: stored.refreshToken,
    client_id: stored.clientId,
  };
  const { status, body } = await postForm(fetchFn, stored.tokenEndpoint, form);
  if (status < 200 || status >= 300) throw oauthErrorFrom(status, body);
  return parseTokenResponse(body);
}

export async function revokeToken(
  endpoint: string,
  params: { token: string; clientId: string; hint: "refresh_token" | "access_token" },
  fetchFn: FetchFn = fetch,
): Promise<void> {
  try {
    await postForm(
      fetchFn,
      endpoint,
      { token: params.token, client_id: params.clientId, token_type_hint: params.hint },
      5000,
    );
  } catch {
    // Revocation is best effort: signing out must always clear local state.
  }
}

export function tokensFromResponse(
  response: TokenResponse,
  context: Pick<StoredTokens, "tokenEndpoint" | "revocationEndpoint" | "clientId" | "issuer" | "mcpUrl" | "scope">,
  now: number,
  previous?: StoredTokens,
): StoredTokens {
  return {
    accessToken: response.accessToken,
    // A refresh response may omit the refresh token: keep the one we had.
    refreshToken: response.refreshToken ?? previous?.refreshToken,
    expiresAt: now + (response.expiresIn ?? 3600) * 1000,
    tokenEndpoint: context.tokenEndpoint,
    revocationEndpoint: context.revocationEndpoint,
    clientId: context.clientId,
    scope: response.scope ?? context.scope,
    issuer: context.issuer,
    mcpUrl: context.mcpUrl,
  };
}

/** Where the Sign In view sends the user: the complete URL when the server gave one. */
export function verificationTarget(device: DeviceAuthorization): string {
  return device.verificationUriComplete ?? device.verificationUri;
}
