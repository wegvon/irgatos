import type {
  ReviewFinding,
  ReviewScoreAxes,
  ReviewVerdictKind,
} from "./pipelinePrompts";
import type { PipelineMergeMethod, PipelineModelChoice } from "./pipelineSettings";

export type PipelineStatus =
  | "queued"
  | "preparing"
  | "building"
  | "verifying"
  | "reviewing"
  | "patching"
  | "publishing"
  | "ready_to_merge"
  | "merged"
  | "needs_attention"
  | "failed"
  | "cancelled";

export type PipelineMode = "implement" | "review";

export type PipelineSource =
  | { kind: "manual" }
  | {
      kind: "github_comment";
      repo: string;
      itemKind: "issue" | "pr";
      number: number;
      commentId: string;
      commentUrl: string;
      author: string;
    };

export type PipelineReviewRecord = {
  round: number;
  verdict: ReviewVerdictKind;
  summary: string;
  findings: ReviewFinding[];
  score?: number;
  dqReasons?: string[];
  axes?: ReviewScoreAxes;
  at: number;
};

export type PipelineCheckRecord = {
  command: string;
  status: "passed" | "failed" | "timedOut" | "cancelled" | "error";
  output: string;
  durationMs: number;
  at: number;
};

export type PipelinePrInfo = {
  repo: string;
  number: number;
  url: string;
  title: string;
  state: "open" | "merged" | "closed";
  mergedAt?: number;
  mergeMethod?: PipelineMergeMethod;
};

export type PipelineRun = {
  id: string;
  title: string;
  instruction: string;
  mode: PipelineMode;
  projectCwd: string;
  worktreeCwd?: string;
  branch?: string;
  baseBranch?: string;
  source: PipelineSource;
  status: PipelineStatus;
  statusDetail?: string;
  round: number;
  maxRounds: number;
  builderChoice: PipelineModelChoice;
  reviewerChoice: PipelineModelChoice;
  patcherChoice: PipelineModelChoice;
  builderSessionId?: string;
  reviewerSessionId?: string;
  reviews: PipelineReviewRecord[];
  lastCheck?: PipelineCheckRecord;
  pr?: PipelinePrInfo;
  error?: string;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
};

const RUNS_KEY = "irgat.codePipeline.runs.v1";
const SEEN_COMMENTS_KEY = "irgat.codePipeline.seenComments.v1";
const INIT_REPOS_KEY = "irgat.codePipeline.initializedRepos.v1";
const RUNS_EVENT = "irgat:code-pipeline-runs";
const MAX_RUNS = 80;
const MAX_SEEN_COMMENTS = 500;

export const ACTIVE_PIPELINE_STATUSES: ReadonlySet<PipelineStatus> = new Set([
  "queued",
  "preparing",
  "building",
  "verifying",
  "reviewing",
  "patching",
  "publishing",
]);

export function isPipelineActive(status: PipelineStatus): boolean {
  return ACTIVE_PIPELINE_STATUSES.has(status);
}

let cachedRaw: string | null | undefined;
let cachedRuns: PipelineRun[] = [];

function emitRunsChanged() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(RUNS_EVENT));
  }
}

function writeRuns(runs: PipelineRun[]) {
  const trimmed = runs.slice(0, MAX_RUNS);
  const serialized = JSON.stringify(trimmed);
  cachedRuns = trimmed;
  cachedRaw = serialized;
  try {
    localStorage.setItem(RUNS_KEY, serialized);
  } catch {
    // Keep in-memory state if storage is full/unavailable.
  }
  emitRunsChanged();
}

export function loadPipelineRuns(): PipelineRun[] {
  try {
    const raw = localStorage.getItem(RUNS_KEY);
    if (raw === cachedRaw) return cachedRuns;
    cachedRaw = raw;
    if (!raw) {
      cachedRuns = [];
      return cachedRuns;
    }
    const parsed: unknown = JSON.parse(raw);
    cachedRuns = Array.isArray(parsed)
      ? (parsed as PipelineRun[]).filter(
          (item) => Boolean(item && typeof item.id === "string" && typeof item.projectCwd === "string"),
        )
      : [];
    return cachedRuns;
  } catch {
    cachedRuns = [];
    return cachedRuns;
  }
}

export function getPipelineRun(id: string): PipelineRun | undefined {
  return loadPipelineRuns().find((run) => run.id === id);
}

export function createPipelineRun(run: PipelineRun): PipelineRun {
  const next = [run, ...loadPipelineRuns().filter((existing) => existing.id !== run.id)];
  writeRuns(next);
  return run;
}

export function updatePipelineRun(
  id: string,
  patch: Partial<PipelineRun> | ((current: PipelineRun) => PipelineRun),
): PipelineRun | undefined {
  const runs = loadPipelineRuns();
  let updated: PipelineRun | undefined;
  const next = runs.map((run) => {
    if (run.id !== id) return run;
    updated =
      typeof patch === "function"
        ? { ...patch(run), updatedAt: Date.now() }
        : { ...run, ...patch, updatedAt: Date.now() };
    return updated;
  });
  if (!updated) return undefined;
  writeRuns(next);
  return updated;
}

export function removePipelineRun(id: string) {
  const runs = loadPipelineRuns();
  const next = runs.filter((run) => run.id !== id);
  if (next.length !== runs.length) writeRuns(next);
}

export function clearFinishedPipelineRuns() {
  const next = loadPipelineRuns().filter(
    (run) => isPipelineActive(run.status) || run.status === "ready_to_merge",
  );
  writeRuns(next);
}

export function subscribePipelineRuns(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === RUNS_KEY || event.key === null) {
      cachedRaw = undefined;
      onChange();
    }
  };
  window.addEventListener(RUNS_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(RUNS_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

// GitHub comment deduplication ----------------------------------------------

function readStringSet(key: string): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function writeStringSet(key: string, items: string[], limit: number) {
  try {
    localStorage.setItem(key, JSON.stringify(items.slice(-limit)));
  } catch {
    // ignore storage errors
  }
}

export function hasSeenGithubComment(commentId: string): boolean {
  return readStringSet(SEEN_COMMENTS_KEY).includes(commentId);
}

export function markGithubCommentsSeen(commentIds: readonly string[]) {
  if (commentIds.length === 0) return;
  const existing = readStringSet(SEEN_COMMENTS_KEY);
  const seen = new Set(existing);
  const merged = [...existing];
  for (const id of commentIds) {
    if (id && !seen.has(id)) {
      seen.add(id);
      merged.push(id);
    }
  }
  writeStringSet(SEEN_COMMENTS_KEY, merged, MAX_SEEN_COMMENTS);
}

export function isRepoCommentWatcherInitialized(repo: string): boolean {
  const key = repo.trim().toLowerCase();
  return readStringSet(INIT_REPOS_KEY).includes(key);
}

export function markRepoCommentWatcherInitialized(repo: string) {
  const key = repo.trim().toLowerCase();
  if (!key) return;
  const existing = readStringSet(INIT_REPOS_KEY);
  if (existing.includes(key)) return;
  writeStringSet(INIT_REPOS_KEY, [...existing, key], 200);
}

export function resetPipelineStoreCache() {
  cachedRaw = undefined;
  cachedRuns = [];
}
