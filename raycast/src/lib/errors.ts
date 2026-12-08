import { McpAuthError, McpHttpError, McpNetworkError, McpRpcError, McpToolError } from "./mcp-client.ts";
import { DeviceFlowError, OAuthError } from "./oauth.ts";

export type ErrorKind = "signed-out" | "offline" | "config" | "forbidden" | "oauth" | "error";

export interface ClassifiedError {
  kind: ErrorKind;
  title: string;
  description: string;
}

/** Thrown for unusable preferences (missing or malformed URLs, missing bearer token). */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** Turn anything a Shipshape call can throw into what an empty view should say. */
export function classifyError(error: unknown, mode: "oauth" | "bearer" = "oauth"): ClassifiedError {
  if (error instanceof ConfigError) {
    return { kind: "config", title: "Check the Extension Preferences", description: error.message };
  }
  if (error instanceof McpAuthError) {
    return mode === "bearer"
      ? {
          kind: "signed-out",
          title: "Token Rejected",
          description: "The server rejected the bearer token. Check it in the extension preferences.",
        }
      : { kind: "signed-out", title: "Signed Out", description: "Sign in to Shipshape to continue." };
  }
  if (error instanceof McpNetworkError) {
    return {
      kind: "offline",
      title: "Can't Reach Shipshape",
      description: error.message.replace(/^Could not reach the MCP server: /, ""),
    };
  }
  if (error instanceof McpHttpError) {
    if (error.status === 403) {
      return {
        kind: "forbidden",
        title: "Access Denied",
        description: "The server accepted your credentials but refused the request (403).",
      };
    }
    if (error.status === 404) {
      return {
        kind: "config",
        title: "MCP Endpoint Not Found",
        description: "The MCP URL answered 404. Check it in the extension preferences.",
      };
    }
    if (error.status >= 502 && error.status <= 504) {
      return {
        kind: "offline",
        title: "Shipshape Is Unavailable",
        description: `The server or its gateway answered ${error.status}.`,
      };
    }
    return { kind: "error", title: "Unexpected Response", description: error.message };
  }
  if (error instanceof OAuthError || error instanceof DeviceFlowError) {
    return { kind: "oauth", title: "Sign-In Problem", description: error.message };
  }
  if (error instanceof McpToolError || error instanceof McpRpcError) {
    return { kind: "error", title: "Shipshape Reported an Error", description: error.message };
  }
  return {
    kind: "error",
    title: "Something Went Wrong",
    description: error instanceof Error ? error.message : String(error),
  };
}
