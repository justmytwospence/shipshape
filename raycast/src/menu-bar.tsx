import {
  getPreferenceValues,
  Icon,
  launchCommand,
  LaunchType,
  MenuBarExtra,
  open,
  openExtensionPreferences,
  Keyboard,
} from "@raycast/api";
import { authMode, getDashboardUrl } from "./config.ts";
import { classifyError } from "./lib/errors.ts";
import {
  ATTENTION_LABEL,
  attentionCount,
  inboxSections,
  menuBarTitle,
  updateTitle,
  versionText,
} from "./lib/present.ts";
import type { AttentionItem } from "./lib/types.ts";
import { inboxUrl, updatePageUrl } from "./lib/urls.ts";
import { useMenuBarInbox } from "./queries.ts";

const MAX_PER_SECTION = 8;

/**
 * One inbox call per refresh, cached by Raycast between runs. The menu bar never polls on its own: the
 * 15-minute command interval is the only trigger, plus whenever the menu is opened.
 */
export default function Command() {
  const prefs = getPreferenceValues<Preferences.MenuBar>();
  const { data, error, isLoading, revalidate } = useMenuBarInbox();
  const mode = authMode();
  const failure = error ? classifyError(error, mode) : undefined;
  const signedOut = failure?.kind === "signed-out";
  const visible = signedOut ? undefined : data;

  const count = visible ? attentionCount(visible) : 0;
  if (prefs.hideWhenEmpty && !failure && count === 0 && !isLoading) return null;
  if (prefs.hideWhenEmpty && !failure && !visible && isLoading) return null;

  let dashboard: string | undefined;
  try {
    dashboard = getDashboardUrl();
  } catch {
    dashboard = undefined;
  }
  const sections = visible ? inboxSections(visible) : undefined;
  const tooltip = failure
    ? failure.title
    : count > 0
      ? `${count} Shipshape item${count === 1 ? "" : "s"} need attention`
      : "Nothing needs attention";

  const itemsFor = (title: string, items: AttentionItem[]) =>
    items.length === 0 ? null : (
      <MenuBarExtra.Section title={title} key={title}>
        {items.slice(0, MAX_PER_SECTION).map((item) => (
          <MenuBarExtra.Item
            key={item.update.id}
            title={updateTitle(item.update)}
            subtitle={`${versionText(item.update)} · ${ATTENTION_LABEL[item.kind] ?? item.kind}`}
            onAction={() => (dashboard ? open(updatePageUrl(dashboard, item.update.id)) : undefined)}
          />
        ))}
        {items.length > MAX_PER_SECTION ? (
          <MenuBarExtra.Item
            title={`${items.length - MAX_PER_SECTION} more in the inbox…`}
            onAction={() => launchCommand({ name: "inbox", type: LaunchType.UserInitiated })}
          />
        ) : null}
      </MenuBarExtra.Section>
    );

  return (
    <MenuBarExtra
      icon={failure ? Icon.ExclamationMark : Icon.Anchor}
      title={failure ? "!" : menuBarTitle(count)}
      tooltip={tooltip}
      isLoading={isLoading}
    >
      {failure ? (
        <MenuBarExtra.Section>
          <MenuBarExtra.Item title={failure.title} subtitle={failure.description.slice(0, 80)} />
          {signedOut && mode === "oauth" ? (
            <MenuBarExtra.Item
              title="Sign In…"
              icon={Icon.Key}
              onAction={() => launchCommand({ name: "sign-in", type: LaunchType.UserInitiated })}
            />
          ) : null}
          {failure.kind === "config" || (signedOut && mode === "bearer") ? (
            <MenuBarExtra.Item
              title="Open Extension Preferences"
              icon={Icon.Gear}
              onAction={openExtensionPreferences}
            />
          ) : null}
          <MenuBarExtra.Item title="Retry" icon={Icon.ArrowClockwise} onAction={() => revalidate()} />
        </MenuBarExtra.Section>
      ) : null}
      {sections ? (
        <>
          {count === 0 ? <MenuBarExtra.Item title="Nothing needs you" icon={Icon.CheckCircle} /> : null}
          {itemsFor("Needs You", sections.needsYou)}
          {itemsFor("Broken", sections.broken)}
          {itemsFor("Ready to Deploy", sections.readyToDeploy)}
        </>
      ) : null}
      <MenuBarExtra.Section>
        <MenuBarExtra.Item
          title="Open Inbox"
          icon={Icon.Tray}
          shortcut={{ modifiers: ["cmd"], key: "i" }}
          onAction={() => launchCommand({ name: "inbox", type: LaunchType.UserInitiated })}
        />
        {dashboard ? (
          <MenuBarExtra.Item
            title="Open Dashboard"
            icon={Icon.Globe}
            shortcut={{ modifiers: ["cmd"], key: "d" }}
            onAction={() => open(inboxUrl(dashboard))}
          />
        ) : null}
        <MenuBarExtra.Item
          title="Refresh"
          icon={Icon.ArrowClockwise}
          shortcut={Keyboard.Shortcut.Common.Refresh}
          onAction={() => revalidate()}
        />
        <MenuBarExtra.Item title="Preferences…" icon={Icon.Gear} onAction={openExtensionPreferences} />
      </MenuBarExtra.Section>
    </MenuBarExtra>
  );
}
