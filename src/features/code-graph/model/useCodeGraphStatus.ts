import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  CODE_GRAPH_INSTALL_EVENT,
  CODE_GRAPH_PROGRESS_EVENT,
  loadCodeGraphEnv,
  loadCodeGraphSettings,
  loadCodeGraphStatus,
  subscribeCodeGraphChanged,
  type CodeGraphEnv,
  type CodeGraphSettings,
  type CodeGraphStatus,
} from "./codeGraph";

export type InstallEvent = {
  state: "running" | "done" | "error";
  message?: string;
};

/**
 * Settings, Graphify install state and the statuses of `roots`, kept current
 * by build/install events. Failures leave the last known values.
 */
export function useCodeGraphStatus(roots: readonly string[]) {
  const [settings, setSettings] = useState<CodeGraphSettings | null>(null);
  const [env, setEnv] = useState<CodeGraphEnv | null>(null);
  const [statuses, setStatuses] = useState<Record<string, CodeGraphStatus>>({});
  const [installError, setInstallError] = useState<string | null>(null);
  const rootsKey = roots.join("\n");
  const rootsRef = useRef(roots);
  rootsRef.current = roots;

  const refresh = useCallback(() => {
    void loadCodeGraphSettings().then(setSettings, () => {});
    void loadCodeGraphEnv().then(setEnv, () => {});
    const list = [...rootsRef.current];
    if (list.length === 0) return;
    void loadCodeGraphStatus(list).then(
      (items) =>
        setStatuses(Object.fromEntries(items.map((item) => [item.root, item]))),
      () => {},
    );
  }, []);

  useEffect(refresh, [refresh, rootsKey]);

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
    statuses,
    installError,
    setInstallError,
    refresh,
  };
}
