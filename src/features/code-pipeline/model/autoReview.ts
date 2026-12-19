import { projectKey } from "../../../shared/lib/paths";
import {
  gitWorktreeReviewDiff,
  homeDir,
  type GitWorktreeReviewDiff,
} from "../../../platform/tauri/fs";
import { parseRemotePath } from "../../connections/model/remoteProjects";
import { newSession, type HarnessId, type Session } from "../../sessions/model/session";
import {
  buildPatcherPrompt,
  buildReviewerPrompt,
  parseReviewVerdict,
  type ReviewFinding,
} from "./pipelinePrompts";
import {
  getRegisteredPipelineHost,
  type PipelineAgentHost,
} from "./pipelineRunner";
import {
  loadCodePipelineSettings,
  type CodePipelineSettings,
} from "./pipelineSettings";
import type { PatchRoundEffort } from "./patchRoundEffort";
import { setChildOutputCoalesce } from "../../../integrations/harness/core/child";
import {
  isSilentAutoReview,
  markSilentAutoReview,
  unmarkSilentAutoReview,
} from "./silentAutoReview";

export { isSilentAutoReview };

/** Reviewer agents running at once; later reviews wait their turn. */
export const MAX_CONCURRENT_REVIEWS = 2;
/** A headless reviewer's output reaches the WebView ~5 times a second. */
const SILENT_OUTPUT_COALESCE_MS = 200;

/**
 * Per-chat Auto Review (with per-project default on/off).
 * After a normal chat finishes a turn that actually modified code, an
 * independent Reviewer Irgat inspects the git diff and bounces findings back
 * to the chat to patch — up to `maxPatchRounds` times. Plain Q&A turns with
 * no git diff are skipped at zero LLM cost.
 */

export type SessionAutoReviewMode = "inherit" | "on" | "off";

export type AutoReviewStatus =
  | {
      state: "reviewing";
      round: number;
      maxRounds: number;
      reviewerHarness: HarnessId;
      reviewerModel: string;
      reviewerSessionId?: string;
      /** Waiting for a free reviewer slot; no agent runs yet. */
      queued?: true;
    }
  | {
      state: "patching";
      round: number;
      maxRounds: number;
      summary: string;
      findingsCount: number;
      score?: number;
      dqReasons: string[];
      reviewerHarness: HarnessId;
      reviewerModel: string;
      reviewerSessionId?: string;
    }
  | {
      state: "approved";
      round: number;
      summary: string;
      score?: number;
      reviewerHarness: HarnessId;
      reviewerModel: string;
      reviewerSessionId?: string;
    }
  | {
      state: "needs_attention";
      round: number;
      summary: string;
      findingsCount: number;
      findings: ReviewFinding[];
      score?: number;
      dqReasons: string[];
      reviewerHarness: HarnessId;
      reviewerModel: string;
      reviewerSessionId?: string;
    }
  | {
      state: "error";
      message: string;
    };

const PROJECTS_KEY = "irgat.codePipeline.autoReview.projects.v1";
const SESSIONS_KEY = "irgat.codePipeline.autoReview.sessions.v1";
const CONFIG_EVENT = "irgat:auto-review-config";
const STATUS_EVENT = "irgat:auto-review-status";
const MAX_SESSIONS = 500;

/** Sessions spawned by Code Pipeline / Auto Review itself (never recursively reviewed). */
const managedSessionIds = new Set<string>();

export function markPipelineManagedSession(sessionId: string) {
  managedSessionIds.add(sessionId);
  if (managedSessionIds.size > 1_000) {
    const first = managedSessionIds.values().next().value;
    if (first) managedSessionIds.delete(first);
  }
}

export function isPipelineManagedSession(sessionId: string): boolean {
  return managedSessionIds.has(sessionId);
}

function readMap(key: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function writeMap(key: string, map: Record<string, unknown>): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(map));
  } catch {
    return false;
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(CONFIG_EVENT));
  }
  return true;
}

export function loadProjectAutoReview(cwd: string): boolean {
  if (!cwd) return false;
  return readMap(PROJECTS_KEY)[projectKey(cwd)] === true;
}

export function listProjectAutoReview(): Record<string, boolean> {
  const raw = readMap(PROJECTS_KEY);
  const out: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "boolean") out[key] = value;
  }
  return out;
}

export function saveProjectAutoReview(cwd: string, enabled: boolean): boolean {
  if (!cwd) return false;
  const map = readMap(PROJECTS_KEY);
  map[projectKey(cwd)] = enabled;
  return writeMap(PROJECTS_KEY, map);
}

export function loadSessionAutoReview(sessionId: string): SessionAutoReviewMode {
  const raw = readMap(SESSIONS_KEY)[sessionId];
  return raw === "on" || raw === "off" ? raw : "inherit";
}

export function saveSessionAutoReview(
  sessionId: string,
  mode: SessionAutoReviewMode,
): boolean {
  const map = readMap(SESSIONS_KEY);
  if (mode === "inherit") {
    delete map[sessionId];
  } else {
    map[sessionId] = mode;
    const keys = Object.keys(map);
    if (keys.length > MAX_SESSIONS) {
      for (const old of keys.slice(0, keys.length - MAX_SESSIONS)) {
        delete map[old];
      }
    }
  }
  return writeMap(SESSIONS_KEY, map);
}

export function resolveAutoReview(
  projectEnabled: boolean,
  sessionMode: SessionAutoReviewMode,
): boolean {
  if (sessionMode === "on") return true;
  if (sessionMode === "off") return false;
  return projectEnabled;
}

export function subscribeAutoReviewConfig(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (
      event.key === PROJECTS_KEY ||
      event.key === SESSIONS_KEY ||
      event.key === null
    ) {
      onChange();
    }
  };
  window.addEventListener(CONFIG_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CONFIG_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

export function autoReviewAppliesToTurn(input: {
  completed: boolean;
  sessionId: string;
  ephemeral: boolean;
  inboxAsk: boolean;
  habitRun: boolean;
  managed: boolean;
  appRequest: boolean;
  plan: boolean;
  orchestration: boolean;
  /** The turn ended on an open question: review once it is answered. */
  awaitingAnswer: boolean;
}): boolean {
  return (
    input.completed &&
    !input.awaitingAnswer &&
    !input.ephemeral &&
    !input.inboxAsk &&
    !input.habitRun &&
    !input.managed &&
    !input.appRequest &&
    !input.plan &&
    !input.orchestration &&
    !isPipelineManagedSession(input.sessionId)
  );
}

function diffFingerprint(diff: GitWorktreeReviewDiff): string {
  const head = diff.head;
  const files = diff.changedFiles.join(",");
  const len = diff.patch.length;
  const start = diff.patch.slice(0, 240);
  const end = diff.patch.slice(-240);
  return `${head}|${files}|${len}|${start}|${end}`;
}

// Live status registry (mirrors completionGate.ts) --------------------------

const statuses = new Map<string, AutoReviewStatus>();

function emitStatusChanged(sessionId?: string) {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(STATUS_EVENT, { detail: { sessionId } }));
  }
}

export function autoReviewStatus(
  sessionId: string,
): AutoReviewStatus | undefined {
  return statuses.get(sessionId);
}

export function listAutoReviewStatuses(): Record<string, AutoReviewStatus> {
  return Object.fromEntries(statuses.entries());
}

export function autoReviewSessionInfo(sessionId: string, projectCwd: string) {
  const globalEnabled = loadCodePipelineSettings().enabled;
  const projectEnabled = loadProjectAutoReview(projectCwd);
  const mode = loadSessionAutoReview(sessionId);
  const enabled = globalEnabled && resolveAutoReview(projectEnabled, mode);
  const status = autoReviewStatus(sessionId);
  return {
    enabled,
    mode,
    projectEnabled,
    globalEnabled,
    ...(status ? { status } : {}),
  };
}

export function subscribeAutoReviewStatus(
  onChange: (sessionId?: string) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<{ sessionId?: string }>).detail;
    onChange(detail?.sessionId);
  };
  window.addEventListener(STATUS_EVENT, listener);
  return () => window.removeEventListener(STATUS_EVENT, listener);
}

export type AutoReviewAfterTurnInput = {
  sessionId: string;
  turn: number;
  projectCwd: string;
  workCwd: string;
  title: string;
  bounce: boolean;
};

export type AutoReviewController = {
  noteUserTurn: (sessionId: string) => void;
  afterTurn: (input: AutoReviewAfterTurnInput) => Promise<void>;
  clear: (sessionId: string) => void;
  stop: (sessionId: string) => void;
};

export type AutoReviewControllerDeps = {
  submitPatch: (
    sessionId: string,
    prompt: string,
    patchRoundEffort: PatchRoundEffort,
  ) => void;
  getReviewDiff?: (cwd: string) => Promise<GitWorktreeReviewDiff>;
  getHost?: () => PipelineAgentHost | null;
  getSettings?: () => CodePipelineSettings;
  getLocalHome?: () => Promise<string>;
};

export function createAutoReviewController(
  deps: AutoReviewControllerDeps,
): AutoReviewController {
  const getDiff = deps.getReviewDiff ?? gitWorktreeReviewDiff;
  const getHost = deps.getHost ?? getRegisteredPipelineHost;
  const getSettings = deps.getSettings ?? loadCodePipelineSettings;
  const getLocalHome =
    deps.getLocalHome ?? (() => homeDir().catch(() => "/tmp"));

  const sessionState = new Map<
    string,
    {
      gen: number;
      round: number;
      stopped: boolean;
      lastApprovedFingerprint?: string;
    }
  >();

  const setStatus = (sessionId: string, status: AutoReviewStatus | undefined) => {
    if (status) statuses.set(sessionId, status);
    else statuses.delete(sessionId);
    emitStatusChanged(sessionId);
  };

  // FIFO reviewer slots. A released slot passes straight to the next waiter.
  let running = 0;
  const waiting: { sessionId: string; wake: (go: boolean) => void }[] = [];
  const acquireSlot = (sessionId: string) => {
    if (running < MAX_CONCURRENT_REVIEWS) {
      running += 1;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((wake) => waiting.push({ sessionId, wake }));
  };
  const releaseSlot = () => {
    const next = waiting.shift();
    if (next) next.wake(true);
    else running -= 1;
  };
  /** A superseded or stopped review leaves the queue without ever spawning. */
  const dropWaiting = (sessionId: string) => {
    for (let i = waiting.length - 1; i >= 0; i--) {
      if (waiting[i].sessionId === sessionId) waiting.splice(i, 1)[0].wake(false);
    }
  };

  const ensure = (sessionId: string) => {
    let entry = sessionState.get(sessionId);
    if (!entry) {
      entry = { gen: 0, round: 0, stopped: false };
      sessionState.set(sessionId, entry);
    }
    return entry;
  };

  return {
    noteUserTurn(sessionId) {
      dropWaiting(sessionId);
      const entry = ensure(sessionId);
      entry.gen += 1;
      entry.round = 0;
      entry.stopped = false;
      setStatus(sessionId, undefined);
    },

    clear(sessionId) {
      dropWaiting(sessionId);
      const entry = ensure(sessionId);
      entry.gen += 1;
      entry.round = 0;
      setStatus(sessionId, undefined);
    },

    stop(sessionId) {
      dropWaiting(sessionId);
      const entry = ensure(sessionId);
      entry.gen += 1;
      entry.stopped = true;
      setStatus(sessionId, undefined);
    },

    async afterTurn(input) {
      const settings = getSettings();
      if (!settings.enabled) return;
      const active = resolveAutoReview(
        loadProjectAutoReview(input.projectCwd),
        loadSessionAutoReview(input.sessionId),
      );
      if (!active) return;

      const host = getHost();
      if (!host) return;

      const entry = ensure(input.sessionId);
      if (entry.stopped) return;
      const myGen = ++entry.gen;
      const round = input.bounce ? entry.round + 1 : 1;
      entry.round = round;
      const maxRounds = settings.maxPatchRounds + 1;

      let diff: GitWorktreeReviewDiff;
      try {
        diff = await getDiff(input.workCwd);
      } catch {
        // Not a git repo or unreachable checkout — stay quiet.
        return;
      }
      if (entry.gen !== myGen || entry.stopped) return;

      // Zero-token skip when the turn did not modify any code.
      if (diff.changedFiles.length === 0 && !diff.patch.trim()) {
        if (!input.bounce) setStatus(input.sessionId, undefined);
        return;
      }

      const fingerprint = diffFingerprint(diff);
      if (!input.bounce && entry.lastApprovedFingerprint === fingerprint) {
        return;
      }

      dropWaiting(input.sessionId);
      if (running >= MAX_CONCURRENT_REVIEWS)
        setStatus(input.sessionId, {
          state: "reviewing",
          round,
          maxRounds,
          reviewerHarness: settings.reviewer.harness,
          reviewerModel: settings.reviewer.model,
          queued: true,
        });
      if (!(await acquireSlot(input.sessionId))) return;
      try {
        if (entry.gen !== myGen || entry.stopped) return;
        await runReview(
          host,
          input,
          entry,
          myGen,
          round,
          maxRounds,
          settings,
          diff,
          fingerprint,
        );
      } finally {
        releaseSlot();
      }
    },
  };

  async function runReview(
    host: PipelineAgentHost,
    input: AutoReviewAfterTurnInput,
    entry: { gen: number; stopped: boolean; lastApprovedFingerprint?: string },
    myGen: number,
    round: number,
    maxRounds: number,
    settings: CodePipelineSettings,
    diff: GitWorktreeReviewDiff,
    fingerprint: string,
  ) {
    const reviewer = settings.reviewer;
    // Reviewer is read-only and receives the full diff in its prompt, so for
    // remote projects run it on this Mac — letting local providers like
    // Antigravity or Mistral Vibe review code written on remote Linux machines.
    // Local Engine requires an absolute host path, never literal "~".
    const isRemote = Boolean(parseRemotePath(input.projectCwd));
    const reviewerCwd = isRemote ? await getLocalHome() : input.projectCwd;
    if (entry.gen !== myGen || entry.stopped) return;
    const reviewerSession: Session = {
      ...newSession(
        reviewer.harness,
        reviewerCwd,
        reviewer.model,
        "full-access",
        reviewer.modelSettings,
      ),
      title: `Auto Review #${round}: ${input.title}`,
      ...(!isRemote && input.workCwd !== input.projectCwd
        ? { worktreeCwd: input.workCwd }
        : {}),
    };
    markPipelineManagedSession(reviewerSession.id);
    markSilentAutoReview(reviewerSession.id);
    setChildOutputCoalesce(reviewerSession.id, SILENT_OUTPUT_COALESCE_MS);
    setStatus(input.sessionId, {
      state: "reviewing",
      round,
      maxRounds,
      reviewerHarness: reviewer.harness,
      reviewerModel: reviewer.model,
      reviewerSessionId: reviewerSession.id,
    });
    host.add(reviewerSession);

    try {
      const outcome = await host.run(
        reviewerSession.id,
        buildReviewerPrompt({
          title: input.title,
          instruction: `Review the latest code changes made in chat "${input.title}".`,
          diff,
          round,
          maxRounds,
          targetScore: settings.targetScore,
        }),
      );
      if (entry.gen !== myGen || entry.stopped) return;
      if (outcome.status !== "completed") {
        setStatus(input.sessionId, {
          state: "error",
          message: outcome.error || "Reviewer turn failed.",
        });
        return;
      }

      const verdict = parseReviewVerdict(outcome.text, settings.targetScore);
      if (verdict.verdict === "APPROVE") {
        entry.lastApprovedFingerprint = fingerprint;
        setStatus(input.sessionId, {
          state: "approved",
          round,
          summary: verdict.summary,
          ...(verdict.score !== undefined ? { score: verdict.score } : {}),
          reviewerHarness: reviewer.harness,
          reviewerModel: reviewer.model,
          reviewerSessionId: reviewerSession.id,
        });
        return;
      }

      if (verdict.verdict === "CHANGES_REQUESTED" && round <= settings.maxPatchRounds) {
        setStatus(input.sessionId, {
          state: "patching",
          round,
          maxRounds: settings.maxPatchRounds,
          summary: verdict.summary,
          findingsCount: verdict.findings.length,
          ...(verdict.score !== undefined ? { score: verdict.score } : {}),
          dqReasons: verdict.dqReasons,
          reviewerHarness: reviewer.harness,
          reviewerModel: reviewer.model,
          reviewerSessionId: reviewerSession.id,
        });
        deps.submitPatch(
          input.sessionId,
          buildPatcherPrompt({
            title: input.title,
            round,
            maxRounds: settings.maxPatchRounds,
            targetScore: settings.targetScore,
            verdict,
          }),
          settings.patchRoundEffort,
        );
        return;
      }

      setStatus(input.sessionId, {
        state: "needs_attention",
        round,
        summary: verdict.summary,
        findingsCount: verdict.findings.length,
        findings: verdict.findings,
        ...(verdict.score !== undefined ? { score: verdict.score } : {}),
        dqReasons: verdict.dqReasons,
        reviewerHarness: reviewer.harness,
        reviewerModel: reviewer.model,
        reviewerSessionId: reviewerSession.id,
      });
    } catch (err) {
      if (entry.gen !== myGen || entry.stopped) return;
      setStatus(input.sessionId, {
        state: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      // The status keeps the reviewer's id, score and findings; the chat
      // itself goes to Archived and its agent process ends.
      setChildOutputCoalesce(reviewerSession.id, undefined);
      try {
        await host.archive?.(reviewerSession.id);
        unmarkSilentAutoReview(reviewerSession.id);
      } catch (err) {
        // The host kept it as an ordinary saved chat; it shows in the sidebar.
        unmarkSilentAutoReview(reviewerSession.id);
        console.warn("[auto-review] archive failed", err);
      }
    }
  }
}

let activeController: AutoReviewController | null = null;

export function registerAutoReviewController(
  controller: AutoReviewController | null,
) {
  activeController = controller;
}

export function clearAutoReview(sessionId: string) {
  activeController?.clear(sessionId);
  statuses.delete(sessionId);
  emitStatusChanged(sessionId);
}

export function stopAutoReview(sessionId: string) {
  activeController?.stop(sessionId);
}

export function noteAutoReviewUserTurn(sessionId: string) {
  activeController?.noteUserTurn(sessionId);
}

export function triggerAutoReviewAfterTurn(
  input: AutoReviewAfterTurnInput,
): Promise<void> {
  return activeController ? activeController.afterTurn(input) : Promise.resolve();
}

export function resetAutoReviewStateForTests() {
  statuses.clear();
  managedSessionIds.clear();
}
