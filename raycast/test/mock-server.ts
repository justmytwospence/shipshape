import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
  json?: any;
}

export interface MockServer {
  url: string;
  port: number;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

export type Handler = (req: RecordedRequest, res: ServerResponse) => void | Promise<void>;

export async function startServer(handler: Handler): Promise<MockServer> {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      let json: unknown;
      try {
        json = body ? JSON.parse(body) : undefined;
      } catch {
        json = undefined;
      }
      const recorded: RecordedRequest = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body,
        json,
      };
      requests.push(recorded);
      Promise.resolve(handler(recorded, res)).catch((error) => {
        res.statusCode = 500;
        res.end(String(error));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

export interface MockMcpOptions {
  mode?: "json" | "sse" | "sse-chunked";
  /** Accepted bearer token(s); omit for no auth. */
  token?: string | (() => string);
  sessionId?: string;
  tools?: Record<string, (args: any) => unknown>;
  /** Invoked for every JSON-RPC request, before dispatch; return true to have handled it. */
  intercept?: (req: RecordedRequest, res: ServerResponse) => boolean;
}

export function toolText(value: unknown, isError = false) {
  const structured = value !== null && typeof value === "object" && !Array.isArray(value) ? value : { data: value };
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: structured,
    ...(isError ? { isError: true } : {}),
  };
}

export async function startMockMcp(
  opts: MockMcpOptions = {},
): Promise<MockServer & { calls: { name: string; args: any }[] }> {
  const calls: { name: string; args: any }[] = [];
  const server = await startServer(async (req, res) => {
    if (req.url?.startsWith("/.well-known/")) return sendJson(res, 404, {});
    const expected = typeof opts.token === "function" ? opts.token() : opts.token;
    if (expected && req.headers.authorization !== `Bearer ${expected}`) {
      return sendJson(
        res,
        401,
        { error: "unauthorized" },
        {
          "www-authenticate": `Bearer resource_metadata="http://example.test/.well-known/oauth-protected-resource/mcp"`,
        },
      );
    }
    if (opts.intercept?.(req, res)) return;
    if (req.method === "DELETE") {
      res.writeHead(204);
      return void res.end();
    }
    const msg = req.json;
    if (!msg || typeof msg !== "object") return sendJson(res, 400, { error: "bad" });
    if (msg.method === "initialize") {
      const headers: Record<string, string> = {};
      if (opts.sessionId) headers["mcp-session-id"] = opts.sessionId;
      return reply(
        res,
        opts,
        msg.id,
        { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1" } },
        headers,
      );
    }
    if (msg.method === "notifications/initialized") {
      res.writeHead(202);
      return void res.end();
    }
    if (msg.method === "tools/call") {
      calls.push({ name: msg.params.name, args: msg.params.arguments });
      const tool = opts.tools?.[msg.params.name];
      if (!tool) {
        return reply(res, opts, msg.id, undefined, {}, { code: -32602, message: `Unknown tool: ${msg.params.name}` });
      }
      return reply(res, opts, msg.id, tool(msg.params.arguments ?? {}));
    }
    if (msg.method === "tools/list") {
      return reply(res, opts, msg.id, { tools: Object.keys(opts.tools ?? {}).map((name) => ({ name })) });
    }
    return reply(res, opts, msg.id, undefined, {}, { code: -32601, message: "Method not found" });
  });
  return Object.assign(server, { calls });
}

function reply(
  res: ServerResponse,
  opts: MockMcpOptions,
  id: unknown,
  result: unknown,
  headers: Record<string, string> = {},
  error?: { code: number; message: string },
) {
  const message = error ? { jsonrpc: "2.0", id, error } : { jsonrpc: "2.0", id, result };
  if (!opts.mode || opts.mode === "json") return sendJson(res, 200, message, headers);
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", ...headers });
  const notification = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "hi" } })}\n\n`;
  const payload = `event: message\ndata: ${JSON.stringify(message)}\n\n`;
  if (opts.mode === "sse") {
    res.end(notification + payload);
    return;
  }
  // Split the payload mid-event and mid-line to exercise the incremental parser.
  res.write(notification);
  const cut = Math.floor(payload.length / 2);
  res.write(payload.slice(0, cut));
  setTimeout(() => {
    res.write(payload.slice(cut, payload.length - 1));
    setTimeout(() => res.end(payload.slice(-1)), 5);
  }, 10);
}
