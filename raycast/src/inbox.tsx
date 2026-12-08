import { Action, ActionPanel, Color, Icon, List } from "@raycast/api";
import { useCallback, useMemo, useState } from "react";
import { ErrorEmptyView, isSignedOutError } from "./components/ErrorView.tsx";
import { CommonActions } from "./components/UpdateActions.tsx";
import { UpdateDetailScreen } from "./components/UpdateDetailScreen.tsx";
import { parseUpdateItemId, UpdateListItem } from "./components/UpdateListItem.tsx";
import { getDashboardUrl } from "./config.ts";
import { useUpdateOps } from "./hooks.ts";
import { ATTENTION_LABEL, inboxSections, recentLabel, scanSubtitle, updateTitle, versionText } from "./lib/present.ts";
import type { AttentionItem, RecentItem } from "./lib/types.ts";
import { inboxUrl, updatePageUrl } from "./lib/urls.ts";
import { useInbox, useScanStatus, useUpdateDetail } from "./queries.ts";
import { toneColor, toneTag, updateAccessories } from "./ui.tsx";

export default function Command() {
  const inbox = useInbox();
  const scan = useScanStatus();
  const [selected, setSelected] = useState<number | undefined>();
  const detail = useUpdateDetail(selected);

  const refresh = useCallback(() => {
    inbox.revalidate();
    scan.revalidate();
    detail.revalidate();
  }, [inbox, scan, detail]);
  const ops = useUpdateOps(refresh);

  const signedOut = isSignedOutError(inbox.error);
  const data = signedOut ? undefined : inbox.data;
  const sections = useMemo(() => (data ? inboxSections(data) : undefined), [data]);
  const empty =
    sections &&
    !sections.needsYou.length &&
    !sections.broken.length &&
    !sections.readyToDeploy.length &&
    !sections.parked.length &&
    !sections.recent.length;

  const row = (item: AttentionItem) => (
    <UpdateListItem
      key={item.update.id}
      update={item.update}
      detail={detail.data}
      ops={ops}
      onRefresh={refresh}
      accessories={[
        toneTag(ATTENTION_LABEL[item.kind] ?? item.kind, item.kind === "broken" ? "bad" : "warn"),
        ...updateAccessories(item.update),
      ]}
    />
  );

  return (
    <List
      isLoading={inbox.isLoading}
      isShowingDetail={!!sections && !empty}
      onSelectionChange={(id) => setSelected(parseUpdateItemId(id))}
      searchBarPlaceholder="Filter the inbox"
    >
      {!data && inbox.error ? <ErrorEmptyView error={inbox.error} onRetry={refresh} /> : null}
      {empty ? (
        <List.EmptyView
          icon={{ source: Icon.CheckCircle, tintColor: Color.Green }}
          title="Nothing Needs You"
          description={scanSubtitle(scan.data) ?? "Shipshape has no decisions, failures or recent activity."}
          actions={
            <ActionPanel>
              <Action.OpenInBrowser title="Open Dashboard" url={inboxUrl(getDashboardUrl())} />
              <CommonActions onRefresh={refresh} />
            </ActionPanel>
          }
        />
      ) : null}
      {sections ? (
        <>
          <List.Section title="Needs You" subtitle={scanSubtitle(scan.data)}>
            {sections.needsYou.map(row)}
          </List.Section>
          <List.Section title="Broken">{sections.broken.map(row)}</List.Section>
          <List.Section title="Ready to Deploy">{sections.readyToDeploy.map(row)}</List.Section>
          <List.Section title="Parked">
            {sections.parked.map((u) => (
              <UpdateListItem key={u.id} update={u} detail={detail.data} ops={ops} onRefresh={refresh} />
            ))}
          </List.Section>
          <List.Section title="Recent">
            {sections.recent.map((r) => (
              <RecentRow key={`${r.updateId}-${r.kind}-${r.at}`} item={r} onRefresh={refresh} />
            ))}
          </List.Section>
        </>
      ) : null}
    </List>
  );
}

/** A recent outcome. Only the summary is in the inbox; the full update opens on demand. */
function RecentRow(props: { item: RecentItem; onRefresh: () => void }) {
  const r = props.item;
  const label = recentLabel(r.kind);
  const dashboard = getDashboardUrl();
  const title = updateTitle(r);
  const markdown = `# ${title}\n\n\`${versionText(r)}\` · ${label.label}\n\n${new Date(r.at).toLocaleString()}${r.detail ? `\n\n${r.detail}` : ""}`;
  return (
    <List.Item
      id={`recent-${r.updateId}-${r.kind}-${r.at}`}
      icon={{ source: Icon.Circle, tintColor: toneColor(label.tone) }}
      title={title}
      subtitle={versionText(r)}
      accessories={[toneTag(label.label, label.tone), { date: new Date(r.at) }]}
      detail={<List.Item.Detail markdown={markdown} />}
      actions={
        <ActionPanel>
          <Action.Push
            title="Show Update"
            icon={Icon.Eye}
            target={<UpdateDetailScreen id={r.updateId} title={title} />}
          />
          <Action.OpenInBrowser title="Open in Shipshape" url={updatePageUrl(dashboard, r.updateId)} />
          <Action.CopyToClipboard title="Copy Summary" content={`${title} ${versionText(r)}`} />
          <CommonActions onRefresh={props.onRefresh} />
        </ActionPanel>
      }
    />
  );
}
