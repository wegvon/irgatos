import { createContext, useContext, type ReactNode } from "react";
import { Check, RefreshCw } from "../../../shared/ui/icons";
import { useProjectSyncStatus, type ProjectSyncApi } from "./useProjectSyncStatus";

const ProjectSyncContext = createContext<ProjectSyncApi | undefined>(undefined);

/** Runs the rail's Mac ↔ remote sync checks once for every row below it. */
export function ProjectSyncProvider({ paths, children }: { paths: readonly string[]; children: ReactNode }) {
  const sync = useProjectSyncStatus(paths);
  return (
    <ProjectSyncContext.Provider value={sync}>
      {children}
      {sync.element}
    </ProjectSyncContext.Provider>
  );
}

const TONE = {
  synced: "text-emerald-500/80",
  out_of_sync: "text-amber-400",
  syncing: "text-content/55",
} as const;

/** A project row's sync state; nothing for local-only or unreachable projects. */
export function ProjectSyncBadge({ path, sync }: { path: string; sync?: ProjectSyncApi }) {
  const context = useContext(ProjectSyncContext);
  const api = sync ?? context;
  const status = api?.statusFor(path);
  if (!api || !status) return null;
  const Icon = status.state === "synced" ? Check : RefreshCw;
  return (
    <button
      type="button"
      data-no-drag
      data-sync-state={status.state}
      title={status.title}
      aria-label={status.title}
      aria-busy={status.state === "syncing" || undefined}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        if (status.state !== "syncing") void api.syncNow(path);
      }}
      className={`grid size-5 shrink-0 place-items-center self-center rounded-sm hover:bg-content/8 group-hover:mr-6 group-has-[:focus-visible]:mr-6 ${TONE[status.state]}`}
    >
      <Icon
        className={`size-3 ${status.state === "syncing" ? "animate-spin motion-reduce:animate-none" : ""}`}
        strokeWidth={1.75}
        aria-hidden="true"
      />
    </button>
  );
}
