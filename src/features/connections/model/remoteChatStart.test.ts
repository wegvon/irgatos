import { beforeEach, expect, it, vi } from "vitest";

const connections = vi.hoisted(() => ({
  loadRemoteSession: vi.fn(),
  rememberRemotePendingWorktree: vi.fn(),
  rememberRemoteSession: vi.fn(),
  remoteRequest: vi.fn(),
}));
vi.mock("./connections", () => connections);
vi.mock("./remoteAttachments", () => ({
  uploadRemoteAttachments: vi.fn(async () => []),
}));
vi.mock("./remoteDeploy", () => ({
  deployInstructions: vi.fn(async () => "Ask the Mac to deploy."),
}));
vi.mock("./remoteBrowser", () => ({
  browserInstructions: vi.fn(async () => "Use the Mac's Browser."),
}));
vi.mock("./remoteSync", () => ({
  BEFORE_TURN_TIMEOUT_MS: 1000,
  pullRemoteBeforeTurn: vi.fn(async () => {}),
  withTimeout: <T,>(promise: Promise<T>) => promise,
}));
vi.mock("../../sessions/model/standingPrompt", () => ({
  withStandingPrompt: () => ({ context: "Standing rules." }),
}));
vi.mock("../../source-control/model/worktrees", () => ({
  temporaryWorktreeBranchName: () => "irgat/tmp",
}));

import { sendRemoteTurn, startRemoteChat } from "./remoteChatStart";

const project = {
  key: "remote://env-1/repo",
  environmentId: "env-1",
  projectId: "p-1",
  cwd: "/repo",
};
const machine = { id: "m-1", name: "box", endpoint: "http://box", environmentId: "env-1" };
const start = {
  shellId: "shell-1",
  prompt: "Fix the tests",
  harness: "claude" as const,
  model: "opus",
  runtimeMode: "full-access" as const,
  intent: "plan" as const,
  worktreeBase: "main",
};

/** The host's answers by method, recording every call in order. */
function host(fail?: string) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  connections.remoteRequest.mockImplementation(
    async (_machine: string, method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      const step = method === "commands.dispatch" ? String(params.type) : method;
      if (step === fail) throw `Error: Host rejected request: ${step} failed`;
      if (method === "git.worktreeCreate") return { path: "/repo-wt", branch: "irgat/tmp" };
      if (method === "commands.dispatch") return { sessionId: "host-1" };
      return {};
    },
  );
  return calls;
}

beforeEach(() => {
  vi.clearAllMocks();
});

it("creates the worktree, the host session and the first turn before resolving", async () => {
  const calls = host();
  await expect(startRemoteChat(project, machine, start)).resolves.toBe("host-1");
  expect(calls.map((call) => String(call.params.type ?? call.method))).toEqual([
    "git.worktreeCreate",
    "create",
    "send",
  ]);
  expect(calls[1]!.params).toMatchObject({
    projectId: "p-1",
    worktreeCwd: "/repo-wt",
    autoWorktreeBranch: "irgat/tmp",
    harness: "claude",
    model: "opus",
    runtimeMode: "full-access",
  });
  expect(calls[2]!.params).toMatchObject({
    sessionId: "host-1",
    text: "Fix the tests",
    intent: "plan",
    context: "Standing rules.\n\nAsk the Mac to deploy.\n\nUse the Mac's Browser.",
  });
  expect(connections.rememberRemoteSession).toHaveBeenCalledWith("shell-1", "host-1");
  expect(connections.rememberRemotePendingWorktree).toHaveBeenCalledWith("shell-1", "/repo-wt");
});

it.each(["git.worktreeCreate", "create"])("rejects with the host's error when %s fails", async (step) => {
  host(step);
  await expect(startRemoteChat(project, machine, start)).rejects.toThrow(
    `Host rejected request: ${step} failed`,
  );
  expect(connections.rememberRemoteSession).not.toHaveBeenCalled();
});

it("deletes the empty host session when the first turn fails", async () => {
  const calls = host("send");
  await expect(startRemoteChat(project, machine, start)).rejects.toThrow("send failed");
  expect(calls.at(-1)).toEqual({
    method: "sessions.delete",
    params: { projectId: "p-1", sessionId: "host-1" },
  });
  expect(connections.rememberRemoteSession).not.toHaveBeenCalled();
});

it("refuses a provider the host cannot run", async () => {
  await expect(
    startRemoteChat(project, machine, { ...start, harness: "irgat" as never }),
  ).rejects.toThrow("cannot run on this project's machine");
  expect(connections.remoteRequest).not.toHaveBeenCalled();
});

it("sends a follow-up, or queues it behind a running turn", async () => {
  const calls = host();
  connections.loadRemoteSession.mockResolvedValue({ status: "idle", session: { busy: false } });
  await sendRemoteTurn(project, machine, "host-1", "More", []);
  connections.loadRemoteSession.mockResolvedValue({ status: "running", session: { busy: true } });
  await sendRemoteTurn(project, machine, "host-1", "Later", [], "plan");
  expect(calls.map((call) => call.params)).toEqual([
    expect.objectContaining({ type: "send", sessionId: "host-1", text: "More", intent: "default" }),
    expect.objectContaining({ type: "queue", sessionId: "host-1", text: "Later", intent: "plan" }),
  ]);
});

it("reports an unreachable machine instead of a quiet failure", async () => {
  connections.loadRemoteSession.mockRejectedValue("Error: connection refused");
  await expect(sendRemoteTurn(project, machine, "host-1", "More", [])).rejects.toThrow(
    /^connection refused$/,
  );
});
