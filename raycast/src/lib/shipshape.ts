import { McpClient, McpToolError, type ToolResult } from "./mcp-client.ts";
import type {
  ActivityRow,
  AttentionItem,
  Exposures,
  IncidentView,
  Inbox,
  MagnitudeFilter,
  RecentItem,
  ScanInfo,
  ServiceDetail,
  ServiceFilter,
  ServiceRow,
  UpdateDetail,
  UpdateStage,
  UpdateView,
  VerbResult,
  OperatorVerb,
} from "./types.ts";

const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

/** Fill the collections views iterate over so a missing field on an older server cannot crash a render. */
export function normalizeUpdate<T extends Partial<UpdateView>>(u: T): T & UpdateView {
  const o = u as Record<string, unknown>;
  return {
    ...u,
    holds: arr(o.holds),
    waived: arr(o.waived),
    actions: arr(o.actions),
    restorePoints: arr(o.restorePoints),
    presented: o.presented && typeof o.presented === "object" ? o.presented : {},
    change: o.change ?? null,
    verdict: o.verdict
      ? {
          ...(o.verdict as object),
          breakingChanges: arr((o.verdict as Record<string, unknown>).breakingChanges),
          migrationSteps: arr((o.verdict as Record<string, unknown>).migrationSteps),
          newFeatures: arr((o.verdict as Record<string, unknown>).newFeatures),
          sources: arr((o.verdict as Record<string, unknown>).sources),
        }
      : null,
    deploy: o.deploy ?? null,
    screen: o.screen
      ? {
          ...(o.screen as object),
          flags: arr((o.screen as Record<string, unknown>).flags),
          actionable: arr((o.screen as Record<string, unknown>).actionable),
          notable: arr((o.screen as Record<string, unknown>).notable),
        }
      : null,
  } as T & UpdateView;
}

export function normalizeInbox(raw: unknown): Inbox {
  const o = (raw ?? {}) as Record<string, unknown>;
  const items = (v: unknown): AttentionItem[] =>
    arr<AttentionItem>(v)
      .filter((i) => i && i.update)
      .map((i) => ({ ...i, update: normalizeUpdate(i.update) }));
  return {
    needs_you: items(o.needs_you),
    broken: items(o.broken),
    parked: arr<UpdateView>(o.parked).map(normalizeUpdate),
    recent: arr<RecentItem>(o.recent),
  };
}

export function normalizeExposures(raw: unknown): Exposures {
  const o = (raw ?? {}) as Record<string, unknown>;
  return {
    status: (o.status as Exposures["status"]) ?? null,
    exposures: arr<Exposures["exposures"][number]>(o.exposures).map((e) => ({
      ...e,
      services: arr<Exposures["exposures"][number]["services"][number]>(e.services).map((s) => ({
        ...s,
        packages: arr(s.packages),
      })),
    })),
  };
}

function asVerbResult(result: ToolResult): VerbResult {
  const d = result.data;
  if (d && typeof d === "object") {
    const o = d as Record<string, unknown>;
    return {
      ok: typeof o.ok === "boolean" ? o.ok && !result.isError : !result.isError,
      message: typeof o.message === "string" ? o.message : typeof o.error === "string" ? o.error : result.text,
      transient: o.transient === true ? true : undefined,
    };
  }
  return { ok: !result.isError, message: result.text };
}

/** Typed access to the Shipshape MCP tools. Reads throw on failure; actions return {ok, message}. */
export class ShipshapeClient {
  private readonly mcp: McpClient;

  constructor(mcp: McpClient) {
    this.mcp = mcp;
  }

  async inbox(recentHours?: number): Promise<Inbox> {
    return normalizeInbox(await this.mcp.callToolData("inbox", recentHours ? { recent_hours: recentHours } : {}));
  }

  async listUpdates(
    opts: { stage?: UpdateStage; q?: string; magnitude?: MagnitudeFilter; limit?: number } = {},
  ): Promise<UpdateView[]> {
    const args: Record<string, unknown> = { limit: opts.limit ?? 100 };
    if (opts.stage) args.stage = opts.stage;
    if (opts.q) args.q = opts.q;
    if (opts.magnitude && opts.magnitude !== "all") args.magnitude = opts.magnitude;
    return arr<UpdateView>(await this.mcp.callToolData("list_updates", args)).map(normalizeUpdate);
  }

  async getUpdate(id: number): Promise<UpdateDetail> {
    const raw = await this.mcp.callToolData<Partial<UpdateDetail>>("get_update", { id });
    const view = normalizeUpdate(raw);
    return {
      ...view,
      allowed_verbs: arr<string>(raw.allowed_verbs),
      timeline: arr(raw.timeline),
      diff: raw.diff ?? null,
    };
  }

  async listServices(opts: { filter?: ServiceFilter; q?: string } = {}): Promise<ServiceRow[]> {
    const args: Record<string, unknown> = {};
    if (opts.filter && opts.filter !== "all") args.filter = opts.filter;
    if (opts.q) args.q = opts.q;
    return arr<ServiceRow>(await this.mcp.callToolData("list_services", args));
  }

  async getService(stack: string, service: string): Promise<ServiceDetail> {
    return normalizeService(await this.mcp.callToolData("get_service", { stack, service }));
  }

  /** Contacts the registry and upstream: it is a write-ish action as far as confirmation goes. */
  async checkService(stack: string, service: string): Promise<ServiceDetail> {
    return normalizeService(await this.mcp.callToolData("check_service", { stack, service }));
  }

  async activity(opts: { kind?: string; problems?: boolean; q?: string; limit?: number } = {}): Promise<ActivityRow[]> {
    const args: Record<string, unknown> = { limit: opts.limit ?? 100 };
    if (opts.kind && opts.kind !== "all") args.kind = opts.kind;
    if (opts.problems) args.problems = true;
    if (opts.q) args.q = opts.q;
    return arr<ActivityRow>(await this.mcp.callToolData("activity", args));
  }

  async scanStatus(): Promise<ScanInfo> {
    return this.mcp.callToolData<ScanInfo>("scan_status");
  }

  async scanNow(): Promise<VerbResult> {
    return asVerbResult(await this.mcp.callTool("scan_now"));
  }

  async exposures(slug?: string): Promise<Exposures> {
    return normalizeExposures(await this.mcp.callToolData("list_exposures", slug ? { slug } : {}));
  }

  async incidents(matchedOnly = false): Promise<IncidentView[]> {
    return arr<IncidentView>(
      await this.mcp.callToolData("list_security_incidents", matchedOnly ? { matched_only: true } : {}),
    );
  }

  async updateAction(id: number, verb: OperatorVerb): Promise<VerbResult> {
    return asVerbResult(await this.mcp.callTool("update_action", { id, verb }));
  }

  async stackAction(stack: string, verb: "retry" | "rollback"): Promise<VerbResult> {
    return asVerbResult(await this.mcp.callTool("stack_action", { stack, verb }));
  }

  close(): Promise<void> {
    return this.mcp.close();
  }
}

function normalizeService(raw: unknown): ServiceDetail {
  const o = (raw ?? {}) as Partial<ServiceDetail>;
  return {
    ...(o as ServiceDetail),
    config: arr(o.config),
    history: arr<UpdateView>(o.history).map(normalizeUpdate),
  };
}

export { McpToolError };
