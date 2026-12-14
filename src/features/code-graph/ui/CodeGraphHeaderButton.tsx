import { useMemo, useState } from "react";
import { projectName } from "../../../shared/lib/paths";
import { GitFork } from "../../../shared/ui/icons";
import {
  buildCodeGraph,
  codeGraphHost,
  installCodeGraph,
  isCodeGraphProject,
  type CodeGraphEnv,
  type CodeGraphStatus,
} from "../model/codeGraph";
import { useCodeGraphStatus } from "../model/useCodeGraphStatus";
import { CodeGraphViewerModal } from "./CodeGraphViewerModal";

export type HeaderAction =
  | "view"
  | "build"
  | "install"
  | "wait"
  | "updateHost"
  | "offline";

/** What one click on the header button does. `env` is Graphify where the
 * project is built: this Mac, or its machine. */
export function codeGraphHeaderAction(
  status: CodeGraphStatus | undefined,
  env: CodeGraphEnv | null | undefined,
): HeaderAction {
  if (
    status?.state === "hostUnsupported" ||
    env?.hostState === "hostUnsupported"
  )
    return "updateHost";
  if (status?.state === "hostOffline" || env?.hostState === "hostOffline")
    return status?.hasHtml ? "view" : "offline";
  // Not known yet: a click must never install over an existing Graphify.
  if (!env || status?.state === "building" || env.installing) return "wait";
  if (status?.hasHtml) return "view";
  return env?.installed ? "build" : "install";
}

const TITLE: Record<HeaderAction, string> = {
  view: "Open code graph",
  build: "Build code graph",
  install: "Install Graphify to build a code graph",
  wait: "Code graph is building…",
  updateHost:
    "Update Host gerekli: update this machine's Irgatos Host in Settings > Connections",
  offline: "This project's machine is offline",
};

/** The active project's code graph, on this Mac or on a connected machine,
 * one click away in the title bar. */
export function CodeGraphHeaderButton({ cwd }: { cwd: string }) {
  const host = codeGraphHost(cwd);
  const roots = useMemo(() => (isCodeGraphProject(cwd) ? [cwd] : []), [cwd]);
  const hosts = useMemo(() => (host ? [host] : []), [host]);
  const { settings, env, hostEnvs, statuses } = useCodeGraphStatus(
    roots,
    hosts,
  );
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const status = statuses[cwd];
  if (roots.length === 0 || !settings?.enabled) return null;
  const action = codeGraphHeaderAction(status, host ? hostEnvs[host] : env);
  const onClick = () => {
    setError(null);
    if (action === "view") return setOpen(true);
    if (action === "updateHost" || action === "offline")
      return setError(TITLE[action]);
    const start =
      action === "build"
        ? buildCodeGraph(cwd)
        : action === "install"
          ? installCodeGraph(host ?? undefined)
          : null;
    start?.catch((reason: unknown) =>
      setError(reason instanceof Error ? reason.message : String(reason)),
    );
  };
  const dot =
    action === "wait"
      ? "bg-amber-400 animate-pulse"
      : status?.state === "ready"
        ? "bg-emerald-500"
        : status?.state === "error"
          ? "bg-red-400"
          : action === "updateHost" || action === "offline"
            ? "bg-content/30"
            : "";
  return (
    <>
      <button
        type="button"
        aria-label={TITLE[action]}
        title={error ?? `${TITLE[action]} · ${projectName(cwd)}`}
        data-tauri-drag-region="false"
        data-code-graph-state={status?.state ?? "none"}
        onClick={onClick}
        className="relative grid size-6 place-items-center rounded-md text-content/60 hover:bg-content/8 hover:text-content"
      >
        <GitFork className="size-3.5" strokeWidth={1.75} />
        {dot ? (
          <span
            className={`absolute right-0.5 top-0.5 size-1.5 rounded-full ${dot}`}
          />
        ) : null}
      </button>
      {open && status ? (
        <CodeGraphViewerModal status={status} onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
}
