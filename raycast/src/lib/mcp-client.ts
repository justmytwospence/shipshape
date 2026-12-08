import { SseParser } from "./sse.ts";

/** Latest revision the Shipshape server advertises (its protected-resource metadata says 2025-06-18). */
export const PROTOCOL_VERSION = "2025-06-18";

export class McpNetworkError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "McpNetworkError";
  }
}

/** 401 from the endpoint: no, expired or rejected credentials. */
export class McpAuthError extends Error {
  readonly status = 401;
  readonly resourceMetadata: string | undefined;
  constructor(message: string, resourceMetadata?: string) {
    super(message);
    this.name = "McpAuthError";
    this.resourceMetadata = resourceMetadata;
  }
}

export class McpHttpError extends Error {
  readonly status: number;
  readonly body: string;
  constructor(status: number, body: string) {
    super(`HTTP ${status}${body ? `: ${body.slice(0, 300)}` : ""}`);
    this.name = "McpHttpError";
    this.status = status;
    this.body = body;
  }
}

/** A JSON-RPC error response (protocol level, not a tool failure). */
export class McpRpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "McpRpcError";
    this.code = code;
    this.data = data;
  }
}

export interface ToolResult {
  isError: boolean;
  /** The first text content item, as sent. */
  text: string;
  /** The text parsed as JSON, else structuredContent (with the {data} wrapper removed), else the text. */
  data: unknown;
}

/** A tool that reported isError: true. `data` carries the parsed body (for example {error} or {ok:false,message}). */
export class McpToolError extends Error {
  readonly result: ToolResult;
  constructor(message: string, result: ToolResult) {
    super(message);
    this.name = "McpToolError";
    this.result = result;
  }
}

export interface McpClientOptions {
  url: string;
  /** Value for the Authorization header, evaluated per request. */
  getAuthorization?: () => Promise<string | undefined> | string | undefined;
  /** Called after a 401. Return true when credentials changed and the request should be retried once. */
  onUnauthorized?: () => Promise<boolean> | boolean;
  fetch?: typeof fetch;
  timeoutMs?: number;
  clientInfo?: { name: string; version: string };
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** First sentence-ish message out of a tool error body. */
export function toolErrorMessage(result: ToolResult): string {
  const d = result.data;
  if (d && typeof d === "object") {
    const o = d as Record<string, unknown>;
    if (typeof o.error === "string") return o.error;
    if (typeof o.message === "string") return o.message;
  }
  return result.text || "The tool reported an error.";
}

export function parseToolResult(raw: unknown): ToolResult {
  const r = (raw ?? {}) as {
    content?: { type?: string; text?: string }[];
    structuredContent?: unknown;
    isError?: boolean;
  };
  const textItem = Array.isArray(r.content)
    ? r.content.find((c) => c?.type === "text" && typeof c.text === "string")
    : undefined;
  const text = textItem?.text ?? "";
  let data: unknown = text;
  let parsed = false;
  if (text) {
    try {
      data = JSON.parse(text);
      parsed = true;
    } catch {
      parsed = false;
    }
  }
  if (!parsed && r.structuredContent !== undefined) {
    const sc = r.structuredContent as Record<string, unknown> | null;
    const keys = sc && typeof sc === "object" ? Object.keys(sc) : [];
    data = keys.length === 1 && keys[0] === "data" ? sc!.data : sc;
  }
  return { isError: r.isError === true, text, data };
}

function parseWwwAuthenticate(header: string | null): string | undefined {
  if (!header) return undefined;
  const m = /resource_metadata="([^"]+)"/i.exec(header);
  return m?.[1];
}

/**
 * A small Streamable HTTP MCP client: initialize, notifications/initialized, session id and
 * protocol version headers, JSON and SSE responses, and tools/call. It does exactly what the
 * extension needs and carries no dependencies, so it bundles cleanly under Raycast.
 */
export class McpClient {
  private readonly opts: McpClientOptions;
  private readonly fetchFn: typeof fetch;
  private sessionId: string | undefined;
  private protocolVersion: string | undefined;
  private initializing: Promise<void> | null = null;
  private nextId = 1;

  constructor(opts: McpClientOptions) {
    this.opts = opts;
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
  }

  get session(): string | undefined {
    return this.sessionId;
  }

  async initialize(): Promise<void> {
    if (this.protocolVersion) return;
    if (!this.initializing) {
      this.initializing = this.doInitialize().finally(() => {
        this.initializing = null;
      });
    }
    return this.initializing;
  }

  private async doInitialize(): Promise<void> {
    const info = this.opts.clientInfo ?? { name: "raycast-shipshape", version: "1.0.0" };
    const result = (await this.request(
      "initialize",
      { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: info },
      { skipInit: true },
    )) as { protocolVersion?: string } | undefined;
    this.protocolVersion = result?.protocolVersion ?? PROTOCOL_VERSION;
    await this.notify("notifications/initialized", undefined, { skipInit: true });
  }

  async listTools(): Promise<{ name: string; description?: string }[]> {
    const result = (await this.request("tools/list", {})) as { tools?: { name: string; description?: string }[] };
    return result?.tools ?? [];
  }

  /** Call a tool and return its result without interpreting isError. */
  async callTool(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    const raw = await this.request("tools/call", { name, arguments: args });
    return parseToolResult(raw);
  }

  /** Call a tool and return its parsed data; throws McpToolError when the tool reports isError. */
  async callToolData<T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const result = await this.callTool(name, args);
    if (result.isError) throw new McpToolError(toolErrorMessage(result), result);
    return result.data as T;
  }

  /** End the session (best effort) so a stateful server can release it. */
  async close(): Promise<void> {
    if (!this.sessionId) return;
    try {
      await this.fetchFn(this.opts.url, {
        method: "DELETE",
        headers: await this.headers(),
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      // Closing is a courtesy.
    } finally {
      this.sessionId = undefined;
      this.protocolVersion = undefined;
    }
  }

  private async headers(extra?: Record<string, string>): Promise<Record<string, string>> {
    const h: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...extra,
    };
    const auth = await this.opts.getAuthorization?.();
    if (auth) h.authorization = auth;
    if (this.sessionId) h["mcp-session-id"] = this.sessionId;
    if (this.protocolVersion) h["mcp-protocol-version"] = this.protocolVersion;
    return h;
  }

  private async request(method: string, params: unknown, opts: { skipInit?: boolean } = {}): Promise<unknown> {
    if (!opts.skipInit) await this.initialize();
    const id = this.nextId++;
    const message = { jsonrpc: "2.0", id, method, params };
    let reinitialised = false;
    let refreshed = false;
    for (;;) {
      const res = await this.send(message);
      if (res.status === 401) {
        const meta = parseWwwAuthenticate(res.headers.get("www-authenticate"));
        await res.body?.cancel().catch(() => undefined);
        if (!refreshed && this.opts.onUnauthorized && (await this.opts.onUnauthorized())) {
          refreshed = true;
          continue;
        }
        throw new McpAuthError("Not signed in, or the credentials were rejected.", meta);
      }
      if (res.status === 404 && this.sessionId && !opts.skipInit && !reinitialised) {
        // The server dropped our session: start a new one once.
        await res.body?.cancel().catch(() => undefined);
        reinitialised = true;
        this.sessionId = undefined;
        this.protocolVersion = undefined;
        await this.initialize();
        continue;
      }
      if (!res.ok) throw new McpHttpError(res.status, await safeText(res));
      const sid = res.headers.get("mcp-session-id");
      if (sid && method === "initialize") this.sessionId = sid;
      const response = await this.readResponse(res, id);
      if (response.error) throw new McpRpcError(response.error.code, response.error.message, response.error.data);
      return response.result;
    }
  }

  private async notify(method: string, params: unknown, opts: { skipInit?: boolean } = {}): Promise<void> {
    if (!opts.skipInit) await this.initialize();
    const message: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) message.params = params;
    const res = await this.send(message);
    if (res.status === 401) {
      await res.body?.cancel().catch(() => undefined);
      throw new McpAuthError("Not signed in, or the credentials were rejected.");
    }
    if (!res.ok) throw new McpHttpError(res.status, await safeText(res));
    await res.body?.cancel().catch(() => undefined);
  }

  private async send(message: Record<string, unknown>): Promise<Response> {
    try {
      return await this.fetchFn(this.opts.url, {
        method: "POST",
        headers: await this.headers(),
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 30_000),
      });
    } catch (error) {
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        throw new McpNetworkError("The request to the MCP server timed out.", { cause: error });
      }
      const cause = error instanceof Error ? error.cause : undefined;
      const detail = cause instanceof Error ? cause.message : error instanceof Error ? error.message : String(error);
      throw new McpNetworkError(`Could not reach the MCP server: ${detail}`, { cause: error });
    }
  }

  private async readResponse(res: Response, id: number): Promise<JsonRpcResponse> {
    const type = (res.headers.get("content-type") ?? "").toLowerCase();
    if (type.includes("text/event-stream")) return this.readSse(res, id);
    const text = await res.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new McpHttpError(res.status, `Unexpected response: ${text.slice(0, 200)}`);
    }
    const messages = Array.isArray(body) ? (body as JsonRpcResponse[]) : [body as JsonRpcResponse];
    const match = messages.find((m) => m && m.id === id);
    if (!match) throw new McpHttpError(res.status, "The response did not answer the request.");
    return match;
  }

  private async readSse(res: Response, id: number): Promise<JsonRpcResponse> {
    if (!res.body) throw new McpHttpError(res.status, "Empty event stream.");
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    const find = (events: { data: string }[]): JsonRpcResponse | undefined => {
      for (const e of events) {
        try {
          const m = JSON.parse(e.data) as JsonRpcResponse;
          if (m && m.id === id && (m.result !== undefined || m.error !== undefined)) return m;
        } catch {
          // A malformed event is skipped; the stream may still carry the answer.
        }
      }
      return undefined;
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const found = find(parser.push(decoder.decode(value, { stream: true })));
        if (found) return found;
      }
      const found = find([...parser.push(decoder.decode()), ...parser.end()]);
      if (found) return found;
    } catch (error) {
      throw new McpNetworkError("The event stream ended unexpectedly.", { cause: error });
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    throw new McpHttpError(res.status, "The event stream closed without a response.");
  }
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "";
  }
}
