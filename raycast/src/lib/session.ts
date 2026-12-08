import { McpClient } from "./mcp-client.ts";
import { ShipshapeClient } from "./shipshape.ts";
import { TokenManager, type AuthConfig, type KeyValueStore } from "./token-manager.ts";

export interface SessionOptions {
  config: AuthConfig;
  store: KeyValueStore;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

export interface Session {
  client: ShipshapeClient;
  auth: TokenManager;
}

/** Wire a Shipshape client to a token manager: the token is fetched per request and refreshed on 401. */
export function createSession(opts: SessionOptions): Session {
  const auth = new TokenManager({ store: opts.store, config: opts.config, fetch: opts.fetch, now: opts.now });
  const mcp = new McpClient({
    url: opts.config.mcpUrl,
    getAuthorization: () => auth.getAuthorization(),
    onUnauthorized: () => auth.handleUnauthorized(),
    fetch: opts.fetch,
    timeoutMs: opts.timeoutMs,
  });
  return { client: new ShipshapeClient(mcp), auth };
}

/** Trim and validate a user-entered URL; returns an https/http URL without a trailing slash on the path. */
export function normalizeUrl(input: string): string {
  const trimmed = input.trim();
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw new Error(`"${trimmed}" is not a valid URL.`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("URLs must start with https:// or http://.");
  return u.toString().replace(/\/+$/, "");
}
