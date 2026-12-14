import { useMemo, useState } from "react";
import { projectName } from "../../../shared/lib/paths";
import { GitFork } from "../../../shared/ui/icons";
import {
  buildCodeGraph,
  installCodeGraph,
  isLocalProject,
  type CodeGraphEnv,
  type CodeGraphStatus,
} from "../model/codeGraph";
import { useCodeGraphStatus } from "../model/useCodeGraphStatus";
import { CodeGraphViewerModal } from "./CodeGraphViewerModal";

export type HeaderAction = "view" | "build" | "install" | "wait";

/** What one click on the header button does. */
export function codeGraphHeaderAction(
  status: CodeGraphStatus | undefined,
  env: CodeGraphEnv | null,
): HeaderAction {
  if (status?.state === "building" || env?.installing) return "wait";
  if (status?.hasHtml) return "view";
  return env?.installed ? "build" : "install";
}

const TITLE: Record<HeaderAction, string> = {
  view: "Open code graph",
  build: "Build code graph",
  install: "Install Graphify to build a code graph",
  wait: "Code graph is building…",
};

/** The active local project's code graph, one click away in the title bar. */
export function CodeGraphHeaderButton({ cwd }: { cwd: string }) {
  const roots = useMemo(() => (isLocalProject(cwd) ? [cwd] : []), [cwd]);
  const { settings, env, statuses } = useCodeGraphStatus(roots);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const status = statuses[cwd];
  if (roots.length === 0 || !settings?.enabled) return null;
  const action = codeGraphHeaderAction(status, env);
  const onClick = () => {
    setError(null);
    if (action === "view") return setOpen(true);
    const start =
      action === "build"
        ? buildCodeGraph(cwd)
        : action === "install"
          ? installCodeGraph()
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
