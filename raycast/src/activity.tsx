import { Action, ActionPanel, Color, Icon, List, Keyboard } from "@raycast/api";
import { useLocalStorage } from "@raycast/utils";
import { useCallback, useState } from "react";
import { ErrorEmptyView, isSignedOutError } from "./components/ErrorView.tsx";
import { CommonActions } from "./components/UpdateActions.tsx";
import { getDashboardUrl } from "./config.ts";
import { activityMarkdown, activityTone } from "./lib/present.ts";
import { EVENT_KINDS } from "./lib/types.ts";
import { activityUrl, servicePageUrl } from "./lib/urls.ts";
import { useActivity } from "./queries.ts";
import { levelIcon, toneTag } from "./ui.tsx";

export default function Command() {
  const [kind, setKind] = useState("all");
  const [search, setSearch] = useState("");
  const { value: problemsValue, setValue: setProblems } = useLocalStorage<boolean>("activity.problemsOnly", false);
  const problems = problemsValue ?? false;
  const activity = useActivity(kind, problems, search.trim());
  const refresh = useCallback(() => activity.revalidate(), [activity]);

  const signedOut = isSignedOutError(activity.error);
  const data = signedOut ? undefined : activity.data;
  const dashboard = getDashboardUrl();

  const toggle = (
    <Action
      title={problems ? "Show All Events" : "Show Problems Only"}
      icon={problems ? Icon.Eye : Icon.Warning}
      shortcut={{ modifiers: ["cmd", "shift"], key: "p" }}
      onAction={() => void setProblems(!problems)}
    />
  );

  return (
    <List
      isLoading={activity.isLoading}
      isShowingDetail={!!data && data.length > 0}
      filtering={false}
      throttle
      onSearchTextChange={setSearch}
      navigationTitle={problems ? "Activity · Problems" : "Activity"}
      searchBarPlaceholder="Search message, detail or stack"
      searchBarAccessory={
        <List.Dropdown tooltip="Kind" storeValue onChange={setKind}>
          <List.Dropdown.Item title="All Kinds" value="all" />
          {EVENT_KINDS.map((k) => (
            <List.Dropdown.Item key={k} title={k.charAt(0).toUpperCase() + k.slice(1)} value={k} />
          ))}
        </List.Dropdown>
      }
    >
      {!data && activity.error ? <ErrorEmptyView error={activity.error} onRetry={refresh} /> : null}
      {data && data.length === 0 ? (
        <List.EmptyView
          icon={{ source: Icon.CheckCircle, tintColor: Color.Green }}
          title={problems ? "No Problems" : "No Activity"}
          description={problems ? "No warnings or errors match." : "Nothing matches this filter."}
          actions={
            <ActionPanel>
              {toggle}
              <Action.OpenInBrowser
                title="Open Activity in Shipshape"
                url={activityUrl(dashboard, { kind, problems, q: search })}
              />
              <CommonActions onRefresh={refresh} />
            </ActionPanel>
          }
        />
      ) : null}
      {data?.map((row) => (
        <List.Item
          key={row.id}
          icon={levelIcon(row.level)}
          title={row.message}
          subtitle={row.stack ? `${row.stack}${row.service ? `/${row.service}` : ""}` : undefined}
          accessories={[
            ...(row.count > 1 ? [{ text: `×${row.count}` }] : []),
            toneTag(row.kind, activityTone(row.level)),
            { date: new Date(row.lastAt ?? row.at) },
          ]}
          detail={<List.Item.Detail markdown={activityMarkdown(row)} />}
          actions={
            <ActionPanel>
              <Action.OpenInBrowser
                title="Open Activity in Shipshape"
                url={activityUrl(dashboard, { kind: row.kind, problems })}
              />
              {row.stack && row.service ? (
                <Action.OpenInBrowser
                  title="Open Service Page"
                  url={servicePageUrl(dashboard, row.stack, row.service)}
                  shortcut={Keyboard.Shortcut.Common.Open}
                />
              ) : null}
              {toggle}
              <Action.CopyToClipboard
                title="Copy Message"
                content={row.detail ? `${row.message}\n${row.detail}` : row.message}
                shortcut={Keyboard.Shortcut.Common.Pin}
              />
              <CommonActions onRefresh={refresh} />
            </ActionPanel>
          }
        />
      ))}
    </List>
  );
}
