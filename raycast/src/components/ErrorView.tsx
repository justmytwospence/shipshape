import {
  Action,
  ActionPanel,
  Color,
  Icon,
  List,
  openExtensionPreferences,
  useNavigation,
  Keyboard,
} from "@raycast/api";
import { authMode } from "../config.ts";
import { classifyError, type ClassifiedError } from "../lib/errors.ts";
import { SignInView } from "./SignIn.tsx";

export function SignInAction(props: { onSignedIn: () => void }) {
  return (
    <Action.Push
      title="Sign in"
      icon={Icon.Key}
      target={<SignInPush onSignedIn={props.onSignedIn} />}
      shortcut={{ modifiers: ["cmd"], key: "i" }}
    />
  );
}

function SignInPush(props: { onSignedIn: () => void }) {
  const { pop } = useNavigation();
  return (
    <SignInView
      onSignedIn={() => {
        pop();
        props.onSignedIn();
      }}
    />
  );
}

const ICON: Record<ClassifiedError["kind"], { source: Icon; tintColor: Color }> = {
  "signed-out": { source: Icon.Key, tintColor: Color.Orange },
  offline: { source: Icon.WifiDisabled, tintColor: Color.Orange },
  config: { source: Icon.Gear, tintColor: Color.Orange },
  forbidden: { source: Icon.Lock, tintColor: Color.Red },
  oauth: { source: Icon.Key, tintColor: Color.Red },
  error: { source: Icon.ExclamationMark, tintColor: Color.Red },
};

/** The empty view every list shows when its request failed and there is nothing cached to show. */
export function ErrorEmptyView(props: { error: unknown; onRetry: () => void; extraActions?: React.ReactNode }) {
  const mode = authMode();
  const c = classifyError(props.error, mode);
  const canSignIn = c.kind === "signed-out" && mode === "oauth";
  return (
    <List.EmptyView
      icon={ICON[c.kind]}
      title={c.title}
      description={c.description}
      actions={
        <ActionPanel>
          {canSignIn ? <SignInAction onSignedIn={props.onRetry} /> : null}
          {c.kind === "config" || c.kind === "oauth" || (c.kind === "signed-out" && !canSignIn) ? (
            <Action title="Open Extension Preferences" icon={Icon.Gear} onAction={openExtensionPreferences} />
          ) : null}
          <Action
            title="Retry"
            icon={Icon.ArrowClockwise}
            onAction={props.onRetry}
            shortcut={Keyboard.Shortcut.Common.Refresh}
          />
          {props.extraActions}
          {!canSignIn && c.kind !== "config" ? (
            <Action title="Open Extension Preferences" icon={Icon.Gear} onAction={openExtensionPreferences} />
          ) : null}
        </ActionPanel>
      }
    />
  );
}

/** Whether cached data should be hidden: never show a signed-out user the previous session's data. */
export function isSignedOutError(error: unknown): boolean {
  return !!error && classifyError(error, authMode()).kind === "signed-out";
}
