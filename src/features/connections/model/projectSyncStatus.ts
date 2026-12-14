import { invoke } from "@tauri-apps/api/core";
import { pathKey } from "../../../shared/lib/paths";
import type { GitSyncStatus } from "./remoteSync";

/** The Mac side, from `remote_local_git_status` (local refs only, no fetch). */
export type LocalGitStatus = Omit<GitSyncStatus, "remoteUrl"> & {
  path: string;
  isGit: boolean;
  /** Normalized `host/owner/repo` (never a raw URL), unlike the host's `remoteUrl`. */
  remoteUrl: string | null;
};

export const readLocalGitStatus = (localPaths: string[]) =>
  invoke<LocalGitStatus[]>("remote_local_git_status", { localPaths });

export type ProjectSyncState = "synced" | "out_of_sync" | "syncing";
export type ProjectSync = { state: ProjectSyncState; title: string };

/** A rail remote project, its machine and the Mac repo it is linked to. */
export type SyncPair = {
  remotePath: string;
  machineName: string;
  localPath?: string;
  /** Undefined when the machine is offline or its host has no `projects.gitSync`. */
  remote?: GitSyncStatus;
};

const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : "");
const commits = (n: number) => `${n} commit${n === 1 ? "" : "s"}`;
const CLICK = "Click to sync";

type Comparison = { synced: boolean; reasons: string[]; where: string; action: string };

/** Mac vs one remote copy; undefined when either side has nothing to compare. */
export function compareSync(
  local: LocalGitStatus | undefined,
  remote: GitSyncStatus | undefined,
  machineName: string,
): Comparison | undefined {
  if (!local?.isGit || !local.head || !remote?.head) return undefined;
  // Each difference with what clears it: `CLICK` when a sync can, else the user's step.
  const found: [reason: string, action: string][] = [];
  if (local.branch !== remote.branch)
    found.push([
      `different branch (Mac: ${local.branch ?? "detached"} · ${machineName}: ${remote.branch ?? "detached"})`,
      "Switch both to the same branch",
    ]);
  if (remote.ahead > 0) found.push([`remote has ${commits(remote.ahead).replace("commit", "new commit")}`, CLICK]);
  if (remote.behind > 0) found.push([`remote is ${commits(remote.behind)} behind origin`, CLICK]);
  if (local.ahead > 0) found.push([`Mac has ${commits(local.ahead)} not pushed`, "Push from Mac"]);
  if (local.behind > 0) found.push([`Mac is ${commits(local.behind)} behind origin`, CLICK]);
  if (local.head !== remote.head && !found.length)
    found.push([`different commits (Mac ${short(local.head)} · remote ${short(remote.head)})`, CLICK]);
  if (local.dirty) found.push(["uncommitted changes on Mac", "Commit or stash first"]);
  if (remote.dirty) found.push(["uncommitted changes on remote", "Commit or stash first"]);
  const actions = [...new Set(found.map(([, action]) => action))];
  return {
    synced: !found.length,
    reasons: found.map(([reason]) => reason),
    where: `${local.branch ?? "detached"} @ ${short(local.head)}`,
    // Synced rows still offer a click (it re-checks and pulls anything new).
    action: !found.length || actions.includes(CLICK) ? CLICK : actions.join(" · "),
  };
}

function remoteRow(pair: SyncPair, local: LocalGitStatus | undefined): ProjectSync | undefined {
  const result = compareSync(local, pair.remote, pair.machineName);
  if (!result) return undefined;
  return result.synced
    ? { state: "synced", title: `In sync with Mac (${result.where}) · ${result.action}` }
    : { state: "out_of_sync", title: `Out of sync with Mac: ${result.reasons.join(", ")} · ${result.action}` };
}

function localRow(pairs: SyncPair[], local: LocalGitStatus | undefined): ProjectSync | undefined {
  const results = pairs.flatMap((pair) => {
    const result = compareSync(local, pair.remote, pair.machineName);
    return result ? [{ name: pair.machineName, ...result }] : [];
  });
  if (!results.length) return undefined;
  if (results.every((result) => result.synced))
    return {
      state: "synced",
      title: `In sync with ${results.map((result) => result.name).join(", ")} (${results[0].where}) · ${CLICK}`,
    };
  const lines = results.map((result) =>
    result.synced ? `${result.name}: in sync` : `${result.name}: out of sync (${result.reasons.join(", ")})`,
  );
  const actions = results.filter((result) => !result.synced).map((result) => result.action);
  const action = actions.includes(CLICK) ? CLICK : [...new Set(actions.join(" · ").split(" · "))].join(" · ");
  return { state: "out_of_sync", title: `${lines.join(" · ")} · ${action}` };
}

/**
 * Badge state per rail path (keyed by `pathKey`): each linked remote row, and
 * each Mac row with at least one reachable linked remote. Paths in `syncing`
 * show as syncing whatever they were.
 */
export function buildSyncStatuses(
  pairs: SyncPair[],
  locals: LocalGitStatus[],
  syncing: ReadonlySet<string> = new Set(),
): Map<string, ProjectSync> {
  const localByKey = new Map(locals.map((local) => [pathKey(local.path), local]));
  const byLocal = new Map<string, SyncPair[]>();
  const out = new Map<string, ProjectSync>();
  for (const pair of pairs) {
    if (!pair.localPath) continue;
    const key = pathKey(pair.localPath);
    byLocal.set(key, [...(byLocal.get(key) ?? []), pair]);
    const row = remoteRow(pair, localByKey.get(key));
    if (row) out.set(pathKey(pair.remotePath), row);
  }
  for (const [key, linked] of byLocal) {
    const row = localRow(linked, localByKey.get(key));
    if (row) out.set(key, row);
  }
  for (const path of syncing) out.set(pathKey(path), { state: "syncing", title: "Syncing…" });
  return out;
}

/** Linked remotes a Mac row's badge syncs: the out-of-sync ones, else all. */
export function pairsToSync(
  pairs: SyncPair[],
  localPath: string,
  locals: LocalGitStatus[],
): SyncPair[] {
  const key = pathKey(localPath);
  const linked = pairs.filter((pair) => pair.localPath && pathKey(pair.localPath) === key);
  const local = locals.find((entry) => pathKey(entry.path) === key);
  const stale = linked.filter(
    (pair) => compareSync(local, pair.remote, pair.machineName)?.synced === false,
  );
  // Nothing stale: sync every reachable copy, never an offline or unsupported one.
  return stale.length ? stale : linked.filter((pair) => pair.remote);
}
