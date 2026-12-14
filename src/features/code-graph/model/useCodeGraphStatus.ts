import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  CODE_GRAPH_INSTALL_EVENT,
  CODE_GRAPH_PROGRESS_EVENT,
  loadCodeGraphEnv,
  loadCodeGraphSettings,
  loadCodeGraphStatus,
  codeGraphHost,
  subscribeCodeGraphChanged,
  type CodeGraphEnv,
  type CodeGraphSettings,
  type CodeGraphStatus,
} from "./codeGraph";

export type InstallEvent = {
  state: "running" | "done" | "error";
  message?: string;
};

/** How often a machine's build or install is checked while it runs: its
 * progress events reach the desktop only through an open session stream. */
export const REMOTE_POLL_MS = 3_000;

/** Whether something runs on a machine that only polling will notice. */
export function remoteWorkRunning(
  statuses: Record<string, CodeGraphStatus>,
  hostEnvs: Record<string, CodeGraphEnv>,
) {
  return (
    Object.values(statuses).some(
      (status) => status.state === "building" && !!codeGraphHost(status.root),
    ) || Object.values(hostEnvs).some((env) => env.installing)
  );
}

/**
 * Settings, Graphify install state (on this Mac and on each of `hosts`,
 * environment ids) and the statuses of `roots`, kept current by build and
 * install events, and by polling while a machine works. Failures leave the
 * last known values.
 */
export function useCodeGraphStatus(
  roots: readonly string[],
  hosts: readonly string[] = [],
) {
  const [settings, setSettings] = useState<CodeGraphSettings | null>(null);
  const [env, setEnv] = useState<CodeGraphEnv | null>(null);
  const [hostEnvs, setHostEnvs] = useState<Record<string, CodeGraphEnv>>({});
  const [statuses, setStatuses] = useState<Record<string, CodeGraphStatus>>({});
  const [installError, setInstallError] = useState<string | null>(null);
  const rootsKey = roots.join("\n");
  const hostsKey = hosts.join("\n");
  const rootsRef = useRef(roots);
  rootsRef.current = roots;
  const hostsRef = useRef(hosts);
  hostsRef.current = hosts;

  const refresh = useCallback(() => {
    void loadCodeGraphSettings().then(setSettings, () => {});
    void loadCodeGraphEnv().then(setEnv, () => {});
    for (const host of hostsRef.current)
      void loadCodeGraphEnv(host).then(
        (value) => setHostEnvs((prev) => ({ ...prev, [host]: value })),
        () => {},
      );
    const list = [...rootsRef.current];
    if (list.length === 0) return;
    void loadCodeGraphStatus(list).then(
      (items) =>
        setStatuses(Object.fromEntries(items.map((item) => [item.root, item]))),
      () => {},
    );
  }, []);

  useEffect(refresh, [refresh, rootsKey, hostsKey]);

  const polling = remoteWorkRunning(statuses, hostEnvs);
  useEffect(() => {
    if (!polling) return;
    const timer = window.setInterval(refresh, REMOTE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [polling, refresh]);

  useEffect(() => {
    let disposed = false;
    const stops: (() => void)[] = [subscribeCodeGraphChanged(refresh)];
    const track = (promise: Promise<() => void>) =>
      promise.then(
        (stop) => (disposed ? stop() : stops.push(stop)),
        () => {},
      );
    track(listen(CODE_GRAPH_PROGRESS_EVENT, refresh));
    track(
      listen<InstallEvent>(CODE_GRAPH_INSTALL_EVENT, (event) => {
        setInstallError(
          event.payload.state === "error"
            ? (event.payload.message ?? "Install failed")
            : null,
        );
        refresh();
      }),
    );
    return () => {
      disposed = true;
      stops.forEach((stop) => stop());
    };
  }, [refresh]);

  return {
    settings,
    setSettings,
    env,
    hostEnvs,
    statuses,
    installError,
    setInstallError,
    refresh,
  };
}
