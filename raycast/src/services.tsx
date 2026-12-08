import { Action, ActionPanel, Alert, Color, Icon, List, Toast, confirmAlert, showToast, Keyboard } from "@raycast/api";
import { showFailureToast } from "@raycast/utils";
import { useCallback, useState } from "react";
import { ErrorEmptyView, isSignedOutError } from "./components/ErrorView.tsx";
import { CommonActions } from "./components/UpdateActions.tsx";
import { UpdateDetailScreen } from "./components/UpdateDetailScreen.tsx";
import { getDashboardUrl, getSession } from "./config.ts";
import { serviceMarkdown, serviceStatus, updateTitle } from "./lib/present.ts";
import type { ServiceDetail, ServiceFilter, ServiceRow } from "./lib/types.ts";
import { servicePageUrl } from "./lib/urls.ts";
import { useServiceDetail, useServices } from "./queries.ts";
import { toneColor, toneTag } from "./ui.tsx";

const FILTERS: { value: ServiceFilter; title: string }[] = [
  { value: "all", title: "All Services" },
  { value: "watched", title: "Watched" },
  { value: "attention", title: "Needs Attention" },
  { value: "unwatched", title: "Unwatched" },
  { value: "unlinked", title: "No Upstream Link" },
  { value: "unwatchable", title: "Unwatchable" },
];

const itemId = (r: ServiceRow) => `svc|${r.stack}|${r.service}`;

export default function Command() {
  const [filter, setFilter] = useState<ServiceFilter>("all");
  const services = useServices(filter);
  const [selected, setSelected] = useState<{ stack: string; service: string } | undefined>();
  const detail = useServiceDetail(selected);
  const [checked, setChecked] = useState<ServiceDetail | undefined>();

  const refresh = useCallback(() => {
    services.revalidate();
    detail.revalidate();
  }, [services, detail]);

  const signedOut = isSignedOutError(services.error);
  const data = signedOut ? undefined : services.data;

  const check = async (row: ServiceRow) => {
    const ok = await confirmAlert({
      title: `Check ${updateTitle(row)}?`,
      message:
        "Re-checks the service's labels from git, its upstream and its registry now. This contacts the registry and upstream project.",
      primaryAction: { title: "Check Service", style: Alert.ActionStyle.Default },
    });
    if (!ok) return;
    const toast = await showToast({ style: Toast.Style.Animated, title: `Checking ${updateTitle(row)}…` });
    try {
      const result = await getSession().client.checkService(row.stack, row.service);
      setChecked(result);
      toast.style = Toast.Style.Success;
      toast.title = "Checked";
      toast.message = result.svc?.lastStatus ?? undefined;
      refresh();
    } catch (error) {
      await toast.hide();
      await showFailureToast(error, { title: "Check failed" });
    }
  };

  const dashboard = getDashboardUrl();
  return (
    <List
      isLoading={services.isLoading}
      isShowingDetail={!!data && data.length > 0}
      onSelectionChange={(id) => {
        const m = /^svc\|(.*?)\|(.*)$/.exec(id ?? "");
        setSelected(m ? { stack: m[1]!, service: m[2]! } : undefined);
      }}
      searchBarPlaceholder="Filter by stack, service or image"
      searchBarAccessory={
        <List.Dropdown tooltip="Filter" storeValue onChange={(v) => setFilter(v as ServiceFilter)}>
          {FILTERS.map((f) => (
            <List.Dropdown.Item key={f.value} title={f.title} value={f.value} />
          ))}
        </List.Dropdown>
      }
    >
      {!data && services.error ? <ErrorEmptyView error={services.error} onRetry={refresh} /> : null}
      {data && data.length === 0 ? (
        <List.EmptyView
          icon={Icon.Box}
          title="No Services"
          description="No service matches this filter."
          actions={
            <ActionPanel>
              <CommonActions onRefresh={refresh} />
            </ActionPanel>
          }
        />
      ) : null}
      {data?.map((row) => {
        const status = serviceStatus(row);
        const loaded =
          checked && checked.svc?.stack === row.stack && checked.svc.service === row.service ? checked : undefined;
        const d: ServiceDetail | undefined =
          loaded ??
          (selected && selected.stack === row.stack && selected.service === row.service ? detail.data : undefined);
        const history = d?.history ?? [];
        return (
          <List.Item
            key={itemId(row)}
            id={itemId(row)}
            icon={{ source: row.watched ? Icon.Eye : Icon.EyeDisabled, tintColor: toneColor(status.tone) }}
            title={updateTitle(row)}
            subtitle={row.tag ?? undefined}
            keywords={[row.image ?? "", row.stack, row.service]}
            accessories={[
              ...(row.fork ? [{ tag: { value: "fork", color: Color.Purple } }] : []),
              ...(row.policy ? [toneTag(row.policy, "info", "Service class")] : []),
              toneTag(status.label, status.tone, row.lastDetail ?? undefined),
            ]}
            detail={<List.Item.Detail markdown={serviceMarkdown(row, d)} metadata={metadata(row)} />}
            actions={
              <ActionPanel>
                <Action.OpenInBrowser
                  title="Open Service Page"
                  url={servicePageUrl(dashboard, row.stack, row.service)}
                />
                <Action
                  title="Check Service"
                  icon={Icon.MagnifyingGlass}
                  onAction={() => check(row)}
                  shortcut={{ modifiers: ["ctrl"], key: "c" }}
                />
                {history.length > 0 ? (
                  <ActionPanel.Submenu title="Show Update" icon={Icon.Eye} shortcut={{ modifiers: ["cmd"], key: "u" }}>
                    {history.slice(0, 10).map((h) => (
                      <Action.Push
                        key={h.id}
                        title={`#${h.id} ${h.fromTag} → ${h.toTag}`}
                        target={<UpdateDetailScreen id={h.id} title={updateTitle(h)} />}
                      />
                    ))}
                  </ActionPanel.Submenu>
                ) : null}
                <ActionPanel.Section title="Copy">
                  <Action.CopyToClipboard
                    title="Copy Service Name"
                    content={updateTitle(row)}
                    shortcut={Keyboard.Shortcut.Common.Pin}
                  />
                  {row.image ? (
                    <Action.CopyToClipboard
                      title="Copy Image"
                      content={`${row.image}${row.tag ? `:${row.tag}` : ""}`}
                    />
                  ) : null}
                </ActionPanel.Section>
                <CommonActions onRefresh={refresh} />
              </ActionPanel>
            }
          />
        );
      })}
    </List>
  );
}

function metadata(row: ServiceRow) {
  const M = List.Item.Detail.Metadata;
  return (
    <M>
      <M.Label title="Stack" text={row.stack} />
      <M.Label title="Service" text={row.service} />
      {row.image ? <M.Label title="Image" text={row.image} /> : null}
      {row.tag ? <M.Label title="Running Tag" text={row.tag} /> : null}
      <M.Label title="Watch" text={row.watched ? "Watched" : row.unwatchable ? "Unwatchable" : "Not watched"} />
      {row.policy ? <M.Label title="Class" text={row.policy} /> : null}
      {row.upstream ? <M.Label title="Upstream" text={row.upstream} /> : null}
    </M>
  );
}
