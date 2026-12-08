/** Deep links into the Shipshape web interface. The pages are for people; these are the stable routes. */

function base(dashboardUrl: string): string {
  return dashboardUrl.replace(/\/+$/, "");
}

function query(params: Record<string, string | undefined | false>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
  const s = q.toString();
  return s ? `?${s}` : "";
}

export const inboxUrl = (dashboard: string) => `${base(dashboard)}/`;
export const statusUrl = (dashboard: string) => `${base(dashboard)}/status`;
export const settingsUrl = (dashboard: string) => `${base(dashboard)}/settings`;
export const updatePageUrl = (dashboard: string, id: number) => `${base(dashboard)}/updates/${id}`;
export const updatesUrl = (dashboard: string, opts: { stage?: string; q?: string } = {}) =>
  `${base(dashboard)}/updates${query({ stage: opts.stage, q: opts.q })}`;
export const servicePageUrl = (dashboard: string, stack: string, service: string) =>
  `${base(dashboard)}/services/${encodeURIComponent(stack)}/${encodeURIComponent(service)}`;
export const activityUrl = (dashboard: string, opts: { kind?: string; problems?: boolean; q?: string } = {}) =>
  `${base(dashboard)}/activity${query({
    kind: opts.kind && opts.kind !== "all" ? opts.kind : undefined,
    level: opts.problems && "problems",
    q: opts.q,
  })}`;

/** Only http(s) links from server data are opened. */
export function safeUrl(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const u = new URL(value);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}
