import { notifyGitChanged } from "../../../platform/tauri/fs";
import { isLocalProject, knownProjectPaths } from "../../projects/model/recents";
import { remoteRequest } from "./connections";
import {
  autoSyncCache,
  DEFAULT_DEPLOY_CONFIG,
  loadDeployConfig,
  resolveLocalLink,
  syncLocalRepo,
  type DeployConfig,
  type LocalSync,
} from "./deployConfig";
import type { RemoteProject } from "./remoteProjects";

export type GitSyncStatus = {
  branch: string | null;
  head: string | null;
  ahead: number;
  behind: number;
  dirty: boolean;
  remoteUrl: string | null;
};
type PullResult = GitSyncStatus & {
  outcome: "up_to_date" | "updated" | "dirty" | "diverged" | "no_remote";
};
type PushResult = GitSyncStatus & {
  outcome: "pushed" | "up_to_date" | "detached" | "no_remote" | "failed";
  message?: string;
};

export type SyncSummary = { tone: "done" | "warn" | "error"; text: string };

/** Fired after a manual sync or a copy, so the rail's sync badges re-check at once. */
export const PROJECT_SYNC_CHANGED = "irgat:project-sync-changed";
export const notifyProjectSyncChanged = () => {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PROJECT_SYNC_CHANGED));
};

export const BEFORE_TURN_TIMEOUT_MS = 8_000;
/** The longest a send waits on the pre-turn pull; the rest runs on behind it. */
export const BEFORE_TURN_WAIT_MS = 2_500;
const AUTO_SYNC_CACHE_MS = 5 * 60_000;

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Timed out")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export const remoteGitStatus = (machineId: string, projectId: string) =>
  remoteRequest<GitSyncStatus>(machineId, "projects.gitSync", { projectId, direction: "status" });
export const remoteGitPull = (machineId: string, projectId: string) =>
  remoteRequest<PullResult>(machineId, "projects.gitSync", { projectId, direction: "pull" });
export const remoteGitPush = (machineId: string, projectId: string) =>
  remoteRequest<PushResult>(machineId, "projects.gitSync", { projectId, direction: "push" });

/** The Mac repo behind a remote project: a saved link, else the same `origin`. */
export async function linkedLocalRepo(
  remote: RemoteProject,
  remoteUrl: string | null,
): Promise<string | undefined> {
  const candidates = knownProjectPaths().filter(isLocalProject);
  return (await resolveLocalLink(remote.key, remoteUrl, candidates)) ?? undefined;
}

export async function linkedConfig(
  remote: RemoteProject,
  remoteUrl: string | null,
): Promise<{ localPath?: string; config: DeployConfig }> {
  const localPath = await linkedLocalRepo(remote, remoteUrl);
  const config = localPath ? await loadDeployConfig(localPath) : DEFAULT_DEPLOY_CONFIG;
  autoSyncCache.set(remote.key, { autoSync: !!localPath && config.autoSync, at: Date.now() });
  return { localPath, config };
}

/** False when a recent lookup found auto-sync off (or no linked repo). */
function autoSyncOff(remote: RemoteProject): boolean {
  const cached = autoSyncCache.get(remote.key);
  return !!cached && !cached.autoSync && Date.now() - cached.at < AUTO_SYNC_CACHE_MS;
}

const short = (sha: string | null) => (sha ? sha.slice(0, 7) : "");

export function localSyncText(sync: LocalSync, wanted: string | null): SyncSummary {
  const summary = localOutcomeText(sync, wanted);
  if (!sync.ahead) return summary;
  // Sync never pushes the user's own Mac work; say so instead of "up to date".
  const unpushed = `${sync.ahead} Mac commit${sync.ahead === 1 ? " is" : "s are"} not pushed to origin, so the remote machine won't get ${sync.ahead === 1 ? "it" : "them"} until you push.`;
  return { tone: "warn", text: `${summary.text} ${unpushed}` };
}

function localOutcomeText(sync: LocalSync, wanted: string | null): SyncSummary {
  switch (sync.outcome) {
    case "updated":
      return { tone: "done", text: `Mac repo fast-forwarded to ${sync.branch} @ ${short(sync.head)}.` };
    case "up_to_date":
      return { tone: "done", text: "Mac repo has everything from origin." };
    case "dirty":
      return {
        tone: "warn",
        text: `Mac repo has uncommitted changes, so it was left as is (${sync.behind} new commit${sync.behind === 1 ? "" : "s"} waiting).`,
      };
    case "other_branch":
      return {
        tone: "warn",
        text: `Mac repo is on ${sync.branch ?? "a detached commit"}, not ${wanted ?? "the remote branch"}; left as is.`,
      };
    case "diverged":
      return { tone: "warn", text: "Mac repo has its own commits; left as is (no merge)." };
  }
}

/**
 * Remote → origin → Mac, never destructive: pushes the remote branch when it
 * is ahead, then fast-forwards the linked Mac repo when it is clean. With
 * `auto`, does nothing unless a linked repo has auto-sync on. `manual` also
 * pulls the remote copy so it gets what the Mac pushed.
 */
export async function syncRemoteProject(
  machineId: string,
  remote: RemoteProject,
  { auto = false }: { auto?: boolean } = {},
): Promise<SyncSummary | undefined> {
  if (auto) return syncRemoteProjectOnce(machineId, remote, true);
  try {
    return await syncRemoteProjectOnce(machineId, remote, false);
  } finally {
    notifyProjectSyncChanged();
  }
}

async function syncRemoteProjectOnce(
  machineId: string,
  remote: RemoteProject,
  auto: boolean,
): Promise<SyncSummary | undefined> {
  if (auto && autoSyncOff(remote)) return undefined;
  const status = await remoteGitStatus(machineId, remote.projectId);
  if (!status.remoteUrl)
    return auto ? undefined : { tone: "warn", text: "The remote project has no Git origin to sync through." };
  const { localPath, config } = await linkedConfig(remote, status.remoteUrl);
  if (auto && (!localPath || !config.autoSync)) return undefined;
  const notes: string[] = [];
  let tone: SyncSummary["tone"] = "done";
  if (status.ahead > 0 && status.branch) {
    const pushed = await remoteGitPush(machineId, remote.projectId);
    if (pushed.outcome === "pushed") notes.push(`Pushed ${status.ahead} remote commit${status.ahead === 1 ? "" : "s"}.`);
    else if (pushed.outcome === "failed") {
      tone = "warn";
      notes.push(`Remote push failed: ${pushed.message ?? "rejected"}.`);
    }
  }
  if (!auto) {
    const pulled = await remoteGitPull(machineId, remote.projectId);
    if (pulled.outcome === "updated") notes.push("Remote copy fast-forwarded.");
    else if (pulled.outcome === "dirty" || pulled.outcome === "diverged") {
      tone = "warn";
      notes.push(`Remote copy ${pulled.outcome === "dirty" ? "has uncommitted changes" : "has diverged"}; left as is.`);
    }
  }
  if (!localPath) {
    notes.push("No Mac repo with the same origin is open here.");
    return { tone: tone === "done" ? "warn" : tone, text: notes.join(" ") };
  }
  const local = await syncLocalRepo(localPath, status.branch);
  if (local.outcome === "updated") notifyGitChanged(localPath);
  const summary = localSyncText(local, status.branch);
  notes.push(summary.text);
  return { tone: summary.tone === "done" ? tone : summary.tone, text: notes.join(" ") };
}

/**
 * Before a remote turn: a quick fast-forward of the remote copy. Never throws,
 * returns at once when auto-sync is known to be off, and holds the send for
 * at most `waitMs`; a slower pull finishes in the background.
 */
export async function pullRemoteBeforeTurn(
  machineId: string,
  remote: RemoteProject,
  waitMs = BEFORE_TURN_WAIT_MS,
): Promise<void> {
  if (autoSyncOff(remote)) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, waitMs);
  });
  await Promise.race([pullNow(machineId, remote), wait]);
  clearTimeout(timer);
}

async function pullNow(machineId: string, remote: RemoteProject): Promise<void> {
  try {
    await withTimeout(
      (async () => {
        const status = await remoteGitStatus(machineId, remote.projectId);
        if (!status.remoteUrl || status.dirty) return;
        const { localPath, config } = await linkedConfig(remote, status.remoteUrl);
        if (localPath && config.autoSync) await remoteGitPull(machineId, remote.projectId);
      })(),
      BEFORE_TURN_TIMEOUT_MS,
    );
  } catch (error) {
    console.debug("[irgat] remote pull before turn skipped", error);
  }
}
