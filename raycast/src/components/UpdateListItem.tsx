import { List } from "@raycast/api";
import { getDashboardUrl } from "../config.ts";
import type { UpdateOps } from "../hooks.ts";
import { updateMarkdown, updateTitle, versionText } from "../lib/present.ts";
import type { UpdateDetail, UpdateView } from "../lib/types.ts";
import { updateAccessories, updateIcon, updateMetadata } from "../ui.tsx";
import { UpdateActionPanel } from "./UpdateActions.tsx";

export const updateItemId = (id: number) => `update-${id}`;

/** Parse a List selection id back to an update id. */
export function parseUpdateItemId(id: string | null | undefined): number | undefined {
  const m = /^update-(\d+)$/.exec(id ?? "");
  return m ? Number(m[1]) : undefined;
}

/**
 * One update row with a detail pane. The pane renders at once from the list data; `detail` (get_update,
 * loaded for the selected row only) adds the timeline and compose diff when it arrives.
 */
export function UpdateListItem(props: {
  update: UpdateView;
  detail?: UpdateDetail;
  ops: UpdateOps;
  onRefresh: () => void;
  accessories?: List.Item.Accessory[];
  subtitle?: string;
  actionsExtra?: React.ReactNode;
}) {
  const { update, detail } = props;
  const dashboard = getDashboardUrl();
  const loaded = detail && detail.id === update.id ? detail : undefined;
  return (
    <List.Item
      id={updateItemId(update.id)}
      icon={updateIcon(update)}
      title={updateTitle(update)}
      subtitle={props.subtitle ?? versionText(update)}
      keywords={[update.image, update.stack, update.service, update.magnitude, update.cls]}
      accessories={props.accessories ?? updateAccessories(update)}
      detail={
        <List.Item.Detail
          markdown={updateMarkdown(loaded ?? update, loaded)}
          metadata={updateMetadata(update, dashboard)}
        />
      }
      actions={
        <UpdateActionPanel
          update={update}
          detail={loaded}
          ops={props.ops}
          onRefresh={props.onRefresh}
          extra={props.actionsExtra}
        />
      }
    />
  );
}
