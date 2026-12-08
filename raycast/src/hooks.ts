import { Alert, confirmAlert, Icon, Color, Toast, showToast } from "@raycast/api";
import { showFailureToast } from "@raycast/utils";
import { useCallback, useEffect, useRef } from "react";
import { getSession } from "./config.ts";
import { deployProgressText, isDeployInFlight, statusOf, updateTitle, verbPresentation } from "./lib/present.ts";
import type { OperatorVerb, UpdateView } from "./lib/types.ts";

const WATCH_INTERVAL_MS = 5000;
const WATCH_LIMIT_MS = 20 * 60_000;
const DEPLOY_VERBS: ReadonlySet<OperatorVerb> = new Set<OperatorVerb>([
  "ship",
  "always-ship",
  "deploy",
  "redeploy",
  "retry",
  "rollback",
]);

export interface UpdateOps {
  /** Confirm, run a verb on an update, report the result, and refresh. */
  run(update: UpdateView, verb: OperatorVerb): Promise<void>;
  /** Poll get_update until the deploy settles, narrating progress in a toast. */
  watch(id: number, title: string): Promise<void>;
  stopWatching(): void;
}

/**
 * Mutating actions and deploy watching, shared by every view that lists updates. The poll lives only as
 * long as the view that started it: it stops when the view unmounts.
 */
export function useUpdateOps(onChanged: () => void): UpdateOps {
  const timer = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  const stopWatching = useCallback(() => {
    if (timer.current) clearInterval(timer.current);
    timer.current = undefined;
  }, []);

  useEffect(() => stopWatching, [stopWatching]);

  const watch = useCallback(
    async (id: number, title: string) => {
      stopWatching();
      const toast = await showToast({
        style: Toast.Style.Animated,
        title: `Watching ${title}`,
        message: "Waiting for the deploy to start…",
        primaryAction: {
          title: "Stop Watching",
          onAction: () => {
            stopWatching();
            toast.hide().catch(() => undefined);
          },
        },
      });
      const started = Date.now();
      let lastStatus = "";
      let busy = false;
      const tick = async () => {
        if (busy) return;
        busy = true;
        try {
          const d = await getSession().client.getUpdate(id);
          const status = statusOf(d);
          if (status.label !== lastStatus) {
            lastStatus = status.label;
            onChangedRef.current();
          }
          toast.message = deployProgressText(d);
          if (!isDeployInFlight(d)) {
            stopWatching();
            toast.style = status.tone === "bad" || status.tone === "warn" ? Toast.Style.Failure : Toast.Style.Success;
            toast.title = status.label;
            toast.primaryAction = undefined;
            onChangedRef.current();
          } else if (Date.now() - started > WATCH_LIMIT_MS) {
            stopWatching();
            toast.style = Toast.Style.Failure;
            toast.title = "Stopped watching";
            toast.message = "Still deploying after 20 minutes. Check the dashboard.";
          }
        } catch (error) {
          stopWatching();
          toast.style = Toast.Style.Failure;
          toast.title = "Lost track of the deploy";
          toast.message = error instanceof Error ? error.message : String(error);
        } finally {
          busy = false;
        }
      };
      timer.current = setInterval(() => void tick(), WATCH_INTERVAL_MS);
      void tick();
    },
    [stopWatching],
  );

  const run = useCallback(
    async (update: UpdateView, verb: OperatorVerb) => {
      const p = verbPresentation(verb, update);
      const confirmed = await confirmAlert({
        title: p.alertTitle,
        message: p.alertMessage,
        icon: p.destructive ? { source: Icon.ExclamationMark, tintColor: Color.Red } : Icon.QuestionMark,
        primaryAction: {
          title: p.label,
          style: p.destructive ? Alert.ActionStyle.Destructive : Alert.ActionStyle.Default,
        },
      });
      if (!confirmed) return;
      const name = updateTitle(update);
      const toast = await showToast({ style: Toast.Style.Animated, title: `${p.label}: ${name}…` });
      try {
        const result = await getSession().client.updateAction(update.id, verb);
        if (result.ok) {
          toast.style = Toast.Style.Success;
          toast.title = `${p.label}: ${name}`;
          toast.message = result.message;
          if (result.transient || DEPLOY_VERBS.has(verb)) {
            toast.primaryAction = { title: "Watch Progress", onAction: () => void watch(update.id, name) };
          }
        } else {
          toast.style = Toast.Style.Failure;
          toast.title = `${p.label} refused`;
          toast.message = result.message;
        }
        onChangedRef.current();
      } catch (error) {
        await toast.hide();
        await showFailureToast(error, { title: `${p.label} failed` });
      }
    },
    [watch],
  );

  return { run, watch, stopWatching };
}

export async function confirmScanNow(onDone: () => void): Promise<void> {
  const ok = await confirmAlert({
    title: "Scan Now?",
    message:
      "Scans every service now: labels from git, registries and upstream sources. It runs in the background for a few minutes instead of waiting for the nightly scan.",
    primaryAction: { title: "Scan Now" },
  });
  if (!ok) return;
  const toast = await showToast({ style: Toast.Style.Animated, title: "Requesting a scan…" });
  try {
    const r = await getSession().client.scanNow();
    toast.style = r.ok ? Toast.Style.Success : Toast.Style.Failure;
    toast.title = r.ok ? "Scan requested" : "Scan refused";
    toast.message = r.message;
    onDone();
  } catch (error) {
    await toast.hide();
    await showFailureToast(error, { title: "Scan failed" });
  }
}

export async function confirmSignOut(onDone: () => void): Promise<void> {
  const ok = await confirmAlert({
    title: "Sign Out of Shipshape?",
    message:
      "The stored OAuth tokens are removed from this Mac and the refresh token is revoked when the server supports it.",
    primaryAction: { title: "Sign Out", style: Alert.ActionStyle.Destructive },
  });
  if (!ok) return;
  try {
    await getSession().auth.signOut();
    await showToast({ style: Toast.Style.Success, title: "Signed out of Shipshape" });
    onDone();
  } catch (error) {
    await showFailureToast(error, { title: "Sign out failed" });
  }
}
