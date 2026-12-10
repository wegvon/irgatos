import { useEffect, useRef } from "react";
import type { RecentProject } from "../../features/projects/model/recents";
import {
  buildSemanticIndex,
  indexableProjects,
  loadSemanticAutoRefresh,
  loadSemanticIndexStatus,
  loadSemanticSearchSettings,
  pickNextDueSemanticProject,
  subscribeSemanticAutoRefresh,
  type SemanticAutoRefreshSettings,
  type SemanticIndexStatus,
  type SemanticSearchSettings,
} from "../../features/settings/model/semanticSearch";
import { subscribeDutyTick } from "../../platform/tauri/duty";

const OWNER = "__irgatSemanticIndexScheduler";
type OwnedWindow = Window & { [OWNER]?: symbol };

export type SemanticSchedulerDeps = {
  loadServiceSettings: () => Promise<SemanticSearchSettings>;
  loadStatuses: (roots: string[]) => Promise<SemanticIndexStatus[]>;
  buildIndex: (root: string, rebuild: boolean) => Promise<void>;
};

const defaultDeps: SemanticSchedulerDeps = {
  loadServiceSettings: loadSemanticSearchSettings,
  loadStatuses: loadSemanticIndexStatus,
  buildIndex: buildSemanticIndex,
};

/**
 * Runs a single periodic semantic-index scheduling pass.
 * Starts at most one incremental index job at a time across all eligible
 * local and remote projects so the embedding server and SSH hosts stay calm.
 */
export async function runSemanticSchedulerTickOnce(params: {
  projects: readonly string[];
  autoRefresh: SemanticAutoRefreshSettings;
  attemptedAt: Map<string, number>;
  now?: number;
  deps?: SemanticSchedulerDeps;
}): Promise<string | null> {
  const {
    projects,
    autoRefresh,
    attemptedAt,
    now = Date.now(),
    deps = defaultDeps,
  } = params;

  if (autoRefresh.intervalMinutes <= 0 || projects.length === 0) return null;

  let service: SemanticSearchSettings;
  try {
    service = await deps.loadServiceSettings();
  } catch {
    return null;
  }
  if (!service.enabled || !service.endpoint || !service.hasKey) return null;

  let statuses: SemanticIndexStatus[];
  try {
    statuses = await deps.loadStatuses([...projects]);
  } catch {
    return null;
  }

  const nextRoot = pickNextDueSemanticProject({
    statuses,
    settings: autoRefresh,
    now,
    failedAt: attemptedAt,
  });
  if (!nextRoot) return null;

  // Record attempt time before starting so a remote project that fails before
  // persisting a scope row never spins in a 30s retry loop.
  attemptedAt.set(nextRoot, now);
  try {
    await deps.buildIndex(nextRoot, false);
    return nextRoot;
  } catch (error) {
    console.warn("[semantic-index-scheduler]", nextRoot, error);
    return null;
  }
}

/**
 * Periodically keeps every listed project's semantic code index fresh in the
 * background using the native 24/7 duty heartbeat (immune to macOS App Nap).
 */
export function useSemanticIndexScheduler(
  cwd: string | undefined,
  recents: readonly RecentProject[] | undefined,
) {
  const projectsRef = useRef<string[]>([]);
  projectsRef.current = indexableProjects(
    cwd,
    recents ? [...recents] : undefined,
  );

  useEffect(() => {
    const token = Symbol("semantic-index-scheduler");
    (window as OwnedWindow)[OWNER] = token;
    const isOwner = () => (window as OwnedWindow)[OWNER] === token;

    let inFlight = false;
    const attemptedAt = new Map<string, number>();

    const tick = () => {
      if (!isOwner() || inFlight) return;
      const autoRefresh = loadSemanticAutoRefresh();
      if (autoRefresh.intervalMinutes <= 0) return;
      const projects = projectsRef.current;
      if (projects.length === 0) return;

      inFlight = true;
      void runSemanticSchedulerTickOnce({
        projects,
        autoRefresh,
        attemptedAt,
      })
        .catch((error) => console.warn("[semantic-index-scheduler]", error))
        .finally(() => {
          inFlight = false;
        });
    };

    const stopDuty = subscribeDutyTick(tick);
    const stopSettings = subscribeSemanticAutoRefresh(tick);

    return () => {
      stopDuty();
      stopSettings();
      if ((window as OwnedWindow)[OWNER] === token) {
        delete (window as OwnedWindow)[OWNER];
      }
    };
  }, []);
}
