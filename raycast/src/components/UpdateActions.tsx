import {
  Action,
  ActionPanel,
  Color,
  Icon,
  Keyboard,
  launchCommand,
  LaunchType,
  openExtensionPreferences,
} from "@raycast/api";
import { authMode, getDashboardUrl } from "../config.ts";
import { confirmScanNow, confirmSignOut, type UpdateOps } from "../hooks.ts";
import {
  isDeployInFlight,
  offeredVerbs,
  updateLinks,
  updateTitle,
  verbPresentation,
  versionText,
} from "../lib/present.ts";
import type { OperatorVerb, UpdateDetail, UpdateView } from "../lib/types.ts";
import { servicePageUrl, statusUrl, updatePageUrl } from "../lib/urls.ts";

const VERB_ICON: Record<OperatorVerb, Icon> = {
  ship: Icon.Rocket,
  "always-ship": Icon.Rocket,
  snooze: Icon.Clock,
  skip: Icon.Forward,
  deploy: Icon.Upload,
  redeploy: Icon.Repeat,
  retry: Icon.ArrowClockwise,
  rollback: Icon.Undo,
  "rerun-review": Icon.Eye,
  propose: Icon.Pencil,
  ack: Icon.Checkmark,
};

const VERB_SHORTCUT: Record<OperatorVerb, Keyboard.Shortcut> = {
  ship: { modifiers: ["ctrl"], key: "s" },
  "always-ship": { modifiers: ["ctrl"], key: "a" },
  snooze: { modifiers: ["ctrl"], key: "z" },
  skip: { modifiers: ["ctrl"], key: "x" },
  deploy: { modifiers: ["ctrl"], key: "d" },
  redeploy: { modifiers: ["ctrl"], key: "e" },
  retry: { modifiers: ["ctrl"], key: "t" },
  rollback: { modifiers: ["ctrl"], key: "b" },
  "rerun-review": { modifiers: ["ctrl"], key: "v" },
  propose: { modifiers: ["ctrl"], key: "p" },
  ack: { modifiers: ["ctrl"], key: "k" },
};

/** Refresh, scan, dashboard and sign-out: what every Shipshape list offers. */
export function CommonActions(props: { onRefresh: () => void }) {
  const dashboard = getDashboardUrl();
  return (
    <ActionPanel.Section title="Shipshape">
      <Action
        title="Refresh"
        icon={Icon.ArrowClockwise}
        onAction={props.onRefresh}
        shortcut={Keyboard.Shortcut.Common.Refresh}
      />
      <Action
        title="Scan Now"
        icon={Icon.MagnifyingGlass}
        onAction={() => confirmScanNow(props.onRefresh)}
        shortcut={Keyboard.Shortcut.Common.Duplicate}
      />
      <Action.OpenInBrowser title="Open Status Page" url={statusUrl(dashboard)} />
      {authMode() === "oauth" ? (
        <Action
          title="Sign out"
          icon={{ source: Icon.Logout, tintColor: Color.Red }}
          onAction={() => confirmSignOut(props.onRefresh)}
        />
      ) : null}
      <Action title="Open Extension Preferences" icon={Icon.Gear} onAction={openExtensionPreferences} />
    </ActionPanel.Section>
  );
}

export function OpenCommandAction(props: { name: string; title: string; icon: Icon }) {
  return (
    <Action
      title={props.title}
      icon={props.icon}
      onAction={() => launchCommand({ name: props.name, type: LaunchType.UserInitiated })}
    />
  );
}

/**
 * Everything one can do with an update. Opening it in Shipshape is the default action; mutating verbs
 * come from the server's allowed list, each behind a confirmation (see hooks.ts).
 */
export function UpdateActionPanel(props: {
  update: UpdateView;
  detail?: UpdateDetail;
  ops: UpdateOps;
  onRefresh: () => void;
  extra?: React.ReactNode;
}) {
  const { update, detail, ops } = props;
  const dashboard = getDashboardUrl();
  const verbs = offeredVerbs(detail && detail.id === update.id ? detail : update);
  const links = updateLinks(detail && detail.id === update.id ? detail : update);
  const name = updateTitle(update);
  const summary = `${name} ${versionText(update)}`;
  const inFlight = isDeployInFlight(detail && detail.id === update.id ? detail : update);
  return (
    <ActionPanel>
      <Action.OpenInBrowser title="Open in Shipshape" url={updatePageUrl(dashboard, update.id)} />
      {props.extra}
      {verbs.length > 0 ? (
        <ActionPanel.Section title="Decide">
          {verbs.map((verb) => {
            const p = verbPresentation(verb, update);
            return (
              <Action
                key={verb}
                title={p.label}
                icon={{ source: VERB_ICON[verb], tintColor: p.destructive ? Color.Red : undefined }}
                shortcut={VERB_SHORTCUT[verb]}
                onAction={() => ops.run(update, verb)}
              />
            );
          })}
        </ActionPanel.Section>
      ) : null}
      {inFlight ? (
        <Action
          title="Watch Progress"
          icon={Icon.Eye}
          onAction={() => ops.watch(update.id, name)}
          shortcut={{ modifiers: ["ctrl"], key: "w" }}
        />
      ) : null}
      <ActionPanel.Section title="Open">
        <Action.OpenInBrowser
          title="Open Service Page"
          url={servicePageUrl(dashboard, update.stack, update.service)}
          shortcut={Keyboard.Shortcut.Common.Open}
        />
        {links.length === 1 ? (
          <Action.OpenInBrowser title={links[0]!.title} url={links[0]!.url} icon={Icon.Link} />
        ) : null}
        {links.length > 1 ? (
          <ActionPanel.Submenu
            title="Release Notes and Sources"
            icon={Icon.Link}
            shortcut={Keyboard.Shortcut.Common.OpenWith}
          >
            {links.map((l) => (
              <Action.OpenInBrowser key={l.url} title={l.title} url={l.url} />
            ))}
          </ActionPanel.Submenu>
        ) : null}
      </ActionPanel.Section>
      <ActionPanel.Section title="Copy">
        <Action.CopyToClipboard title="Copy Summary" content={summary} shortcut={Keyboard.Shortcut.Common.Pin} />
        <Action.CopyToClipboard title="Copy Image and Tag" content={`${update.image}:${update.toTag}`} />
        <Action.CopyToClipboard title="Copy Update Link" content={updatePageUrl(dashboard, update.id)} />
        {update.change?.mergeCommitSha ? (
          <Action.CopyToClipboard title="Copy Merge Commit" content={update.change.mergeCommitSha} />
        ) : null}
      </ActionPanel.Section>
      <CommonActions onRefresh={props.onRefresh} />
    </ActionPanel>
  );
}
