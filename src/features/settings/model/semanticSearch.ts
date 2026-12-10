import { invoke } from "@tauri-apps/api/core";
import { pathKey } from "../../../shared/lib/paths";
import { parseRemotePath } from "../../connections/model/remoteProjects";
import { looksLikeProject } from "../../projects/model/recents";

/** Emitted by the indexer while a project is being embedded and when it stops. */
export const SEMANTIC_INDEX_EVENT = "semantic-index:progress";

export const SEMANTIC_AUTO_REFRESH_KEY = "irgat.semanticSearch.autoRefresh.v1";
export const SEMANTIC_AUTO_REFRESH_EVENT = "irgat:semantic-search-auto-refresh";

export type SemanticAutoRefreshSettings = {
  /** 0 = off; otherwise minutes between automatic incremental passes per project. */
  intervalMinutes: number;
  /** Also periodically index projects on connected remote SSH hosts. */
  includeRemote: boolean;
  /** Automatically index listed projects that do not have an index yet. */
  indexUnindexed: boolean;
};

export const SEMANTIC_AUTO_REFRESH_PRESETS = [
  { minutes: 0, label: "Kapalı" },
  { minutes: 15, label: "15 dk" },
  { minutes: 30, label: "30 dk" },
  { minutes: 60, label: "1 saat" },
  { minutes: 180, label: "3 saat" },
  { minutes: 360, label: "6 saat" },
] as const;

export function defaultSemanticAutoRefresh(): SemanticAutoRefreshSettings {
  return {
    intervalMinutes: 30,
    includeRemote: true,
    indexUnindexed: true,
  };
}

export function parseSemanticAutoRefresh(
  raw: unknown,
): SemanticAutoRefreshSettings {
  const defaults = defaultSemanticAutoRefresh();
  if (!raw || typeof raw !== "object") return defaults;
  const record = raw as Record<string, unknown>;
  const rawMinutes = record.intervalMinutes;
  const intervalMinutes =
    typeof rawMinutes === "number" &&
    Number.isFinite(rawMinutes) &&
    rawMinutes >= 0
      ? Math.min(1440, Math.round(rawMinutes))
      : defaults.intervalMinutes;
  const includeRemote =
    typeof record.includeRemote === "boolean"
      ? record.includeRemote
      : defaults.includeRemote;
  const indexUnindexed =
    typeof record.indexUnindexed === "boolean"
      ? record.indexUnindexed
      : defaults.indexUnindexed;
  return { intervalMinutes, includeRemote, indexUnindexed };
}

let cachedAutoRefresh: SemanticAutoRefreshSettings | undefined;

export function loadSemanticAutoRefresh(): SemanticAutoRefreshSettings {
  if (cachedAutoRefresh) return cachedAutoRefresh;
  try {
    const raw =
      typeof localStorage === "undefined"
        ? null
        : localStorage.getItem(SEMANTIC_AUTO_REFRESH_KEY);
    cachedAutoRefresh = raw
      ? parseSemanticAutoRefresh(JSON.parse(raw))
      : defaultSemanticAutoRefresh();
  } catch {
    cachedAutoRefresh = defaultSemanticAutoRefresh();
  }
  return cachedAutoRefresh;
}

export function saveSemanticAutoRefresh(
  next: SemanticAutoRefreshSettings,
): SemanticAutoRefreshSettings {
  const normalized = parseSemanticAutoRefresh(next);
  cachedAutoRefresh = normalized;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(
        SEMANTIC_AUTO_REFRESH_KEY,
        JSON.stringify(normalized),
      );
    }
  } catch {
    // Ignore storage quota / private-mode errors.
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(SEMANTIC_AUTO_REFRESH_EVENT));
  }
  return normalized;
}

export function subscribeSemanticAutoRefresh(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onEvent = () => {
    cachedAutoRefresh = undefined;
    onChange();
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key && event.key !== SEMANTIC_AUTO_REFRESH_KEY) return;
    cachedAutoRefresh = undefined;
    onChange();
  };
  window.addEventListener(SEMANTIC_AUTO_REFRESH_EVENT, onEvent);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(SEMANTIC_AUTO_REFRESH_EVENT, onEvent);
    window.removeEventListener("storage", onStorage);
  };
}

export function resetSemanticAutoRefreshCache() {
  cachedAutoRefresh = undefined;
}

/** Rust stores `updated_at` in Unix seconds; normalize both seconds and ms. */
export function toSemanticEpochMs(timestamp: number): number {
  return timestamp < 1_000_000_000_000 ? timestamp * 1000 : timestamp;
}

/** Relative Turkish timestamp shown under each indexed project. */
export function formatSemanticUpdatedAt(
  updatedAt: number | null,
  now = Date.now(),
): string | null {
  if (updatedAt == null || !Number.isFinite(updatedAt) || updatedAt <= 0) {
    return null;
  }
  const diffMs = Math.max(0, now - toSemanticEpochMs(updatedAt));
  if (diffMs < 60_000) return "Az önce";
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 60) return `${minutes} dk önce`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} saat önce`;
  const days = Math.floor(hours / 24);
  return `${days} gün önce`;
}

export type SemanticSearchSettings = {
  enabled: boolean;
  endpoint: string;
  hasKey: boolean;
};

export type SemanticIndexProgress = {
  totalFiles: number;
  doneFiles: number;
  totalChunks: number;
  doneChunks: number;
  removedFiles: number;
};

export type SemanticIndexState = "none" | "indexing" | "partial" | "complete";

export type SemanticIndexStatus = {
  root: string;
  state: SemanticIndexState;
  files: number;
  chunks: number;
  progress: SemanticIndexProgress | null;
  updatedAt: number | null;
  lastError: string | null;
};

export function loadSemanticSearchSettings() {
  return invoke<SemanticSearchSettings>("semantic_index_settings");
}

/** `key`: undefined keeps the stored key, "" removes it. */
export function saveSemanticSearchSettings(settings: {
  enabled: boolean;
  endpoint: string;
  key?: string;
}) {
  return invoke<SemanticSearchSettings>("semantic_index_save_settings", {
    enabled: settings.enabled,
    endpoint: settings.endpoint,
    key: settings.key ?? null,
  });
}

export function loadSemanticIndexStatus(roots: string[]) {
  return invoke<SemanticIndexStatus[]>("semantic_index_status", { roots });
}

export function buildSemanticIndex(root: string, rebuild: boolean) {
  return invoke<void>("semantic_index_build", { root, rebuild });
}

export function cancelSemanticIndex(root: string) {
  return invoke<void>("semantic_index_cancel", { root });
}

export function removeSemanticIndex(root: string) {
  return invoke<void>("semantic_index_remove", { root });
}

/** Whether agents in `cwd` can use semantic code search right now. */
export function semanticIndexAvailable(cwd: string) {
  return invoke<boolean>("semantic_index_available", { cwd }).catch(
    () => false,
  );
}

const hinted = new Set<string>();

/**
 * True the first time a session takes a turn in an indexed project during
 * this app run, so the agent hears about code search once, not every turn.
 */
export async function claimCodeSearchHint(sessionId: string, cwd: string) {
  if (hinted.has(sessionId)) return false;
  const available = await semanticIndexAvailable(cwd);
  if (available) hinted.add(sessionId);
  return available;
}

export function forgetSemanticSearchHint(sessionId: string): void {
  hinted.delete(sessionId);
}

/** The open project first, then recent ones, each once. */
export function indexableProjects(
  cwd: string | undefined,
  recents: { path: string }[] | undefined,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const path of [cwd, ...(recents ?? []).map((entry) => entry.path)]) {
    if (!path || !looksLikeProject(path)) continue;
    const key = pathKey(path);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(path);
  }
  return out;
}

const count = (n: number, one: string, many: string) =>
  `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** One line under a project's name in Settings. */
export function semanticIndexSummary(status: SemanticIndexStatus): string {
  const indexed = count(status.files, "file", "files");
  switch (status.state) {
    case "none":
      return "Not indexed";
    case "indexing": {
      const progress = status.progress;
      if (!progress || progress.totalFiles === 0)
        return `Checking for changes · ${indexed} indexed`;
      const percent = progress.totalChunks
        ? Math.floor((progress.doneChunks / progress.totalChunks) * 100)
        : 0;
      return `Indexing ${percent}% · ${progress.doneFiles} of ${count(progress.totalFiles, "changed file", "changed files")}`;
    }
    case "partial":
      return status.lastError
        ? `Partial · ${indexed} · stopped: ${status.lastError}`
        : `Partial · ${indexed}`;
    case "complete":
      return `Indexed · ${indexed}, ${count(status.chunks, "chunk", "chunks")}`;
  }
}

/** Same as `semanticIndexSummary`, with relative last-updated time appended. */
export function semanticIndexSummaryWithTime(
  status: SemanticIndexStatus,
  now = Date.now(),
): string {
  const base = semanticIndexSummary(status);
  if (status.state === "none" || status.state === "indexing") return base;
  const rel = formatSemanticUpdatedAt(status.updatedAt, now);
  return rel ? `${base} · ${rel}` : base;
}

/**
 * Picks at most one due project for sequential periodic indexing.
 *
 * Returns `null` if scheduling is disabled, if any project is currently indexing,
 * or if every eligible project is still fresh (or in failure cooldown).
 * Stale already-indexed projects run before unindexed ones so fast incremental
 * refreshes are never starved behind a large first-time index.
 */
export function pickNextDueSemanticProject(params: {
  statuses: readonly SemanticIndexStatus[];
  settings: SemanticAutoRefreshSettings;
  now?: number;
  failedAt?: ReadonlyMap<string, number>;
}): string | null {
  const { statuses, settings, now = Date.now(), failedAt } = params;
  if (settings.intervalMinutes <= 0) return null;
  if (statuses.some((item) => item.state === "indexing")) return null;

  const intervalMs = settings.intervalMinutes * 60_000;
  let bestStale: { root: string; lastMs: number } | null = null;
  let firstUnindexed: string | null = null;

  for (const item of statuses) {
    if (!settings.includeRemote && Boolean(parseRemotePath(item.root))) {
      continue;
    }
    const lastFailure = failedAt?.get(item.root);
    if (lastFailure !== undefined && now - lastFailure < intervalMs) {
      continue;
    }
    if (item.state === "none") {
      if (settings.indexUnindexed && firstUnindexed === null) {
        firstUnindexed = item.root;
      }
      continue;
    }
    const lastMs = item.updatedAt ? toSemanticEpochMs(item.updatedAt) : 0;
    if (lastMs === 0 || now - lastMs >= intervalMs) {
      if (!bestStale || lastMs < bestStale.lastMs) {
        bestStale = { root: item.root, lastMs };
      }
    }
  }

  return bestStale?.root ?? firstUnindexed;
}

/** The one-time hint that tells an agent the search exists. */
export function codeSearchContext(cli: string) {
  return `<code_search>\nThis project has a semantic code index. To find code by meaning or by name, run \`${cli} code.search --json '{"query":"<what you are looking for>","limit":8}'\`. Ask in plain language, in any language, and include identifiers you know. It returns file paths with line ranges; read those lines before relying on them. It is read-only and needs no other app access.\n</code_search>`;
}
