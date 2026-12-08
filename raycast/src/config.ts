import { getPreferenceValues, LocalStorage } from "@raycast/api";
import { ConfigError } from "./lib/errors.ts";
import { createSession, normalizeUrl, type Session } from "./lib/session.ts";
import type { AuthConfig, KeyValueStore } from "./lib/token-manager.ts";

export interface ShipshapeConfig {
  auth: AuthConfig;
  dashboardUrl: string;
}

const store: KeyValueStore = {
  get: async (key) => (await LocalStorage.getItem<string>(key)) ?? undefined,
  set: (key, value) => LocalStorage.setItem(key, value),
  remove: (key) => LocalStorage.removeItem(key),
};

export function loadConfig(): ShipshapeConfig {
  const prefs = getPreferenceValues<Preferences>();
  let mcpUrl: string;
  let dashboardUrl: string;
  try {
    mcpUrl = normalizeUrl(prefs.mcpUrl ?? "");
  } catch (error) {
    throw new ConfigError(`MCP URL: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    dashboardUrl = normalizeUrl(prefs.dashboardUrl ?? "");
  } catch (error) {
    throw new ConfigError(`Dashboard URL: ${error instanceof Error ? error.message : String(error)}`);
  }
  const mode = prefs.authMode === "bearer" ? "bearer" : "oauth";
  const token = prefs.token?.trim();
  if (mode === "bearer" && !token)
    throw new ConfigError("Authentication is set to Bearer token, but no token is configured.");
  return {
    dashboardUrl,
    auth: {
      mode,
      mcpUrl,
      token,
      clientId: prefs.oauthClientId?.trim() || "shipshape-mcp",
      scope: prefs.oauthScope?.trim() || "openid profile offline_access",
    },
  };
}

let cached: { key: string; session: Session } | undefined;

/** One session (and so one MCP initialize) per command run; rebuilt if the preferences change. */
export function getSession(): Session {
  const { auth } = loadConfig();
  const key = JSON.stringify(auth);
  if (!cached || cached.key !== key) cached = { key, session: createSession({ config: auth, store }) };
  return cached.session;
}

export function getDashboardUrl(): string {
  return loadConfig().dashboardUrl;
}

export function authMode(): "oauth" | "bearer" {
  try {
    return loadConfig().auth.mode;
  } catch {
    return "oauth";
  }
}
