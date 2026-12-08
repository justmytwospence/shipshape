import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyError, ConfigError } from "../src/lib/errors.ts";
import { McpAuthError, McpHttpError, McpNetworkError, McpToolError } from "../src/lib/mcp-client.ts";
import { DeviceFlowError, OAuthError } from "../src/lib/oauth.ts";

test("errors map to the empty-view states", () => {
  assert.equal(classifyError(new McpAuthError("x")).kind, "signed-out");
  assert.equal(classifyError(new McpAuthError("x")).title, "Signed Out");
  assert.equal(classifyError(new McpAuthError("x"), "bearer").title, "Token Rejected");
  assert.equal(classifyError(new McpNetworkError("Could not reach the MCP server: ENOTFOUND")).kind, "offline");
  assert.equal(
    classifyError(new McpNetworkError("Could not reach the MCP server: ENOTFOUND")).description,
    "ENOTFOUND",
  );
  assert.equal(classifyError(new McpHttpError(503, "")).kind, "offline");
  assert.equal(classifyError(new McpHttpError(403, "")).kind, "forbidden");
  assert.equal(classifyError(new McpHttpError(404, "")).kind, "config");
  assert.equal(classifyError(new McpHttpError(500, "boom")).kind, "error");
  assert.equal(classifyError(new ConfigError("no url")).kind, "config");
  assert.equal(classifyError(new OAuthError("nope")).kind, "oauth");
  assert.equal(classifyError(new DeviceFlowError("expired", "expired")).kind, "oauth");
  assert.equal(
    classifyError(new McpToolError("no update 1", { isError: true, text: "", data: null })).description,
    "no update 1",
  );
  assert.equal(classifyError("weird").description, "weird");
});
