import { beforeEach, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ remote: vi.fn(), invoke: vi.fn() }));
vi.mock("./connections", () => ({ remoteRequest: calls.remote }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: calls.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("../../../platform/tauri/fs", () => ({ notifyGitChanged: () => {} }));
vi.mock("../../projects/model/recents", () => ({
  knownProjectPaths: () => ["/Users/me/app"],
  isLocalProject: () => true,
}));

import type { DeployRequest } from "./deployRequest";
import { approveRemoteDeploy, decideRemoteDeploy, deployInstructions, registerRemoteDeploy } from "./remoteDeploy";

const remote = { key: "remote://env/home/me/app", environmentId: "env", projectId: "p1", cwd: "/home/me/app" };
const context = { machineId: "m1", hostSessionId: "h1", remote };
const request: DeployRequest = {
  id: "r1",
  target: "prod",
  branch: "feature",
  commit: "abc1234",
  dirty: false,
  status: "pending_approval",
  requestedAt: 1,
  updatedAt: 1,
};
const status = { branch: "feature", head: "abc1234", ahead: 1, behind: 0, dirty: false, remoteUrl: "git@github.com:o/app.git" };

beforeEach(() => {
  calls.remote.mockReset();
  calls.invoke.mockReset();
  calls.remote.mockImplementation(async (_m: string, method: string, params: Record<string, unknown>) => {
    if (method === "projects.gitSync")
      return params.direction === "push" ? { ...status, ahead: 0, outcome: "pushed" } : status;
    if (method === "deploy.resolve") return { ...request, status: params.status };
    if (method === "deploy.instructions") return { text: "how to deploy" };
    throw new Error(method);
  });
});

it("pushes, runs only the target by name on the Mac and reports back", async () => {
  calls.invoke.mockImplementation(async (command: string) => {
    if (command === "remote_deploy_link") return "/Users/me/app";
    if (command === "remote_deploy_run")
      return { status: "succeeded", exitCode: 0, urls: ["https://x.app"], output: "ok", ranIn: "repo", command: "vercel --prod" };
    throw new Error(command);
  });
  const progress: { stage: string; runId?: string }[] = [];
  await approveRemoteDeploy(context, request, (next) => progress.push(next));
  const run = calls.invoke.mock.calls.find((call) => call[0] === "remote_deploy_run")![1];
  // The Mac gets a target and the exact commit, never a command.
  expect(run).toMatchObject({ localPath: "/Users/me/app", target: "prod", branch: "feature", commit: "abc1234" });
  expect(run).not.toHaveProperty("command");
  // The card can cancel this exact run on the Mac.
  expect(progress.find((entry) => entry.runId)?.runId).toBe(run.runId);
  const resolved = calls.remote.mock.calls.filter((call) => call[1] === "deploy.resolve").map((call) => call[2]);
  expect(resolved[0]).toMatchObject({ sessionId: "h1", requestId: "r1", status: "syncing" });
  expect(resolved.at(-1)).toMatchObject({ status: "succeeded", exitCode: 0, urls: ["https://x.app"], output: "ok" });
  expect(calls.remote).toHaveBeenCalledWith("m1", "projects.gitSync", { projectId: "p1", direction: "push" });
});

it("reports a failure the agent can act on", async () => {
  calls.invoke.mockImplementation(async (command: string) => {
    if (command === "remote_deploy_link") return null;
    throw new Error(command);
  });
  await approveRemoteDeploy(context, request);
  const last = calls.remote.mock.calls.filter((call) => call[1] === "deploy.resolve").at(-1)![2];
  expect(last.status).toBe("failed");
  expect(last.output).toContain("No Mac repo is linked");
});

it("answers Fleet and phone decisions only for a chat open on the Mac", async () => {
  await expect(decideRemoteDeploy("shell-x", request, "deny")).rejects.toThrow("Open this chat");
  const unregister = registerRemoteDeploy("shell-1", context);
  await decideRemoteDeploy("shell-1", request, "deny");
  expect(calls.remote).toHaveBeenCalledWith("m1", "deploy.resolve", { sessionId: "h1", requestId: "r1", status: "denied" });
  unregister();
  await expect(decideRemoteDeploy("shell-1", request, "deny")).rejects.toThrow("Open this chat");
});

it("tells the agent about Mac deploys only when a command is set", async () => {
  calls.invoke.mockImplementation(async (command: string) =>
    command === "remote_deploy_link" ? "/Users/me/app" : { autoSync: true, prodCommand: "" },
  );
  expect(await deployInstructions("m1", remote, "h1")).toBeUndefined();
  calls.invoke.mockImplementation(async (command: string) =>
    command === "remote_deploy_link" ? "/Users/me/app" : { autoSync: true, prodCommand: "vercel --prod" },
  );
  expect(await deployInstructions("m1", remote, "h1")).toBe("how to deploy");
});
