import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef } from "react";
import {
  codeGraphAttached,
  forgetCodeGraphLaunch,
} from "../../../integrations/harness/core/sharedMcp";
import { subscribeDutyTick } from "../../../platform/tauri/duty";
import { useRemoteMachines } from "../../connections/model/connections";
import { parseRemotePath } from "../../connections/model/remoteProjects";
import {
  isLocalProject as isLocalPath,
  isRemoteProjectPath,
} from "../../projects/model/recents";
import type { HarnessId } from "../../sessions/model/session";
import { CODE_GRAPH_HARNESSES } from "./codeGraphHint";

export { CODE_GRAPH_HARNESSES, codeGraphContext } from "./codeGraphHint";

export const CODE_GRAPH_PROGRESS_EVENT = "code-graph:progress";
export const CODE_GRAPH_INSTALL_EVENT = "code-graph:install";
/** Window event fired after settings, builds or installs change. */
export const CODE_GRAPH_CHANGED_EVENT = "irgat:code-graph-changed";


export const CODE_GRAPH_REFRESH_PRESETS = [
  { minutes: 0, label: "Kapalı" },
  { minutes: 15, label: "15 dk" },
  { minutes: 30, label: "30 dk" },
  { minutes: 60, label: "1 saat" },
  { minutes: 240, label: "4 saat" },
] as const;

export type CodeGraphSettings = {
  enabled: boolean;
  autoRefreshMinutes: number;
  /** Build the open project's first graph unasked (off by default). */
  autoBuildActive?: boolean;
  /** Also refresh built graphs on connected machines (on by default). */
  includeRemote?: boolean;
};

export type CodeGraphEnv = {
  uvPath: string | null;
  graphifyPath: string | null;
  mcpPath: string | null;
  installed: boolean;
  installing: boolean;
  /** Why the last install on a machine failed. */
  installError?: string | null;
  /** Set for a machine: whether its Irgatos Host could be asked. */
  hostState?: CodeGraphHostState | null;
};

export type CodeGraphHostState = "online" | "hostOffline" | "hostUnsupported";

export type CodeGraphState =
  | "none"
  | "building"
  | "ready"
  | "error"
  /** The project's machine cannot be reached right now. */
  | "hostOffline"
  /** The project's machine runs an Irgatos Host without code graphs. */
  | "hostUnsupported";

export type CodeGraphStatus = {
  root: string;
  state: CodeGraphState;
  nodes: number;
  edges: number;
  communities: number;
  updatedAt: number | null;
  lastError: string | null;
  hasHtml: boolean;
  /** Too large for the in-app viewer. */
  htmlTooLarge?: boolean;
  hasReport: boolean;
  graphId: string | null;
};

export const loadCodeGraphSettings = () =>
  invoke<CodeGraphSettings>("code_graph_settings");

export async function saveCodeGraphSettings(settings: CodeGraphSettings) {
  const saved = await invoke<CodeGraphSettings>("code_graph_save_settings", {
    settings,
  });
  notifyCodeGraphChanged();
  return saved;
}

/** Graphify on this Mac, or with `host` (an environment id) on that machine. */
export const loadCodeGraphEnv = (host?: string) =>
  invoke<CodeGraphEnv>("code_graph_env_status", { host: host ?? null });
export const installCodeGraph = (host?: string) =>
  invoke<void>("code_graph_install", { host: host ?? null });
/** Copies a machine's graph into the viewer cache; a no-op on this Mac. */
export const prepareCodeGraphView = (root: string) =>
  invoke<void>("code_graph_prepare_view", { root });
export const loadCodeGraphStatus = (roots: string[]) =>
  invoke<CodeGraphStatus[]>("code_graph_status", { roots });
export const buildCodeGraph = (root: string, rebuild = false) =>
  invoke<void>("code_graph_build", { root, rebuild });
export const cancelCodeGraph = (root: string) =>
  invoke<void>("code_graph_cancel", { root });
export const removeCodeGraph = (root: string) =>
  invoke<void>("code_graph_remove", { root });
export const openCodeGraphInBrowser = (root: string) =>
  invoke<void>("code_graph_open_in_browser", { root });
export const codeGraphSummary = (cwd: string) =>
  invoke<string | null>("code_graph_summary", { cwd }).catch(() => null);

export function notifyCodeGraphChanged() {
  window.dispatchEvent(new Event(CODE_GRAPH_CHANGED_EVENT));
}

export function subscribeCodeGraphChanged(listener: () => void) {
  window.addEventListener(CODE_GRAPH_CHANGED_EVENT, listener);
  return () => window.removeEventListener(CODE_GRAPH_CHANGED_EVENT, listener);
}

/** A project on this Mac that can have a code graph. */
export function isLocalProject(path: string | undefined): path is string {
  return !!path && isLocalPath(path);
}

/** The machine (environment id) a `remote://` project is on, else null. */
export function codeGraphHost(path: string | undefined): string | null {
  return path ? (parseRemotePath(path)?.environmentId ?? null) : null;
}

/** A project that can have a code graph: on this Mac, or on a machine
 * (built there by its Irgatos Host). */
export function isCodeGraphProject(path: string | undefined): path is string {
  return isLocalProject(path) || (!!path && isRemoteProjectPath(path) && !!codeGraphHost(path));
}

/** The frame id the artifact scheme serves a stored graph under. */
export const codeGraphFrameId = (graphId: string) => `code-graph-${graphId}`;

const hinted = new Set<string>();

/**
 * The report excerpt the first time a session of an MCP-attached provider
 * takes a turn in a project with a ready graph during this app run; null
 * otherwise, so the agent hears about the graph once. A session whose live
 * process started without the server hears nothing until it relaunches with
 * it; one not launched yet will get it from the same check at launch.
 */
export async function claimCodeGraphHint(
  sessionId: string,
  cwd: string,
  harness: HarnessId,
): Promise<string | null> {
  if (hinted.has(sessionId) || !CODE_GRAPH_HARNESSES.includes(harness))
    return null;
  if (codeGraphAttached(sessionId) === false) return null;
  // A remote session hears about its machine's graph from that machine's
  // host (`host/code-graph.ts`), which knows whether its process got it.
  if (!isLocalProject(cwd)) return null;
  const summary = await codeGraphSummary(cwd);
  if (summary === null) return null;
  hinted.add(sessionId);
  return summary;
}

export function forgetCodeGraphHint(sessionId: string): void {
  hinted.delete(sessionId);
  forgetCodeGraphLaunch(sessionId);
}


const count = (n: number, one: string, many: string) =>
  `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

export function formatCodeGraphAge(updatedAt: number | null, now = Date.now()) {
  if (!updatedAt) return "";
  const minutes = Math.max(0, Math.floor((now - updatedAt) / 60_000));
  if (minutes < 1) return "az önce";
  if (minutes < 60) return `${minutes} dk önce`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} sa önce`;
  return `${Math.floor(hours / 24)} gün önce`;
}

/** One line under a project's name. */
export function codeGraphStatusLine(status: CodeGraphStatus, now = Date.now()) {
  const age = formatCodeGraphAge(status.updatedAt, now);
  switch (status.state) {
    case "none":
      return "No graph yet";
    case "building":
      return status.nodes
        ? `Updating · ${count(status.nodes, "node", "nodes")}`
        : "Building…";
    case "error":
      return `Failed: ${status.lastError ?? "unknown error"}`;
    case "hostOffline":
      return "Machine is offline";
    case "hostUnsupported":
      return "Update Host gerekli: this machine's Irgatos Host predates code graphs";
    case "ready": {
      const stats = `${count(status.nodes, "node", "nodes")}, ${count(status.edges, "edge", "edges")}, ${count(status.communities, "community", "communities")}`;
      const tail = [
        age,
        status.lastError ? `last update failed: ${status.lastError}` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      return tail ? `${stats} · ${tail}` : stats;
    }
  }
}

/**
 * The one project to refresh now: the stalest ready graph past the interval,
 * else the active project when it has none yet. Null while one builds.
 */
export function pickNextDueCodeGraph(params: {
  statuses: readonly CodeGraphStatus[];
  intervalMinutes: number;
  activeRoot?: string;
  now?: number;
  attemptedAt?: ReadonlyMap<string, number>;
}): string | null {
  const {
    statuses,
    intervalMinutes,
    activeRoot,
    now = Date.now(),
    attemptedAt,
  } = params;
  if (intervalMinutes <= 0) return null;
  if (statuses.some((item) => item.state === "building")) return null;
  const intervalMs = intervalMinutes * 60_000;
  const cooling = (root: string) => {
    const at = attemptedAt?.get(root);
    return at !== undefined && now - at < intervalMs;
  };
  let stale: { root: string; at: number } | null = null;
  for (const item of statuses) {
    if (item.state !== "ready" || cooling(item.root)) continue;
    const at = item.updatedAt ?? 0;
    if (now - at >= intervalMs && (!stale || at < stale.at))
      stale = { root: item.root, at };
  }
  if (stale) return stale.root;
  const active = statuses.find((item) => item.root === activeRoot);
  return active && active.state === "none" && !cooling(active.root)
    ? active.root
    : null;
}

export type CodeGraphSchedulerDeps = {
  loadSettings: () => Promise<CodeGraphSettings>;
  loadEnv: () => Promise<CodeGraphEnv>;
  loadStatuses: (roots: string[]) => Promise<CodeGraphStatus[]>;
  build: (root: string) => Promise<void>;
};

const defaultDeps: CodeGraphSchedulerDeps = {
  loadSettings: loadCodeGraphSettings,
  loadEnv: loadCodeGraphEnv,
  loadStatuses: loadCodeGraphStatus,
  build: (root) => buildCodeGraph(root, false),
};

/** One scheduler pass; starts at most one build. Never throws. */
export async function runCodeGraphTickOnce(params: {
  projects: readonly string[];
  activeRoot?: string;
  attemptedAt: Map<string, number>;
  now?: number;
  deps?: CodeGraphSchedulerDeps;
}): Promise<string | null> {
  const {
    projects,
    activeRoot,
    attemptedAt,
    now = Date.now(),
    deps = defaultDeps,
  } = params;
  if (projects.length === 0) return null;
  try {
    const settings = await deps.loadSettings();
    if (!settings.enabled || settings.autoRefreshMinutes <= 0) return null;
    // Local graphs need Graphify here; a machine's built graph shows its
    // host has it, and a failed build there only cools down.
    const localReady = (await deps.loadEnv()).installed;
    const roots = projects.filter((root) =>
      isLocalProject(root) ? localReady : settings.includeRemote !== false,
    );
    if (roots.length === 0) return null;
    const next = pickNextDueCodeGraph({
      statuses: await deps.loadStatuses(roots),
      intervalMinutes: settings.autoRefreshMinutes,
      // Only graphs the user built are refreshed unless they opted in.
      activeRoot: settings.autoBuildActive ? activeRoot : undefined,
      now,
      attemptedAt,
    });
    if (!next) return null;
    attemptedAt.set(next, now);
    await deps.build(next);
    return next;
  } catch (error) {
    console.warn("[code-graph-scheduler]", error);
    return null;
  }
}

/** The active project first, then recents, each once: local ones, and
 * those on the `connected` machines (environment ids). */
export function codeGraphProjects(
  cwd: string | undefined,
  recents: readonly { path: string }[] | undefined,
  connected: readonly string[] = [],
): string[] {
  const seen = new Set<string>();
  return [cwd, ...(recents ?? []).map((entry) => entry.path)].filter(
    (path): path is string => {
      const host = codeGraphHost(path);
      const usable = host ? connected.includes(host) : isLocalProject(path);
      if (!path || !usable || seen.has(path)) return false;
      seen.add(path);
      return true;
    },
  );
}

const OWNER = "__irgatCodeGraphScheduler";
const REMOTE_CHECK_MS = 5 * 60_000;
type OwnedWindow = Window & { [OWNER]?: symbol };

/**
 * Keeps built graphs fresh on the native duty heartbeat (on connected
 * machines too, unless turned off), and builds the active local project's
 * first graph once Graphify is installed, when asked to.
 */
export function useCodeGraphAutoRefresh(
  cwd: string | undefined,
  recents: readonly { path: string }[] | undefined,
) {
  const { machines } = useRemoteMachines();
  const projectsRef = useRef<{ list: string[]; active?: string }>({ list: [] });
  projectsRef.current = {
    list: codeGraphProjects(
      cwd,
      recents,
      machines.map((machine) => machine.environmentId),
    ),
    active: isLocalProject(cwd) ? cwd : undefined,
  };
  useEffect(() => {
    const token = Symbol(OWNER);
    (window as OwnedWindow)[OWNER] = token;
    let inFlight = false;
    let remoteAt = -Infinity;
    const attemptedAt = new Map<string, number>();
    const tick = () => {
      if ((window as OwnedWindow)[OWNER] !== token || inFlight) return;
      inFlight = true;
      // Machines are asked every few minutes, not every 30 s heartbeat.
      const remoteDue = Date.now() - remoteAt >= REMOTE_CHECK_MS;
      if (remoteDue) remoteAt = Date.now();
      void runCodeGraphTickOnce({
        projects: projectsRef.current.list.filter(
          (root) => remoteDue || !codeGraphHost(root),
        ),
        activeRoot: projectsRef.current.active,
        attemptedAt,
      }).finally(() => {
        inFlight = false;
      });
    };
    const stopDuty = subscribeDutyTick(tick);
    return () => {
      stopDuty();
      if ((window as OwnedWindow)[OWNER] === token)
        delete (window as OwnedWindow)[OWNER];
    };
  }, []);
}
