import { describe, expect, it } from "vitest";
import {
  buildSyncStatuses,
  compareSync,
  pairsToSync,
  type LocalGitStatus,
  type SyncPair,
} from "./projectSyncStatus";
import type { GitSyncStatus } from "./remoteSync";

const HEAD = "a1b2c3d4e5f6";
const OTHER = "ffeeddccbbaa";
const git = (over: Partial<GitSyncStatus> = {}): GitSyncStatus => ({
  branch: "main",
  head: HEAD,
  ahead: 0,
  behind: 0,
  dirty: false,
  remoteUrl: "github.com/o/r",
  ...over,
});
const mac = (over: Partial<LocalGitStatus> = {}): LocalGitStatus => ({
  path: "/work/app",
  isGit: true,
  ...git(),
  ...over,
});
const pair = (over: Partial<SyncPair> = {}): SyncPair => ({
  remotePath: "remote://boa/home/app",
  machineName: "claude-boa",
  localPath: "/work/app",
  remote: git(),
  ...over,
});

describe("compareSync", () => {
  it("is synced only with the same clean head and branch and nothing ahead or behind", () => {
    expect(compareSync(mac(), git(), "claude-boa")).toEqual({
      synced: true,
      reasons: [],
      where: "main @ a1b2c3d",
      action: "Click to sync",
    });
  });

  it("only offers a click when a sync can fix something", () => {
    const action = (local: Partial<LocalGitStatus>, remote: Partial<GitSyncStatus>) =>
      compareSync(mac(local), git(remote), "m")?.action;
    expect(action({}, { ahead: 2, head: OTHER })).toBe("Click to sync");
    expect(action({ behind: 1 }, { dirty: true })).toBe("Click to sync");
    expect(action({ ahead: 1, head: OTHER }, {})).toBe("Push from Mac");
    expect(action({ dirty: true }, { dirty: true })).toBe("Commit or stash first");
    expect(action({ ahead: 1, head: OTHER, dirty: true }, {})).toBe("Push from Mac · Commit or stash first");
    expect(action({}, { branch: "feat/x" })).toBe("Switch both to the same branch");
  });

  it.each([
    ["different head", {}, { head: OTHER }, "different commits (Mac a1b2c3d · remote ffeeddc)"],
    ["different branch", {}, { branch: "feat/x" }, "different branch (Mac: main · claude-boa: feat/x)"],
    ["dirty Mac", { dirty: true }, {}, "uncommitted changes on Mac"],
    ["dirty remote", {}, { dirty: true }, "uncommitted changes on remote"],
    ["remote ahead", {}, { ahead: 2, head: OTHER }, "remote has 2 new commits"],
    ["remote behind", {}, { behind: 1 }, "remote is 1 commit behind origin"],
    ["Mac ahead", { ahead: 1, head: OTHER }, {}, "Mac has 1 commit not pushed"],
    ["Mac behind", { behind: 3 }, {}, "Mac is 3 commits behind origin"],
  ] as const)("flags %s", (_, local, remote, reason) => {
    const result = compareSync(mac(local), git(remote), "claude-boa");
    expect(result?.synced).toBe(false);
    expect(result?.reasons).toContain(reason);
  });

  it("has nothing to say without both git heads", () => {
    expect(compareSync(mac({ isGit: false }), git(), "m")).toBeUndefined();
    expect(compareSync(mac(), undefined, "m")).toBeUndefined();
    expect(compareSync(mac(), git({ head: null }), "m")).toBeUndefined();
    expect(compareSync(undefined, git(), "m")).toBeUndefined();
  });
});

describe("buildSyncStatuses", () => {
  it("marks both rows of a synced pair and leaves local-only projects out", () => {
    const out = buildSyncStatuses([pair()], [mac(), mac({ path: "/work/solo" })]);
    expect(out.get("remote://boa/home/app")).toEqual({
      state: "synced",
      title: "In sync with Mac (main @ a1b2c3d) · Click to sync",
    });
    expect(out.get("/work/app")).toEqual({
      state: "synced",
      title: "In sync with claude-boa (main @ a1b2c3d) · Click to sync",
    });
    expect(out.has("/work/solo")).toBe(false);
  });

  it("tells a Mac row what to do when a click cannot help", () => {
    const out = buildSyncStatuses([pair({ remote: git({ dirty: true }) })], [mac()]);
    expect(out.get("/work/app")?.title).toBe(
      "claude-boa: out of sync (uncommitted changes on remote) · Commit or stash first",
    );
  });

  it("explains an out-of-sync remote row", () => {
    const out = buildSyncStatuses([pair({ remote: git({ ahead: 2, head: OTHER }) })], [mac()]);
    expect(out.get("remote://boa/home/app")).toEqual({
      state: "out_of_sync",
      title: "Out of sync with Mac: remote has 2 new commits · Click to sync",
    });
  });

  it("stays quiet for offline or unsupported remotes and unlinked ones", () => {
    const out = buildSyncStatuses(
      [pair({ remote: undefined }), pair({ remotePath: "remote://x/a", localPath: undefined })],
      [mac()],
    );
    expect(out.size).toBe(0);
  });

  it("aggregates a Mac row over every reachable linked remote", () => {
    const gulce = pair({ remotePath: "remote://gulce/kp", machineName: "claude-gulce" });
    const offline = pair({ remotePath: "remote://off/kp", machineName: "off", remote: undefined });
    expect(buildSyncStatuses([pair(), gulce, offline], [mac()]).get("/work/app")).toEqual({
      state: "synced",
      title: "In sync with claude-boa, claude-gulce (main @ a1b2c3d) · Click to sync",
    });
    const stale = { ...gulce, remote: git({ branch: "feat/x" }) };
    expect(buildSyncStatuses([pair(), stale], [mac()]).get("/work/app")).toEqual({
      state: "out_of_sync",
      title:
        "claude-boa: in sync · claude-gulce: out of sync (different branch (Mac: main · claude-gulce: feat/x)) · Switch both to the same branch",
    });
  });

  it("shows syncing over any other state, even before a status exists", () => {
    const out = buildSyncStatuses([pair()], [mac()], new Set(["/work/app/", "remote://new/p"]));
    expect(out.get("/work/app")?.state).toBe("syncing");
    expect(out.get("remote://new/p")?.state).toBe("syncing");
    expect(out.get("remote://boa/home/app")?.state).toBe("synced");
  });
});

describe("pairsToSync", () => {
  it("never falls back to an unreachable copy", () => {
    const offline = pair({ remotePath: "remote://off/kp", machineName: "off", remote: undefined });
    expect(pairsToSync([pair(), offline], "/work/app", [mac()])).toEqual([pair()]);
  });

  it("picks the out-of-sync remotes of a Mac row, else all of them", () => {
    const gulce = pair({ remotePath: "remote://gulce/kp", machineName: "claude-gulce" });
    const other = pair({ localPath: "/work/other", remotePath: "remote://boa/other" });
    expect(pairsToSync([pair(), gulce, other], "/work/app", [mac()])).toHaveLength(2);
    const stale = { ...gulce, remote: git({ dirty: true }) };
    expect(pairsToSync([pair(), stale], "/work/app", [mac()])).toEqual([stale]);
  });
});
