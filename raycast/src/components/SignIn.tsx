import {
  Action,
  ActionPanel,
  Clipboard,
  Detail,
  Icon,
  Toast,
  openExtensionPreferences,
  open,
  showToast,
  Keyboard,
} from "@raycast/api";
import { useCallback, useEffect, useRef, useState } from "react";
import { authMode, getSession } from "../config.ts";
import { classifyError } from "../lib/errors.ts";
import { DeviceFlowError, verificationTarget, type DeviceAuthorization } from "../lib/oauth.ts";

type Phase =
  | { name: "starting" }
  | { name: "waiting"; device: DeviceAuthorization; expiresAt: number }
  | { name: "done" }
  | { name: "failed"; title: string; message: string; expired?: boolean }
  | { name: "bearer" };

/**
 * Device authorization sign-in (RFC 8628): shows the user code, opens the verification page and polls
 * until the user approves it in the browser. Tokens go to LocalStorage; nothing is logged.
 */
export function SignInView(props: { onSignedIn: () => void }) {
  const { onSignedIn } = props;
  const [phase, setPhase] = useState<Phase>({ name: "starting" });
  const [attempt, setAttempt] = useState(0);
  const onSignedInRef = useRef(onSignedIn);
  onSignedInRef.current = onSignedIn;

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      let session;
      try {
        if (authMode() === "bearer") {
          setPhase({ name: "bearer" });
          return;
        }
        setPhase({ name: "starting" });
        session = await getSession().auth.startSignIn();
      } catch (error) {
        const c = classifyError(error);
        setPhase({ name: "failed", title: c.title, message: c.description });
        return;
      }
      const { device } = session;
      setPhase({ name: "waiting", device, expiresAt: Date.now() + device.expiresIn * 1000 });
      try {
        await session.complete(controller.signal);
        setPhase({ name: "done" });
        await showToast({ style: Toast.Style.Success, title: "Signed in to Shipshape" });
        onSignedInRef.current();
      } catch (error) {
        if (error instanceof DeviceFlowError && error.reason === "aborted") return;
        const expired = error instanceof DeviceFlowError && error.reason === "expired";
        setPhase({
          name: "failed",
          title: expired ? "Code Expired" : "Sign-In Failed",
          message: classifyError(error).description,
          expired,
        });
      }
    })();
    return () => controller.abort();
  }, [attempt]);

  const restart = useCallback(() => setAttempt((n) => n + 1), []);

  if (phase.name === "bearer") {
    return (
      <Detail
        navigationTitle="Sign In"
        markdown={
          "# Bearer Token Authentication\n\nThis extension is set to **Bearer token** authentication, so there is nothing to sign in to. Set the token in the extension preferences, or switch Authentication to OAuth."
        }
        actions={
          <ActionPanel>
            <Action title="Open Extension Preferences" icon={Icon.Gear} onAction={openExtensionPreferences} />
          </ActionPanel>
        }
      />
    );
  }

  if (phase.name === "waiting") {
    const { device } = phase;
    const target = verificationTarget(device);
    const host = (() => {
      try {
        return new URL(target).host;
      } catch {
        return target;
      }
    })();
    const markdown = [
      "# Sign In to Shipshape",
      "",
      "Approve this device in your browser. Confirm that the code below matches.",
      "",
      `# \`${device.userCode}\``,
      "",
      `Open **${host}**${device.verificationUriComplete ? " (the code is filled in for you)" : ` and enter the code`}, sign in, and approve. This window continues by itself.`,
      "",
      `_The code expires at ${new Date(phase.expiresAt).toLocaleTimeString()}._`,
    ].join("\n");
    return (
      <Detail
        isLoading
        navigationTitle="Sign In"
        markdown={markdown}
        actions={
          <ActionPanel>
            <Action title="Open Verification Page" icon={Icon.Globe} onAction={() => open(target)} />
            <Action.CopyToClipboard
              title="Copy Code"
              content={device.userCode}
              shortcut={{ modifiers: ["cmd"], key: "c" }}
            />
            <Action
              title="Copy Verification URL"
              icon={Icon.Link}
              onAction={() => Clipboard.copy(target)}
              shortcut={Keyboard.Shortcut.Common.Copy}
            />
            <Action
              title="Restart Sign-In"
              icon={Icon.ArrowClockwise}
              onAction={restart}
              shortcut={Keyboard.Shortcut.Common.Refresh}
            />
          </ActionPanel>
        }
      />
    );
  }

  if (phase.name === "failed") {
    return (
      <Detail
        navigationTitle="Sign In"
        markdown={`# ${phase.title}\n\n${phase.message}`}
        actions={
          <ActionPanel>
            <Action
              title={phase.expired ? "Get a New Code" : "Try Again"}
              icon={Icon.ArrowClockwise}
              onAction={restart}
            />
            <Action title="Open Extension Preferences" icon={Icon.Gear} onAction={openExtensionPreferences} />
          </ActionPanel>
        }
      />
    );
  }

  return (
    <Detail
      isLoading={phase.name === "starting"}
      navigationTitle="Sign In"
      markdown={
        phase.name === "done"
          ? "# Signed In\n\nYou can close this window."
          : "# Sign In to Shipshape\n\nRequesting a sign-in code…"
      }
    />
  );
}
