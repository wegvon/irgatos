// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { reportRemoteMachineStatus } from "../model/connections";
import { rememberRemoteProject, remoteProjectKey } from "../model/remoteProjects";
import { notifyProjectSyncChanged, type GitSyncStatus } from "../model/remoteSync";
import { loadProjectSync, REMOTE_STATUS_CONCURRENCY, useProjectSyncStatus } from "./useProjectSyncStatus";
import type { RemoteMachine } from "../model/protocol";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const machine: RemoteMachine = {
  id: "boa",
  name: "claude-boa",
  environmentId: "env",
  endpoint: "ssh://me@boa",
};
const status = (over: Partial<GitSyncStatus> = {}): GitSyncStatus => ({
  branch: "main",
  head: "a1b2c3d4",
  ahead: 0,
  behind: 0,
  dirty: false,
  remoteUrl: "github.com/o/app",
  ...over,
});
let remote: GitSyncStatus | Error;
let container: HTMLDivElement;
let root: Root;
let api: ReturnType<typeof useProjectSyncStatus> | undefined;
const REMOTE = remoteProjectKey("env", "/home/app");

function Probe({ paths }: { paths: string[] }) {
  api = useProjectSyncStatus(paths);
  return null;
}
const render = async (paths: string[]) => {
  await act(async () => root.render(createElement(Probe, { paths })));
  await act(async () => vi.advanceTimersByTimeAsync(500));
};
const calls = (command: string) => vi.mocked(invoke).mock.calls.filter(([name]) => name === command);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  localStorage.clear();
  reportRemoteMachineStatus(machine.id, true);
  rememberRemoteProject("env", { id: "p1", cwd: "/home/app" } as never);
  remote = status();
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "remote_machines") return [machine];
    if (command === "remote_request") {
      if (remote instanceof Error) throw remote;
      const { direction } = (args as { params: { direction: string } }).params;
      return direction === "status" ? remote : { ...remote, outcome: "up_to_date" };
    }
    if (command === "remote_deploy_config_get") return { autoSync: false, prodCommand: "" };
    if (command === "remote_sync_local_repo")
      return { outcome: "up_to_date", branch: "main", head: "a1b2c3d4", behind: 0, ahead: 0 };
    if (command === "remote_deploy_link") return "/work/app";
    if (command === "remote_local_git_status")
      return [{ path: "/work/app", isGit: true, ...status() }];
    throw new Error(`Unexpected ${command}`);
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

it("stays idle when the rail has no remote project", async () => {
  await render(["/work/app"]);
  expect(vi.mocked(invoke)).not.toHaveBeenCalled();
  expect(api?.statusFor("/work/app")).toBeUndefined();
});

it("pairs rows and re-checks when a sync finishes", async () => {
  await render(["/work/app", REMOTE]);
  expect(calls("remote_local_git_status")).toHaveLength(1);
  expect(api?.statusFor(REMOTE)?.state).toBe("synced");
  expect(api?.statusFor("/work/app")?.state).toBe("synced");
  remote = status({ dirty: true });
  await act(async () => {
    notifyProjectSyncChanged();
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(api?.statusFor(REMOTE)?.state).toBe("out_of_sync");
  expect(api?.statusFor("/work/app")?.title).toContain("uncommitted changes on remote");
});

it("re-checks exactly once after a badge click, then clears the spinner", async () => {
  await render(["/work/app", REMOTE]);
  const statusCalls = () =>
    calls("remote_request").filter(([, a]) => (a as { params: { direction?: string } }).params.direction === "status")
      .length;
  const before = statusCalls();
  let done: Promise<void> | undefined;
  act(() => {
    done = api?.syncNow(REMOTE);
  });
  expect(api?.statusFor(REMOTE)?.state).toBe("syncing");
  await act(async () => {
    await done;
    await vi.advanceTimersByTimeAsync(2_000);
  });
  // One status inside the sync itself, one for the badge re-check: no second round.
  expect(statusCalls()).toBe(before + 2);
  expect(api?.statusFor(REMOTE)?.state).toBe("synced");
});

it("says nothing for an offline or unsupported remote", async () => {
  remote = new Error("Unknown method projects.gitSync");
  await render(["/work/app", REMOTE]);
  expect(api?.statusFor(REMOTE)).toBeUndefined();
  expect(api?.statusFor("/work/app")).toBeUndefined();
  expect(calls("remote_local_git_status")).toHaveLength(0);
});

it("skips a machine known to be offline and re-checks when it comes back", async () => {
  reportRemoteMachineStatus(machine.id, false);
  await render(["/work/app", REMOTE]);
  expect(calls("remote_request")).toHaveLength(0);
  await act(async () => {
    reportRemoteMachineStatus(machine.id, true);
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(api?.statusFor(REMOTE)?.state).toBe("synced");
});

it("stops polling and listening once unmounted", async () => {
  await render([REMOTE]);
  const before = calls("remote_request").length;
  act(() => root.unmount());
  root = createRoot(container);
  await act(async () => {
    notifyProjectSyncChanged();
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(180_000);
  });
  expect(calls("remote_request").length).toBe(before);
});

it("polls every minute only while the window is visible", async () => {
  await render([REMOTE]);
  const before = calls("remote_request").length;
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(calls("remote_request").length).toBe(before + 1);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await act(async () => vi.advanceTimersByTimeAsync(120_000));
  expect(calls("remote_request").length).toBe(before + 1);
});

it(`asks at most ${REMOTE_STATUS_CONCURRENCY} remotes at once`, async () => {
  const paths = Array.from({ length: 7 }, (_, i) => {
    rememberRemoteProject("env", { id: `p${i}`, cwd: `/home/p${i}` } as never);
    return remoteProjectKey("env", `/home/p${i}`);
  });
  let inFlight = 0;
  let peak = 0;
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command !== "remote_request") return null;
    peak = Math.max(peak, ++inFlight);
    await new Promise((resolve) => setTimeout(resolve, 10));
    inFlight--;
    return status();
  });
  const done = loadProjectSync(paths, [machine]);
  await vi.advanceTimersByTimeAsync(100);
  await done;
  expect(peak).toBe(REMOTE_STATUS_CONCURRENCY);
});
