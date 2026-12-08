/**
 * Read-only live check of a Shipshape MCP deployment. Never calls a mutating tool; prints counts and
 * ids, never tokens or content.
 *
 *   SHIPSHAPE_MCP_URL=https://shipshape.example.com/mcp npm run smoke
 *
 * Environment:
 *   SHIPSHAPE_MCP_URL      required. The MCP endpoint.
 *   SHIPSHAPE_TOKEN        optional. A bearer token (static MCP_TOKEN or an OAuth access token): runs the full session.
 *   SHIPSHAPE_CLIENT_ID    optional. OAuth client id (default shipshape-mcp).
 *   SHIPSHAPE_SMOKE_WAIT=1 optional. After starting device authorization, wait for approval, then run the session.
 */
import { McpClient, McpAuthError } from "../src/lib/mcp-client.ts";
import { discover, pollDeviceToken, requestDeviceAuthorization, verificationTarget } from "../src/lib/oauth.ts";
import { ShipshapeClient } from "../src/lib/shipshape.ts";

const READ_ONLY_TOOLS = new Set([
  "inbox",
  "list_updates",
  "get_update",
  "list_services",
  "get_service",
  "activity",
  "scan_status",
  "list_exposures",
  "list_security_incidents",
  "find_package",
]);

const url = process.env.SHIPSHAPE_MCP_URL;
if (!url) {
  console.error("Set SHIPSHAPE_MCP_URL to the MCP endpoint, e.g. https://shipshape.example.com/mcp");
  process.exit(2);
}
const clientId = process.env.SHIPSHAPE_CLIENT_ID || "shipshape-mcp";
let failures = 0;

function ok(message: string) {
  console.log(`ok    ${message}`);
}
function fail(message: string) {
  failures += 1;
  console.log(`FAIL  ${message}`);
}
async function step<T>(name: string, fn: () => Promise<T>): Promise<T | undefined> {
  try {
    const value = await fn();
    ok(name);
    return value;
  } catch (error) {
    fail(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/** A client whose tool calls are restricted to the read-only allowlist. */
function readOnlyClient(token: string): { shipshape: ShipshapeClient; mcp: McpClient } {
  const mcp = new McpClient({ url: url!, getAuthorization: () => `Bearer ${token}` });
  const original = mcp.callTool.bind(mcp);
  mcp.callTool = async (name, args) => {
    if (!READ_ONLY_TOOLS.has(name)) throw new Error(`smoke refuses to call ${name}`);
    return original(name, args);
  };
  return { shipshape: new ShipshapeClient(mcp), mcp };
}

async function session(token: string) {
  const { shipshape, mcp } = readOnlyClient(token);
  const tools = await step("tools/list", async () => (await mcp.listTools()).map((t) => t.name));
  if (tools) console.log(`      ${tools.length} tools: ${tools.join(", ")}`);

  const inbox = await step("inbox", () => shipshape.inbox());
  if (inbox) {
    console.log(
      `      needs_you=${inbox.needs_you.length} broken=${inbox.broken.length} parked=${inbox.parked.length} recent=${inbox.recent.length}`,
    );
    console.log(`      needs_you ids: ${inbox.needs_you.map((i) => i.update.id).join(",") || "-"}`);
  }
  const updates = await step("list_updates(open)", () => shipshape.listUpdates({ stage: "open", limit: 20 }));
  if (updates)
    console.log(
      `      ${updates.length} open; ids: ${
        updates
          .slice(0, 10)
          .map((u) => u.id)
          .join(",") || "-"
      }`,
    );
  const id = updates?.[0]?.id ?? inbox?.needs_you[0]?.update.id ?? inbox?.recent[0]?.updateId;
  if (id !== undefined) {
    const detail = await step(`get_update(${id})`, () => shipshape.getUpdate(id));
    if (detail) {
      console.log(
        `      allowed_verbs=${detail.allowed_verbs.join(",") || "-"} holds=${detail.holds.length} timeline=${detail.timeline.length}`,
      );
    }
  } else {
    console.log("      (no update to fetch)");
  }
  const services = await step("list_services", () => shipshape.listServices());
  if (services) console.log(`      ${services.length} services, ${services.filter((s) => s.watched).length} watched`);
  const activity = await step("activity", () => shipshape.activity({ limit: 20 }));
  if (activity)
    console.log(`      ${activity.length} rows, ${activity.filter((a) => a.level !== "info").length} problems`);
  const scan = await step("scan_status", () => shipshape.scanStatus());
  if (scan) console.log(`      running=${scan.running} composeFiles=${scan.composeFiles}`);
  const exposures = await step("list_exposures", () => shipshape.exposures());
  if (exposures) console.log(`      ${exposures.exposures.length} exposures`);
  const incidents = await step("list_security_incidents", () => shipshape.incidents());
  if (incidents) console.log(`      ${incidents.length} incidents`);
  await mcp.close();
}

async function main() {
  console.log(`Shipshape smoke test against ${new URL(url!).origin}${new URL(url!).pathname}\n`);

  // 1. The endpoint refuses anonymous callers and says where to authenticate.
  await step("anonymous request is refused with 401", async () => {
    try {
      await new McpClient({ url: url! }).callTool("inbox");
    } catch (error) {
      if (error instanceof McpAuthError) {
        console.log(`      resource_metadata: ${error.resourceMetadata ?? "(none advertised)"}`);
        return;
      }
      throw error;
    }
    throw new Error("an anonymous request was accepted");
  });

  // 2. OAuth discovery (RFC 9728 -> RFC 8414 / OIDC).
  let token = process.env.SHIPSHAPE_TOKEN;
  let discovery: Awaited<ReturnType<typeof discover>> | undefined;
  if (token) {
    // A directly exposed listener (static MCP_TOKEN) has no OAuth metadata; that is not a failure.
    try {
      discovery = await discover(url!);
      ok("OAuth discovery");
    } catch (error) {
      console.log(`skip  OAuth discovery: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    discovery = await step("OAuth discovery", () => discover(url!));
  }
  if (discovery) {
    console.log(`      authorization server: ${discovery.authorizationServer}`);
    console.log(`      device endpoint:      ${discovery.server.deviceAuthorizationEndpoint}`);
    console.log(`      token endpoint:       ${discovery.server.tokenEndpoint}`);
    console.log(`      scopes:               ${discovery.scopesSupported.join(" ") || "-"}`);
  }

  if (!token && discovery) {
    const device = await step("device authorization request", () =>
      requestDeviceAuthorization(discovery.server, { clientId, scope: "openid profile offline_access" }),
    );
    if (device) {
      console.log(`      user code: ${device.userCode}`);
      console.log(`      approve at: ${verificationTarget(device)}`);
      console.log(`      expires in ${device.expiresIn}s, polling every ${device.interval}s`);
      if (process.env.SHIPSHAPE_SMOKE_WAIT === "1") {
        console.log("      waiting for approval (SHIPSHAPE_SMOKE_WAIT=1)...");
        const tokens = await step("device approval", () =>
          pollDeviceToken({ tokenEndpoint: discovery.server.tokenEndpoint, clientId, device }),
        );
        token = tokens?.accessToken;
      } else {
        console.log("      not waiting. Set SHIPSHAPE_SMOKE_WAIT=1 to wait for approval and run the full session.");
      }
    }
  }

  if (token) {
    console.log("");
    await session(token);
  } else {
    console.log("\nSkipping the authenticated session (no SHIPSHAPE_TOKEN and no approved device code).");
  }

  console.log(failures ? `\n${failures} check(s) failed.` : "\nAll checks passed.");
  process.exit(failures ? 1 : 0);
}

void main();
