import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const GIT_TIMEOUT_MS = 60_000;
const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes",
};

export type GitSyncStatus = {
  branch: string | null;
  head: string | null;
  ahead: number;
  behind: number;
  dirty: boolean;
  remoteUrl: string | null;
};
export type GitPullOutcome = "up_to_date" | "updated" | "dirty" | "diverged" | "no_remote";
export type GitPushOutcome = "pushed" | "up_to_date" | "detached" | "no_remote" | "failed";

const git = (cwd: string, ...args: string[]) =>
  exec("git", args, { cwd, env: GIT_ENV, timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }).then(
    ({ stdout }) => stdout.trim(),
  );
const maybe = (promise: Promise<string>) => promise.catch(() => null);

/** Drops a password or token in a remote URL before it leaves the host. */
export function publicRemoteUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (!parsed.password && !(parsed.protocol.startsWith("http") && parsed.username)) return url;
    parsed.password = "";
    if (parsed.protocol.startsWith("http")) parsed.username = "";
    return parsed.toString();
  } catch {
    return url;
  }
}

export async function gitSyncStatus(cwd: string): Promise<GitSyncStatus> {
  const [branch, head, porcelain, remoteUrl, counts] = await Promise.all([
    maybe(git(cwd, "symbolic-ref", "--short", "-q", "HEAD")),
    maybe(git(cwd, "rev-parse", "HEAD")),
    git(cwd, "status", "--porcelain"),
    maybe(git(cwd, "remote", "get-url", "origin")),
    maybe(git(cwd, "rev-list", "--left-right", "--count", "HEAD...@{upstream}")),
  ]);
  let ahead = 0;
  let behind = 0;
  if (counts) [ahead, behind] = counts.split(/\s+/).map(Number);
  else if (branch && head)
    // No upstream: everything not on any remote counts as ahead.
    ahead = Number((await maybe(git(cwd, "rev-list", "--count", "HEAD", "--not", "--remotes"))) ?? 0);
  return {
    branch: branch || null,
    head: head || null,
    ahead,
    behind,
    dirty: porcelain.length > 0,
    remoteUrl: remoteUrl ? publicRemoteUrl(remoteUrl) : null,
  };
}

/** Fetches, then fast-forwards a clean tree; never resets or overwrites work. */
export async function gitSyncPull(cwd: string): Promise<GitSyncStatus & { outcome: GitPullOutcome }> {
  const before = await gitSyncStatus(cwd);
  if (!before.remoteUrl) return { ...before, outcome: "no_remote" };
  await git(cwd, "fetch", "--prune", "--quiet");
  const status = await gitSyncStatus(cwd);
  if (!status.behind) return { ...status, outcome: "up_to_date" };
  if (status.dirty) return { ...status, outcome: "dirty" };
  if (status.ahead) return { ...status, outcome: "diverged" };
  const pulled = await git(cwd, "pull", "--ff-only", "--quiet").then(() => true, () => false);
  return { ...(await gitSyncStatus(cwd)), outcome: pulled ? "updated" : "diverged" };
}

/** Pushes the current branch to `origin`; never forces. */
export async function gitSyncPush(
  cwd: string,
): Promise<GitSyncStatus & { outcome: GitPushOutcome; message?: string }> {
  const status = await gitSyncStatus(cwd);
  if (!status.branch) return { ...status, outcome: "detached" };
  if (!status.remoteUrl) return { ...status, outcome: "no_remote" };
  if (!status.ahead) return { ...status, outcome: "up_to_date" };
  try {
    await git(cwd, "push", "-u", "origin", "HEAD");
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? "").trim();
    return { ...status, outcome: "failed", message: stderr.slice(-500) || "git push failed" };
  }
  return { ...(await gitSyncStatus(cwd)), outcome: "pushed" };
}

/** `projects.gitSync`. */
export function gitSync(cwd: string, direction: unknown) {
  if (direction === "status") return gitSyncStatus(cwd);
  if (direction === "pull") return gitSyncPull(cwd);
  if (direction === "push") return gitSyncPush(cwd);
  throw new Error("Invalid sync direction");
}
