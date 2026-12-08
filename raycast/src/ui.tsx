import { Color, Icon, List } from "@raycast/api";
import {
  activityTone,
  recentLabel,
  statusOf,
  updateTitle,
  versionText,
  type Tone,
  severityTone,
} from "./lib/present.ts";
import type { UpdateView } from "./lib/types.ts";

export function toneColor(tone: Tone): Color {
  switch (tone) {
    case "ok":
      return Color.Green;
    case "warn":
      return Color.Orange;
    case "bad":
      return Color.Red;
    case "info":
      return Color.Blue;
    default:
      return Color.SecondaryText;
  }
}

const MAGNITUDE_TONE: Record<string, Tone> = { major: "bad", minor: "warn", patch: "ok", digest: "muted" };
export const magnitudeColor = (magnitude: string): Color => toneColor(MAGNITUDE_TONE[magnitude] ?? "muted");

export function toneTag(text: string, tone: Tone, tooltip?: string): List.Item.Accessory {
  return { tag: { value: text, color: toneColor(tone) }, tooltip };
}

export function updateIcon(u: UpdateView): { source: Icon; tintColor: Color } {
  const { tone } = statusOf(u);
  const source =
    tone === "bad"
      ? Icon.XMarkCircle
      : tone === "ok"
        ? Icon.CheckCircle
        : u.shipStatus === "decision"
          ? Icon.ExclamationMark
          : tone === "info"
            ? Icon.Clock
            : Icon.Circle;
  return { source, tintColor: toneColor(tone) };
}

export function updateAccessories(u: UpdateView, withHolds = true): List.Item.Accessory[] {
  const status = statusOf(u);
  const out: List.Item.Accessory[] = [toneTag(u.magnitude, MAGNITUDE_TONE[u.magnitude] ?? "muted", "Magnitude")];
  if (u.securityFix)
    out.push({ icon: { source: Icon.Shield, tintColor: Color.Green }, tooltip: "Fixes a security exposure" });
  if (withHolds && u.holds.length > 0) {
    out.push({
      icon: Icon.Hourglass,
      text: String(u.holds.length),
      tooltip: `${u.holds.length} hold${u.holds.length === 1 ? "" : "s"}: ${u.holds.map((h) => h.text).join("; ")}`,
    });
  }
  out.push(toneTag(status.label, status.tone, "Status"));
  return out;
}

export function updateMetadata(u: UpdateView, dashboardUrl: string): React.ReactNode {
  const status = statusOf(u);
  const v = u.verdict;
  return (
    <List.Item.Detail.Metadata>
      <List.Item.Detail.Metadata.Label title="Service" text={updateTitle(u)} />
      <List.Item.Detail.Metadata.Label title="Version" text={versionText(u)} />
      <List.Item.Detail.Metadata.TagList title="Status">
        <List.Item.Detail.Metadata.TagList.Item text={status.label} color={toneColor(status.tone)} />
        <List.Item.Detail.Metadata.TagList.Item text={u.magnitude} color={magnitudeColor(u.magnitude)} />
        <List.Item.Detail.Metadata.TagList.Item text={u.cls} />
      </List.Item.Detail.Metadata.TagList>
      {v?.recommendation ? (
        <List.Item.Detail.Metadata.Label
          title="Review"
          text={`${v.recommendation}${v.confidence ? ` · ${v.confidence} confidence` : ""}`}
          icon={{
            source:
              v.recommendation === "approve"
                ? Icon.CheckCircle
                : v.recommendation === "block"
                  ? Icon.XMarkCircle
                  : Icon.Warning,
            tintColor: toneColor(v.recommendation === "approve" ? "ok" : v.recommendation === "block" ? "bad" : "warn"),
          }}
        />
      ) : null}
      {u.holds.length > 0 ? (
        <List.Item.Detail.Metadata.Label title="Holds" text={String(u.holds.length)} icon={Icon.Hourglass} />
      ) : null}
      {u.deploy ? <List.Item.Detail.Metadata.Label title="Deploy" text={u.deploy.status} /> : null}
      <List.Item.Detail.Metadata.Separator />
      <List.Item.Detail.Metadata.Label title="Image" text={u.image} />
      <List.Item.Detail.Metadata.Label title="Detected" text={new Date(u.detectedAt).toLocaleDateString()} />
      <List.Item.Detail.Metadata.Link
        title="Shipshape"
        text={`Update #${u.id}`}
        target={`${dashboardUrl}/updates/${u.id}`}
      />
    </List.Item.Detail.Metadata>
  );
}

export const levelIcon = (level: string) => {
  const tone = activityTone(level);
  return {
    source: level === "error" ? Icon.XMarkCircle : level === "warn" ? Icon.Warning : Icon.Circle,
    tintColor: toneColor(tone),
  };
};

export const severityColor = (severity: string | null | undefined) => toneColor(severityTone(severity));
export { recentLabel };
