import {
  discover,
  DeviceFlowError,
  OAuthError,
  pollDeviceToken,
  refreshTokens,
  requestDeviceAuthorization,
  revokeToken,
  tokensFromResponse,
  type DeviceAuthorization,
  type DiscoveryResult,
  type PollOptions,
  type StoredTokens,
} from "./oauth.ts";

export interface KeyValueStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface AuthConfig {
  mode: "oauth" | "bearer";
  mcpUrl: string;
  /** Static token for bearer mode. */
  token?: string;
  clientId: string;
  scope: string;
}

export const TOKEN_KEY = "shipshape.oauth.tokens";
/** Refresh this long before the access token expires. */
export const REFRESH_SKEW_MS = 60_000;

export interface TokenManagerOptions {
  store: KeyValueStore;
  config: AuthConfig;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: PollOptions["sleep"];
}

export interface SignInSession {
  device: DeviceAuthorization;
  discovery: DiscoveryResult;
  /** Poll until the user approves. Rejects with DeviceFlowError (expired, denied, aborted, failed). */
  complete(signal?: AbortSignal, onPoll?: PollOptions["onPoll"]): Promise<void>;
}

export class TokenManager {
  private readonly store: KeyValueStore;
  private readonly config: AuthConfig;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: PollOptions["sleep"];
  private refreshing: Promise<StoredTokens | undefined> | null = null;

  constructor(opts: TokenManagerOptions) {
    this.store = opts.store;
    this.config = opts.config;
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep;
  }

  get mode(): "oauth" | "bearer" {
    return this.config.mode;
  }

  /** Stored tokens that belong to the configured MCP URL and client; others count as signed out. */
  async load(): Promise<StoredTokens | undefined> {
    const raw = await this.store.get(TOKEN_KEY);
    if (!raw) return undefined;
    try {
      const t = JSON.parse(raw) as StoredTokens;
      if (!t.accessToken || t.mcpUrl !== this.config.mcpUrl || t.clientId !== this.config.clientId) return undefined;
      return t;
    } catch {
      return undefined;
    }
  }

  async isSignedIn(): Promise<boolean> {
    if (this.config.mode === "bearer") return !!this.config.token;
    const t = await this.load();
    return !!t && (t.expiresAt > this.now() || !!t.refreshToken);
  }

  /** The Authorization header value, refreshing an expiring OAuth token first. */
  async getAuthorization(): Promise<string | undefined> {
    if (this.config.mode === "bearer") return this.config.token ? `Bearer ${this.config.token}` : undefined;
    const t = await this.load();
    if (!t) return undefined;
    if (t.expiresAt - REFRESH_SKEW_MS > this.now()) return `Bearer ${t.accessToken}`;
    if (!t.refreshToken) return t.expiresAt > this.now() ? `Bearer ${t.accessToken}` : undefined;
    try {
      const fresh = await this.refresh(t);
      return fresh ? `Bearer ${fresh.accessToken}` : undefined;
    } catch (error) {
      // A transient failure with a token that still works is not worth failing the call for.
      if (t.expiresAt > this.now()) return `Bearer ${t.accessToken}`;
      throw error;
    }
  }

  /** Called on a 401: force a refresh once. True when a different token is now available. */
  async handleUnauthorized(): Promise<boolean> {
    if (this.config.mode === "bearer") return false;
    const t = await this.load();
    if (!t?.refreshToken) return false;
    const fresh = await this.refresh(t, true);
    return !!fresh && fresh.accessToken !== t.accessToken;
  }

  private refresh(current: StoredTokens, force = false): Promise<StoredTokens | undefined> {
    if (!this.refreshing) {
      this.refreshing = this.doRefresh(current, force).finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  private async doRefresh(current: StoredTokens, force: boolean): Promise<StoredTokens | undefined> {
    // Another Raycast command may have refreshed already (refresh tokens can rotate): use theirs.
    const latest = await this.load();
    if (
      latest &&
      latest.accessToken !== current.accessToken &&
      (force || latest.expiresAt - REFRESH_SKEW_MS > this.now())
    ) {
      return latest;
    }
    const base = latest ?? current;
    try {
      const response = await refreshTokens(base, this.fetchFn);
      const next = tokensFromResponse(response, base, this.now(), base);
      await this.store.set(TOKEN_KEY, JSON.stringify(next));
      return next;
    } catch (error) {
      if (error instanceof OAuthError && (error.code === "invalid_grant" || error.code === "invalid_client")) {
        // The refresh token is spent or revoked. Check once more for a concurrent refresh before signing out.
        const again = await this.load();
        if (again && again.accessToken !== base.accessToken && again.expiresAt > this.now()) return again;
        await this.store.remove(TOKEN_KEY);
        return undefined;
      }
      throw error;
    }
  }

  /** Discover the server and request a device code. The caller shows it and awaits `complete`. */
  async startSignIn(): Promise<SignInSession> {
    if (this.config.mode !== "oauth") throw new OAuthError("Bearer token authentication does not use sign-in.");
    const discovery = await discover(this.config.mcpUrl, this.fetchFn);
    const scope = this.config.scope || discovery.scopesSupported.join(" ");
    const device = await requestDeviceAuthorization(
      discovery.server,
      { clientId: this.config.clientId, scope: scope || undefined },
      this.fetchFn,
    );
    const complete = async (signal?: AbortSignal, onPoll?: PollOptions["onPoll"]) => {
      const response = await pollDeviceToken({
        tokenEndpoint: discovery.server.tokenEndpoint,
        clientId: this.config.clientId,
        device,
        fetch: this.fetchFn,
        sleep: this.sleep,
        now: this.now,
        signal,
        onPoll,
      });
      const tokens = tokensFromResponse(
        response,
        {
          tokenEndpoint: discovery.server.tokenEndpoint,
          revocationEndpoint: discovery.server.revocationEndpoint,
          clientId: this.config.clientId,
          issuer: discovery.server.issuer,
          mcpUrl: this.config.mcpUrl,
          scope,
        },
        this.now(),
      );
      await this.store.set(TOKEN_KEY, JSON.stringify(tokens));
    };
    return { device, discovery, complete };
  }

  /** Clear stored tokens, revoking the refresh token at the server first when it supports that. */
  async signOut(): Promise<void> {
    const t = await this.load();
    await this.store.remove(TOKEN_KEY);
    if (t?.revocationEndpoint && (t.refreshToken || t.accessToken)) {
      await revokeToken(
        t.revocationEndpoint,
        {
          token: t.refreshToken ?? t.accessToken,
          clientId: t.clientId,
          hint: t.refreshToken ? "refresh_token" : "access_token",
        },
        this.fetchFn,
      );
    }
  }
}

export { DeviceFlowError };
