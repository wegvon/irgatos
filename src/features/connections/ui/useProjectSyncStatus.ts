import { useEffect, useMemo, useRef, useState } from "react";
import { pathKey } from "../../../shared/lib/paths";
import { isRemoteProjectPath } from "../../projects/model/recents";
import { forEachConcurrent } from "../../../shared/lib/concurrent";
import { REMOTE_MACHINE_STATUS, remoteMachineOnline, useRemoteMachines } from "../model/connections";
import {
  buildSyncStatuses,
  pairsToSync,
  readLocalGitStatus,
  type LocalGitStatus,
  type ProjectSync,
  type SyncPair,
} from "../model/projectSyncStatus";
import type { RemoteMachine } from "../model/protocol";
import { remoteProjectFor, type RemoteProject } from "../model/remoteProjects";
import {
  linkedLocalRepo,
  PROJECT_SYNC_CHANGED,
  remoteGitStatus,
  syncRemoteProject,
  withTimeout,
  type SyncSummary,
} from "../model/remoteSync";
import { useToasts } from "./useToasts";

export const REMOTE_STATUS_TIMEOUT_MS = 6_000;
export const REMOTE_STATUS_CONCURRENCY = 4;
export const SYNC_POLL_MS = 60_000;
/** A slow Mac worktree drops its badges for one round instead of stalling the rest. */
export const LOCAL_STATUS_TIMEOUT_MS = 8_000;
const DEBOUNCE_MS = 400;

type LivePair = SyncPair & { machineId: string; project: RemoteProject };
type SyncData = { pairs: LivePair[]; locals: LocalGitStatus[] };
const EMPTY: SyncData = { pairs: [], locals: [] };

/** Remote status (capped, short timeouts, offline = no status), then one batched Mac check. */
export async function loadProjectSync(paths: string[], machines: RemoteMachine[]): Promise<SyncData> {
  const targets = paths.flatMap((path) => {
    const project = remoteProjectFor(path);
    const machine = project && machines.find((entry) => entry.environmentId === project.environmentId);
    // Known-offline machines are skipped; their status event triggers a re-check.
    return project && machine && remoteMachineOnline(machine.id) !== false ? [{ path, project, machine }] : [];
  });
  const pairs: LivePair[] = new Array<LivePair>(targets.length);
  await forEachConcurrent(targets, REMOTE_STATUS_CONCURRENCY, async ({ path, project, machine }, index) => {
    const pair: LivePair = { remotePath: path, machineName: machine.name, machineId: machine.id, project };
    try {
      const remote = await withTimeout(remoteGitStatus(machine.id, project.projectId), REMOTE_STATUS_TIMEOUT_MS);
      const localPath = await withTimeout(linkedLocalRepo(project, remote.remoteUrl), REMOTE_STATUS_TIMEOUT_MS);
      pairs[index] = { ...pair, remote, localPath };
    } catch {
      pairs[index] = pair; // Offline, timed out, or a host without `projects.gitSync`: stay quiet.
    }
  });
  const linked = [...new Set(pairs.flatMap((pair) => (pair.localPath ? [pair.localPath] : [])))];
  const locals = linked.length
    ? await withTimeout(readLocalGitStatus(linked), LOCAL_STATUS_TIMEOUT_MS).catch(() => [])
    : [];
  return { pairs, locals };
}

const worst = (tones: SyncSummary["tone"][]): SyncSummary["tone"] =>
  tones.includes("error") ? "error" : tones.includes("warn") ? "warn" : "done";

/**
 * Mac ↔ remote sync badges for the rail. Idle unless the rail holds a remote
 * project; refreshes shortly after mount, on focus, after any sync or copy,
 * and every minute while the window is visible. Never throws.
 */
export function useProjectSyncStatus(paths: readonly string[]) {
  const remotePaths = paths.filter(isRemoteProjectPath);
  const key = remotePaths.join("\n");
  const enabled = remotePaths.length > 0;
  const { machines } = useRemoteMachines(enabled);
  const machinesKey = machines.map((m) => `${m.id}:${m.environmentId}:${m.name}`).join("\n");
  const machinesRef = useRef(machines);
  const refreshRef = useRef<() => Promise<void>>(async () => undefined);
  const [data, setData] = useState<SyncData>(EMPTY);
  const [syncing, setSyncing] = useState<ReadonlySet<string>>(new Set());
  const toasts = useToasts();

  useEffect(() => {
    machinesRef.current = machines;
  }, [machines]);

  useEffect(() => {
    if (!enabled) {
      setData(EMPTY);
      return;
    }
    const ids = key.split("\n");
    let alive = true;
    let running: Promise<void> | undefined;
    let queued: Promise<void> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** Resolves once a check that started after this call has landed. */
    const run = (): Promise<void> => {
      if (running) {
        queued ??= running.then(() => {
          queued = undefined;
          return alive ? run() : undefined;
        });
        return queued;
      }
      running = loadProjectSync(ids, machinesRef.current)
        .then((next) => {
          if (alive) setData(next);
        })
        .catch(() => undefined)
        .finally(() => {
          running = undefined;
        });
      return running;
    };
    // A badge click's own re-check replaces the debounced one its sync event queued.
    refreshRef.current = () => {
      clearTimeout(timer);
      return run();
    };
    const soon = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void run(), DEBOUNCE_MS);
    };
    const onVisibility = () => document.visibilityState === "visible" && soon();
    soon();
    window.addEventListener("focus", soon);
    window.addEventListener(PROJECT_SYNC_CHANGED, soon);
    window.addEventListener(REMOTE_MACHINE_STATUS, soon);
    document.addEventListener("visibilitychange", onVisibility);
    const interval = setInterval(() => document.visibilityState === "visible" && void run(), SYNC_POLL_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
      clearInterval(interval);
      window.removeEventListener("focus", soon);
      window.removeEventListener(PROJECT_SYNC_CHANGED, soon);
      window.removeEventListener(REMOTE_MACHINE_STATUS, soon);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [enabled, key, machinesKey]);

  const statuses = useMemo(() => buildSyncStatuses(data.pairs, data.locals, syncing), [data, syncing]);
  const statusFor = (path: string): ProjectSync | undefined => statuses.get(pathKey(path));

  /** A remote row syncs its own copy; a Mac row its out-of-sync linked remotes (or all). */
  const syncNow = async (path: string): Promise<void> => {
    const targets = isRemoteProjectPath(path)
      ? data.pairs.filter((pair) => pathKey(pair.remotePath) === pathKey(path))
      : (pairsToSync(data.pairs, path, data.locals) as LivePair[]);
    if (!targets.length) return;
    const busy = [path, ...targets.flatMap((pair) => [pair.remotePath, pair.localPath ?? path])];
    setSyncing((current) => new Set([...current, ...busy]));
    const id = toasts.push(`Syncing with ${targets.map((pair) => pair.machineName).join(", ")}…`);
    const results = await Promise.allSettled(
      targets.map((pair) => syncRemoteProject(pair.machineId, pair.project)),
    );
    const lines = results.map((result, index) => {
      const name = targets[index].machineName;
      if (result.status === "rejected")
        return { tone: "error" as const, text: `${name}: ${String(result.reason).replace(/^Error: /, "")}` };
      return { tone: result.value?.tone ?? "done", text: `${name}: ${result.value?.text ?? "Nothing to sync."}` };
    });
    await refreshRef.current();
    setSyncing((current) => new Set([...current].filter((entry) => !busy.includes(entry))));
    toasts.update(id, lines.map((line) => line.text).join("\n"), worst(lines.map((line) => line.tone)));
  };

  return { statusFor, syncNow, element: toasts.element };
}

export type ProjectSyncApi = ReturnType<typeof useProjectSyncStatus>;
