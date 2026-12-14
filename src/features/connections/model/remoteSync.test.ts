import { beforeEach, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  remote: vi.fn(),
  invoke: vi.fn(),
  gitChanged: vi.fn(),
}));
vi.mock("./connections", () => ({ remoteRequest: calls.remote }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: calls.invoke }));
vi.mock("../../../platform/tauri/fs", () => ({ notifyGitChanged: calls.gitChanged }));
vi.mock("../../projects/model/recents", () => ({
  knownProjectPaths: () => ["/Users/me/app", "remote://env/home/me/app"],
  isLocalProject: (path: string) => !path.startsWith("remote://"),
}));

import { DEFAULT_DEPLOY_CONFIG } from "./deployConfig";
import { localSyncText, pullRemoteBeforeTurn, syncRemoteProject } from "./remoteSync";

const remote = { key: "remote://env/home/me/app", environmentId: "env", projectId: "p1", cwd: "/home/me/app" };
const status = (patch = {}) => ({
  branch: "main",
  head: "abc",
  ahead: 0,
  behind: 0,
  dirty: false,
  remoteUrl: "git@github.com:o/app.git",
  ...patch,
});

beforeEach(() => {
  calls.remote.mockReset();
  calls.invoke.mockReset();
  calls.gitChanged.mockReset();
});

function mac({
  link = "/Users/me/app" as string | null,
  autoSync = true,
  local = { outcome: "updated", branch: "main", head: "def4567", behind: 0 },
} = {}) {
  calls.invoke.mockImplementation(async (command: string) => {
    if (command === "remote_deploy_link") return link;
    if (command === "remote_deploy_config_get") return { autoSync, prodCommand: "" };
    if (command === "remote_sync_local_repo") return local;
    throw new Error(`unexpected ${command}`);
  });
}

it("pushes remote commits, then fast-forwards the linked Mac repo", async () => {
  mac();
  calls.remote.mockImplementation(async (_m: string, _method: string, params: { direction: string }) =>
    params.direction === "status" ? status({ ahead: 2 }) : { ...status(), outcome: "pushed" },
  );
  const summary = await syncRemoteProject("m1", remote, { auto: true });
  expect(calls.remote.mock.calls.map((call) => call[2].direction)).toEqual(["status", "push"]);
  expect(calls.invoke).toHaveBeenCalledWith("remote_sync_local_repo", { localPath: "/Users/me/app", branch: "main" });
  expect(calls.gitChanged).toHaveBeenCalledWith("/Users/me/app");
  expect(summary).toEqual({ tone: "done", text: "Pushed 2 remote commits. Mac repo fast-forwarded to main @ def4567." });
});

it("auto-sync stays out of the way without a linked repo or with it turned off", async () => {
  calls.remote.mockResolvedValue(status({ ahead: 1 }));
  mac({ link: null });
  expect(await syncRemoteProject("m1", remote, { auto: true })).toBeUndefined();
  mac({ autoSync: false });
  expect(await syncRemoteProject("m1", remote, { auto: true })).toBeUndefined();
  // Only the status was read: nothing pushed or pulled.
  expect(calls.remote.mock.calls.every((call) => call[2].direction === "status")).toBe(true);
});

it("keeps auto-sync off until the user turns it on", () => {
  expect(DEFAULT_DEPLOY_CONFIG.autoSync).toBe(false);
});

it("leaves a dirty Mac repo alone with a calm notice", () => {
  expect(localSyncText({ outcome: "dirty", branch: "main", head: "a", behind: 3 }, "main")).toEqual({
    tone: "warn",
    text: "Mac repo has uncommitted changes, so it was left as is (3 new commits waiting).",
  });
  expect(localSyncText({ outcome: "other_branch", branch: "wip", head: "a", behind: 0 }, "main").text).toContain(
    "on wip, not main",
  );
});

it("never blocks a turn: a hung or failing host is skipped", async () => {
  vi.useFakeTimers();
  calls.remote.mockReturnValue(new Promise(() => {}));
  const waiting = pullRemoteBeforeTurn("m1", remote);
  await vi.advanceTimersByTimeAsync(8_000);
  await expect(waiting).resolves.toBeUndefined();
  vi.useRealTimers();
  calls.remote.mockRejectedValue(new Error("Unsupported method"));
  await expect(pullRemoteBeforeTurn("m1", remote)).resolves.toBeUndefined();
});

it("pulls the remote copy before a turn only when it is clean and linked", async () => {
  mac();
  calls.remote.mockImplementation(async (_m: string, _method: string, params: { direction: string }) =>
    params.direction === "status" ? status() : { ...status(), outcome: "updated" },
  );
  await pullRemoteBeforeTurn("m1", remote);
  expect(calls.remote.mock.calls.map((call) => call[2].direction)).toEqual(["status", "pull"]);
  calls.remote.mockClear();
  calls.remote.mockResolvedValue(status({ dirty: true }));
  await pullRemoteBeforeTurn("m1", remote);
  expect(calls.remote.mock.calls.map((call) => call[2].direction)).toEqual(["status"]);
});
