import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { gitSync, gitSyncPull, gitSyncPush, gitSyncStatus, publicRemoteUrl } from "./project-sync";

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "irgat-sync-test-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd })
    .toString()
    .trim();
const commit = (cwd: string, file: string, text: string) => {
  writeFileSync(join(cwd, file), text);
  git(cwd, "add", ".");
  git(cwd, "commit", "-q", "-m", file);
};

function repos() {
  const origin = temp();
  git(origin, "init", "-q", "--bare", "-b", "main");
  const a = temp();
  git(a, "clone", "-q", origin, ".");
  commit(a, "a.txt", "1");
  git(a, "push", "-q", "-u", "origin", "main");
  const b = temp();
  git(b, "clone", "-q", origin, ".");
  return { origin, a, b };
}

it("strips credentials from remote URLs", () => {
  expect(publicRemoteUrl("https://u:tok@github.com/o/r.git")).toBe("https://github.com/o/r.git");
  expect(publicRemoteUrl("git@github.com:o/r.git")).toBe("git@github.com:o/r.git");
});

it("reports status, fast-forwards a clean tree and leaves a dirty one alone", async () => {
  const { a, b } = repos();
  expect(await gitSyncStatus(b)).toMatchObject({ branch: "main", ahead: 0, behind: 0, dirty: false });
  commit(a, "b.txt", "2");
  git(a, "push", "-q");
  writeFileSync(join(b, "a.txt"), "local edit");
  const dirty = await gitSyncPull(b);
  expect(dirty.outcome).toBe("dirty");
  expect(readFileSync(join(b, "a.txt"), "utf8")).toBe("local edit");
  git(b, "checkout", "--", "a.txt");
  expect((await gitSyncPull(b)).outcome).toBe("updated");
  expect(readFileSync(join(b, "b.txt"), "utf8")).toBe("2");
  expect((await gitSyncPull(b)).outcome).toBe("up_to_date");
});

it("never merges diverged history", async () => {
  const { a, b } = repos();
  commit(a, "b.txt", "2");
  git(a, "push", "-q");
  commit(b, "c.txt", "3");
  const head = git(b, "rev-parse", "HEAD");
  expect((await gitSyncPull(b)).outcome).toBe("diverged");
  expect(git(b, "rev-parse", "HEAD")).toBe(head);
});

it("pushes without force, including a new branch, and refuses detached HEAD", async () => {
  const { origin, a, b } = repos();
  git(b, "checkout", "-q", "-b", "feature");
  commit(b, "f.txt", "f");
  expect(await gitSyncStatus(b)).toMatchObject({ branch: "feature", ahead: 1 });
  expect((await gitSyncPush(b)).outcome).toBe("pushed");
  expect(git(origin, "rev-parse", "feature")).toBe(git(b, "rev-parse", "HEAD"));
  // A rejected (non-fast-forward) push fails instead of forcing.
  commit(a, "x.txt", "x");
  git(a, "push", "-q");
  git(b, "checkout", "-q", "main");
  commit(b, "y.txt", "y");
  const rejected = await gitSyncPush(b);
  expect(rejected.outcome).toBe("failed");
  git(b, "checkout", "-q", "--detach");
  expect((await gitSyncPush(b)).outcome).toBe("detached");
  const lonely = temp();
  git(lonely, "init", "-q", "-b", "main");
  commit(lonely, "a.txt", "1");
  expect((await gitSyncPull(lonely)).outcome).toBe("no_remote");
  expect((await gitSyncPush(lonely)).outcome).toBe("no_remote");
  expect(() => gitSync(lonely, "reset")).toThrow("Invalid sync direction");
});
