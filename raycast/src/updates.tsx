import { Action, ActionPanel, Icon, List } from "@raycast/api";
import { useLocalStorage } from "@raycast/utils";
import { useCallback, useMemo, useState } from "react";
import { ErrorEmptyView, isSignedOutError } from "./components/ErrorView.tsx";
import { CommonActions } from "./components/UpdateActions.tsx";
import { parseUpdateItemId, UpdateListItem } from "./components/UpdateListItem.tsx";
import { getDashboardUrl } from "./config.ts";
import { useUpdateOps } from "./hooks.ts";
import type { MagnitudeFilter, UpdateStage } from "./lib/types.ts";
import { updatesUrl } from "./lib/urls.ts";
import { useUpdateDetail, useUpdates } from "./queries.ts";

const STAGES: { value: UpdateStage; title: string }[] = [
  { value: "open", title: "Open" },
  { value: "rolling", title: "Rolling" },
  { value: "done", title: "Done" },
  { value: "closed", title: "Closed" },
  { value: "releases", title: "Releases" },
  { value: "all", title: "All" },
];

const MAGNITUDES: { value: MagnitudeFilter; title: string }[] = [
  { value: "all", title: "Any Magnitude" },
  { value: "major", title: "Major" },
  { value: "minor", title: "Minor" },
  { value: "patch", title: "Patch" },
  { value: "digest", title: "Digest" },
];

export default function Command() {
  const [stage, setStage] = useState<UpdateStage>("open");
  const [search, setSearch] = useState("");
  const { value: magnitudeValue, setValue: setMagnitude } = useLocalStorage<MagnitudeFilter>(
    "updates.magnitude",
    "all",
  );
  const magnitude = magnitudeValue ?? "all";

  const updates = useUpdates(stage, magnitude, search.trim());
  const [selected, setSelected] = useState<number | undefined>();
  const detail = useUpdateDetail(selected);
  const refresh = useCallback(() => {
    updates.revalidate();
    detail.revalidate();
  }, [updates, detail]);
  const ops = useUpdateOps(refresh);

  const signedOut = isSignedOutError(updates.error);
  const data = signedOut ? undefined : updates.data;
  const stageTitle = useMemo(() => STAGES.find((s) => s.value === stage)?.title ?? stage, [stage]);

  const magnitudeMenu = (
    <ActionPanel.Submenu title="Filter by Magnitude" icon={Icon.Filter} shortcut={{ modifiers: ["cmd"], key: "m" }}>
      {MAGNITUDES.map((m) => (
        <Action
          key={m.value}
          title={m.title}
          icon={magnitude === m.value ? Icon.CheckCircle : Icon.Circle}
          onAction={() => void setMagnitude(m.value)}
        />
      ))}
    </ActionPanel.Submenu>
  );

  return (
    <List
      isLoading={updates.isLoading}
      isShowingDetail={!!data && data.length > 0}
      filtering={false}
      throttle
      onSearchTextChange={setSearch}
      onSelectionChange={(id) => setSelected(parseUpdateItemId(id))}
      navigationTitle={`Updates · ${stageTitle}${magnitude === "all" ? "" : ` · ${magnitude}`}`}
      searchBarPlaceholder="Search stack, service or image"
      searchBarAccessory={
        <List.Dropdown tooltip="Stage" storeValue onChange={(v) => setStage(v as UpdateStage)}>
          {STAGES.map((s) => (
            <List.Dropdown.Item key={s.value} title={s.title} value={s.value} />
          ))}
        </List.Dropdown>
      }
    >
      {!data && updates.error ? <ErrorEmptyView error={updates.error} onRetry={refresh} /> : null}
      {data && data.length === 0 ? (
        <List.EmptyView
          icon={Icon.Tray}
          title="No Updates"
          description={`Nothing in ${stageTitle}${magnitude === "all" ? "" : ` with ${magnitude} magnitude`}${search ? ` matching "${search}"` : ""}.`}
          actions={
            <ActionPanel>
              {magnitudeMenu}
              <Action.OpenInBrowser
                title="Open in Shipshape"
                url={updatesUrl(getDashboardUrl(), { stage, q: search })}
              />
              <CommonActions onRefresh={refresh} />
            </ActionPanel>
          }
        />
      ) : null}
      {data?.map((u) => (
        <UpdateListItem
          key={u.id}
          update={u}
          detail={detail.data}
          ops={ops}
          onRefresh={refresh}
          actionsExtra={magnitudeMenu}
        />
      ))}
    </List>
  );
}
