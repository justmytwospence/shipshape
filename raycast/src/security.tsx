import { Action, ActionPanel, Color, Icon, List, Keyboard } from "@raycast/api";
import { useCallback } from "react";
import { ErrorEmptyView, isSignedOutError } from "./components/ErrorView.tsx";
import { CommonActions } from "./components/UpdateActions.tsx";
import { UpdateDetailScreen } from "./components/UpdateDetailScreen.tsx";
import { getDashboardUrl } from "./config.ts";
import { exposureMarkdown, severityRank, severityTone, updateTitle } from "./lib/present.ts";
import type { ExposureView, IncidentView } from "./lib/types.ts";
import { safeUrl, statusUrl, updatePageUrl } from "./lib/urls.ts";
import { useSecurity } from "./queries.ts";
import { severityColor, toneColor, toneTag } from "./ui.tsx";

export default function Command() {
  const security = useSecurity();
  const refresh = useCallback(() => security.revalidate(), [security]);
  const signedOut = isSignedOutError(security.error);
  const data = signedOut ? undefined : security.data;
  const exposures = [...(data?.exposures.exposures ?? [])].sort(
    (a, b) => severityRank(a.severity) - severityRank(b.severity),
  );
  const exposedSlugs = new Set(exposures.map((e) => e.slug));
  const incidents = (data?.incidents ?? []).filter((i) => !exposedSlugs.has(i.slug));
  const status = data?.exposures.status;
  const dashboard = getDashboardUrl();

  return (
    <List
      isLoading={security.isLoading}
      isShowingDetail={exposures.length + incidents.length > 0}
      searchBarPlaceholder="Filter exposures and incidents"
    >
      {!data && security.error ? <ErrorEmptyView error={security.error} onRetry={refresh} /> : null}
      {data && exposures.length + incidents.length === 0 ? (
        <List.EmptyView
          icon={{ source: Icon.Shield, tintColor: Color.Green }}
          title="No Exposures"
          description="No running service carries a package version that a followed security incident names."
          actions={
            <ActionPanel>
              <Action.OpenInBrowser title="Open Status Page" url={statusUrl(dashboard)} />
              <CommonActions onRefresh={refresh} />
            </ActionPanel>
          }
        />
      ) : null}
      <List.Section
        title="Exposures"
        subtitle={
          status
            ? `${status.exposures} exposed · ${status.fixes} with a verified fix · ${status.incidents} incidents followed`
            : undefined
        }
      >
        {exposures.map((e) => (
          <ExposureRow key={e.slug} exposure={e} onRefresh={refresh} />
        ))}
      </List.Section>
      <List.Section title="Followed Incidents" subtitle="no running exposure">
        {incidents.map((i) => (
          <IncidentRow key={i.slug} incident={i} onRefresh={refresh} />
        ))}
      </List.Section>
    </List>
  );
}

function ExposureRow(props: { exposure: ExposureView; onRefresh: () => void }) {
  const e = props.exposure;
  const dashboard = getDashboardUrl();
  const advisory = safeUrl(e.url);
  const fixes = e.services.filter((s) => s.fix);
  const tone = severityTone(e.severity);
  const M = List.Item.Detail.Metadata;
  return (
    <List.Item
      id={`exposure-${e.slug}`}
      icon={{ source: e.exploited ? Icon.Bug : Icon.Shield, tintColor: toneColor(tone) }}
      title={e.title}
      subtitle={`${e.services.length} service${e.services.length === 1 ? "" : "s"}`}
      keywords={[e.slug, ...e.services.map((s) => updateTitle(s))]}
      accessories={[
        ...(e.exploited ? [{ tag: { value: "exploited", color: Color.Red } }] : []),
        ...(fixes.length
          ? [{ icon: { source: Icon.CheckCircle, tintColor: Color.Green }, tooltip: "A verified fix update exists" }]
          : []),
        toneTag(e.severity ?? "unrated", tone),
      ]}
      detail={
        <List.Item.Detail
          markdown={exposureMarkdown(e)}
          metadata={
            <M>
              <M.TagList title="Severity">
                <M.TagList.Item text={e.severity ?? "unrated"} color={severityColor(e.severity)} />
                {e.exploited ? <M.TagList.Item text="actively exploited" color={Color.Red} /> : null}
              </M.TagList>
              <M.Label title="Advisory" text={e.slug} />
              {advisory ? <M.Link title="Link" text="Open advisory" target={advisory} /> : null}
              <M.Label title="Services" text={e.services.map((s) => updateTitle(s)).join(", ")} />
            </M>
          }
        />
      }
      actions={
        <ActionPanel>
          {fixes.length === 1 ? (
            <Action.Push
              title="Show Fix Update"
              icon={Icon.Rocket}
              target={<UpdateDetailScreen id={fixes[0]!.fix!.updateId} title={updateTitle(fixes[0]!)} />}
            />
          ) : null}
          {fixes.length > 1 ? (
            <ActionPanel.Submenu title="Show Fix Update" icon={Icon.Rocket}>
              {fixes.map((s) => (
                <Action.Push
                  key={`${s.stack}/${s.service}`}
                  title={`${updateTitle(s)} → ${s.fix!.toTag}`}
                  target={<UpdateDetailScreen id={s.fix!.updateId} title={updateTitle(s)} />}
                />
              ))}
            </ActionPanel.Submenu>
          ) : null}
          {advisory ? (
            <Action.OpenInBrowser title="Open Advisory" url={advisory} shortcut={Keyboard.Shortcut.Common.Open} />
          ) : null}
          {fixes.length > 0 ? (
            <Action.OpenInBrowser
              title="Open Fix in Shipshape"
              url={updatePageUrl(dashboard, fixes[0]!.fix!.updateId)}
              shortcut={Keyboard.Shortcut.Common.OpenWith}
            />
          ) : null}
          <Action.CopyToClipboard title="Copy Advisory ID" content={e.slug} shortcut={Keyboard.Shortcut.Common.Pin} />
          <CommonActions onRefresh={props.onRefresh} />
        </ActionPanel>
      }
    />
  );
}

function IncidentRow(props: { incident: IncidentView; onRefresh: () => void }) {
  const i = props.incident;
  const advisory = safeUrl(i.url);
  const tone = severityTone(i.severity);
  const notes = [
    `# ${i.title}`,
    `${[i.severity && `**${i.severity}**`, i.category, i.status, `\`${i.slug}\``].filter(Boolean).join(" · ")}`,
    i.relevant === false
      ? "Judged not relevant to containers."
      : i.relevant === true
        ? "Relevant to containers."
        : "Relevance not determined yet.",
    i.targets === null
      ? "Package targets have not been read yet."
      : i.targets.length === 0
        ? "No package target could run in a container."
        : `${i.targets.length} package target${i.targets.length === 1 ? "" : "s"} extracted.`,
    i.extractError ? `Extraction error: ${i.extractError}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  return (
    <List.Item
      id={`incident-${i.slug}`}
      icon={{ source: Icon.Circle, tintColor: toneColor(tone) }}
      title={i.title}
      subtitle={i.category}
      keywords={[i.slug]}
      accessories={[toneTag(i.severity ?? "unrated", tone)]}
      detail={<List.Item.Detail markdown={notes} />}
      actions={
        <ActionPanel>
          {advisory ? <Action.OpenInBrowser title="Open Advisory" url={advisory} /> : null}
          <Action.CopyToClipboard title="Copy Advisory ID" content={i.slug} shortcut={Keyboard.Shortcut.Common.Pin} />
          <CommonActions onRefresh={props.onRefresh} />
        </ActionPanel>
      }
    />
  );
}
