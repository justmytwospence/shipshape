import { Action, ActionPanel, Detail, Icon } from "@raycast/api";
import { useCallback } from "react";
import { getDashboardUrl } from "../config.ts";
import { useUpdateOps } from "../hooks.ts";
import { updateMarkdown, updateTitle } from "../lib/present.ts";
import { updatePageUrl } from "../lib/urls.ts";
import { useUpdateDetail } from "../queries.ts";
import { UpdateActionPanel } from "./UpdateActions.tsx";
import { classifyError } from "../lib/errors.ts";

/** A full-screen update, pushed from services, security and the inbox's recent list. */
export function UpdateDetailScreen(props: { id: number; title?: string }) {
  const { data, error, isLoading, revalidate } = useUpdateDetail(props.id);
  const ops = useUpdateOps(revalidate);
  const refresh = useCallback(() => revalidate(), [revalidate]);
  if (!data) {
    const c = error ? classifyError(error) : undefined;
    return (
      <Detail
        isLoading={isLoading}
        navigationTitle={props.title ?? `Update #${props.id}`}
        markdown={c ? `# ${c.title}\n\n${c.description}` : "Loading…"}
        actions={
          <ActionPanel>
            <Action.OpenInBrowser title="Open in Shipshape" url={updatePageUrl(getDashboardUrl(), props.id)} />
            <Action title="Retry" icon={Icon.ArrowClockwise} onAction={refresh} />
          </ActionPanel>
        }
      />
    );
  }
  return (
    <Detail
      isLoading={isLoading}
      navigationTitle={updateTitle(data)}
      markdown={updateMarkdown(data, data)}
      actions={<UpdateActionPanel update={data} detail={data} ops={ops} onRefresh={refresh} />}
    />
  );
}
