import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  newSession,
  type Session,
} from "../../features/sessions/model/session";
import type { WorkspaceTab } from "../../features/workspace/model/layout";
import { HOST_PROTOCOL_VERSION } from "../../features/connections/model/protocol";

const connections = vi.hoisted(() => ({
  loadRemoteSession: vi.fn(),
  refreshRemoteProjectSessions: vi.fn(),
  remoteMachineFor: vi.fn(),
  remoteRequest: vi.fn(),
  remoteSessionFor: vi.fn(),
}));
const projects = vi.hoisted(() => ({
  parseRemotePath: vi.fn(),
  remoteProjectFor: vi.fn(),
}));
const running = vi.hoisted(() => ({ remoteRunningTarget: vi.fn() }));
const state = vi.hoisted(() => ({ remoteSessionState: vi.fn() }));
const fs = vi.hoisted(() => ({ notifyGitChanged: vi.fn() }));
const chatStart = vi.hoisted(() => ({
  startRemoteChat: vi.fn(),
  sendRemoteTurn: vi.fn(),
}));
vi.mock("../../features/connections/model/remoteChatStart", () => chatStart);

vi.mock("../../features/connections/model/connections", () => connections);
vi.mock("../../features/connections/model/remoteProjects", () => projects);
vi.mock(
  "../../features/connections/model/remoteRunningSessions",
  () => running,
);
vi.mock("../../features/connections/model/remoteSessionState", () => state);
vi.mock("../../platform/tauri/fs", () => fs);

import {
  configureRemoteSession,
  readRemoteSession,
  remoteCatalog,
  remoteSessionTab,
  remoteSessionTarget,
  removeRemoteSession,
  removeRemoteWorktree,
  renameRemoteSession,
  sendRemoteSessionTurn,
  startRemoteChatSession,
  stopRemoteRun,
  withClearedRemoteShell,
  withRemoteSnapshot,
} from "./remoteController";

const project = {
  key: "remote://env-1/repo",
  environmentId: "env-1",
  projectId: "p-1",
  cwd: "/repo",
};
const machine = {
  id: "m-1",
  name: "box",
  endpoint: "http://box",
  environmentId: "env-1",
};

function shell(id = "shell-1"): Session {
  return { ...newSession("claude", project.key), id };
}

beforeEach(() => {
  vi.clearAllMocks();
  running.remoteRunningTarget.mockReturnValue(undefined);
  projects.remoteProjectFor.mockImplementation((path: string) =>
    path === project.key ? project : undefined,
  );
  connections.remoteSessionFor.mockImplementation((id: string) =>
    id === "shell-1" ? "host-1" : undefined,
  );
  connections.remoteMachineFor.mockResolvedValue(machine);
  connections.remoteRequest.mockResolvedValue(undefined);
});

describe("remoteSessionTarget", () => {
  it("finds the machine and host session behind a remote tab", async () => {
    await expect(remoteSessionTarget(shell())).resolves.toEqual({
      project,
      machine,
      hostId: "host-1",
    });
  });

  it("uses a tabless Fleet row's own project and host session", async () => {
    running.remoteRunningTarget.mockReturnValue({
      project: project.key,
      sessionId: "host-9",
    });
    const stub = { ...newSession("claude", "~"), id: "remote-running:x" };
    await expect(remoteSessionTarget(stub)).resolves.toMatchObject({
      hostId: "host-9",
    });
  });

  it("is undefined for a local chat or a machine that is not connected", async () => {
    await expect(
      remoteSessionTarget(newSession("claude", "/local")),
    ).resolves.toBeUndefined();
    connections.remoteMachineFor.mockResolvedValue(undefined);
    await expect(remoteSessionTarget(shell())).resolves.toBeUndefined();
  });
});

it("reads a remote chat from its host's snapshot", async () => {
  const snapshot = { status: "idle" };
  const restored = { ...shell(), title: "From host" };
  connections.loadRemoteSession.mockResolvedValue(snapshot);
  state.remoteSessionState.mockReturnValue(restored);
  await expect(readRemoteSession(shell())).resolves.toBe(restored);
  expect(connections.loadRemoteSession).toHaveBeenCalledWith("m-1", "host-1");
  expect(state.remoteSessionState).toHaveBeenCalledWith(
    expect.objectContaining({ id: "shell-1" }),
    snapshot,
    project,
  );
});

describe("removeRemoteSession", () => {
  it("cancels a running turn and waits for it before deleting", async () => {
    vi.useFakeTimers();
    connections.loadRemoteSession
      .mockResolvedValueOnce({ status: "running", runId: "run-1" })
      .mockResolvedValueOnce({ status: "idle" });
    const removing = removeRemoteSession(shell());
    await vi.runAllTimersAsync();
    await expect(removing).resolves.toBe(true);
    vi.useRealTimers();
    expect(connections.remoteRequest.mock.calls).toEqual([
      [
        "m-1",
        "commands.dispatch",
        {
          type: "cancel",
          commandId: "stop:host-1:run-1",
          sessionId: "host-1",
          runId: "run-1",
        },
      ],
      ["m-1", "sessions.delete", { projectId: "p-1", sessionId: "host-1" }],
    ]);
  });

  it("is false for a chat with no host session", async () => {
    await expect(removeRemoteSession(shell("other"))).resolves.toBe(false);
    expect(connections.remoteRequest).not.toHaveBeenCalled();
  });
});

describe("remoteCatalog", () => {
  it("asks the host for its providers and the project's models", async () => {
    const models = { claude: [{ id: "opus", name: "Opus" }] };
    connections.remoteRequest.mockImplementation(
      async (_machine: string, method: string) =>
        method === "environment.describe"
          ? {
              protocolVersion: HOST_PROTOCOL_VERSION,
              environmentId: "env-1",
              providers: ["claude"],
            }
          : { models },
    );
    await expect(remoteCatalog(project.key)).resolves.toEqual({
      harnesses: ["claude"],
      models,
    });
    expect(connections.remoteRequest).toHaveBeenCalledWith(
      "m-1",
      "models.list",
      { projectId: "p-1" },
    );
  });

  it("refuses a host that speaks another protocol", async () => {
    connections.remoteRequest.mockResolvedValue({ protocolVersion: -1 });
    await expect(remoteCatalog(project.key)).rejects.toThrow(
      "incompatible Irgatos Host",
    );
  });

  it("asks for the machine to be connected first", async () => {
    connections.remoteMachineFor.mockResolvedValue(undefined);
    await expect(remoteCatalog(project.key)).rejects.toThrow(
      "Connect this project's machine first.",
    );
    await expect(remoteCatalog("/local")).rejects.toThrow(
      "Connect this project's machine first.",
    );
  });
});

it("configures and renames a remote chat on its host", async () => {
  const config = {
    model: "opus",
    modelSettings: {},
    runtimeMode: "full-access" as const,
  };
  await configureRemoteSession(shell(), config);
  expect(connections.remoteRequest).toHaveBeenCalledWith(
    "m-1",
    "commands.dispatch",
    expect.objectContaining({
      type: "configure",
      sessionId: "host-1",
      ...config,
    }),
  );
  await renameRemoteSession(shell(), "New title");
  expect(connections.remoteRequest).toHaveBeenCalledWith(
    "m-1",
    "sessions.update",
    { projectId: "p-1", sessionId: "host-1", title: "New title" },
  );
  expect(connections.refreshRemoteProjectSessions).toHaveBeenCalledOnce();
  await expect(renameRemoteSession(shell("other"), "x")).rejects.toThrow(
    "This remote chat has not started on its machine yet.",
  );
});

it("asks to connect the machine only when the machine is missing", async () => {
  connections.remoteMachineFor.mockResolvedValue(undefined);
  await expect(renameRemoteSession(shell(), "x")).rejects.toThrow(
    "Connect this chat's machine first.",
  );
  await expect(
    configureRemoteSession(shell("other"), {
      model: "m",
      modelSettings: {},
      runtimeMode: "supervised",
    }),
  ).rejects.toThrow("Connect this chat's machine first.");
  expect(connections.remoteRequest).not.toHaveBeenCalled();
});

describe("startRemoteChatSession", () => {
  const launch = {
    prompt: "Fix it",
    cwd: project.key,
    harness: "claude" as const,
    model: "opus",
    runtimeMode: "full-access" as const,
    workspaceMode: "worktree" as const,
    worktreeBase: "main",
    intent: "plan" as const,
    reveal: false,
  };

  it("starts on the host, then opens the tab as already started", async () => {
    const order: string[] = [];
    chatStart.startRemoteChat.mockImplementation(async () => {
      order.push("host");
      return "host-7";
    });
    const openShell = vi.fn(async () => {
      order.push("tab");
    });
    await startRemoteChatSession(launch, "shell-9", openShell);
    expect(chatStart.startRemoteChat).toHaveBeenCalledWith(project, machine, {
      shellId: "shell-9",
      prompt: "Fix it",
      attachments: undefined,
      harness: "claude",
      model: "opus",
      modelSettings: undefined,
      runtimeMode: "full-access",
      intent: "plan",
      worktreeBase: "main",
    });
    expect(openShell).toHaveBeenCalledWith({ ...launch, started: true }, "shell-9");
    expect(order).toEqual(["host", "tab"]);
  });

  it("opens no tab when the host start fails or the machine is missing", async () => {
    chatStart.startRemoteChat.mockRejectedValue(new Error("worktree failed"));
    const openShell = vi.fn();
    await expect(
      startRemoteChatSession(launch, "shell-9", openShell),
    ).rejects.toThrow("worktree failed");
    connections.remoteMachineFor.mockResolvedValue(undefined);
    await expect(
      startRemoteChatSession(launch, "shell-9", openShell),
    ).rejects.toThrow("Connect this project's machine first.");
    expect(openShell).not.toHaveBeenCalled();
  });
});

it("sends a follow-up straight to a started chat's host", async () => {
  await sendRemoteSessionTurn(shell(), "More", [], "plan");
  expect(chatStart.sendRemoteTurn).toHaveBeenCalledWith(
    project,
    machine,
    "host-1",
    "More",
    [],
    "plan",
  );
  await expect(
    sendRemoteSessionTurn(shell("other"), "More", [], "default"),
  ).rejects.toThrow("has not started on its machine yet");
});

describe("removeRemoteWorktree", () => {
  it("removes the worktree by its host path", async () => {
    projects.parseRemotePath.mockReturnValue({ hostPath: "/repo-wt" });
    await removeRemoteWorktree(project, "remote://env-1/repo-wt", true);
    expect(connections.remoteRequest).toHaveBeenCalledWith(
      "m-1",
      "git.worktreeRemove",
      { projectId: "p-1", path: "/repo-wt", force: true },
    );
    expect(fs.notifyGitChanged).toHaveBeenCalledOnce();
  });

  it("asks for a host update when the host cannot delete worktrees", async () => {
    connections.remoteRequest.mockRejectedValue(
      new Error("Unsupported host method"),
    );
    await expect(removeRemoteWorktree(project, "/wt", false)).rejects.toThrow(
      "Update this machine's Irgatos Host",
    );
    expect(fs.notifyGitChanged).not.toHaveBeenCalled();
  });
});

describe("stopRemoteRun", () => {
  it("leaves an ordinary chat to the caller", () => {
    expect(stopRemoteRun("shell-1")).toBe(false);
  });

  it("cancels a tabless Fleet row's run on its machine", async () => {
    running.remoteRunningTarget.mockReturnValue({
      project: project.key,
      sessionId: "host-2",
    });
    connections.loadRemoteSession.mockResolvedValue({
      status: "running",
      runId: "run-2",
    });
    expect(stopRemoteRun("remote-running:x")).toBe(true);
    await vi.waitFor(() =>
      expect(connections.remoteRequest).toHaveBeenCalledWith(
        "m-1",
        "commands.dispatch",
        {
          type: "cancel",
          commandId: "stop:host-2:run-2",
          sessionId: "host-2",
          runId: "run-2",
        },
      ),
    );
  });
});

describe("remote shells", () => {
  it("finds the tab that shows a host session", () => {
    const tab = {
      id: "tab-1",
      layout: { type: "leaf", id: "shell-1" },
    } as unknown as WorkspaceTab;
    expect(remoteSessionTab([tab], "host-1")).toBe(tab);
    expect(remoteSessionTab([tab], "host-2")).toBeUndefined();
  });

  it("clears a shell whose host session went away", () => {
    const busy = { ...shell(), busy: true, title: "Old" };
    const [cleared] = withClearedRemoteShell([busy], "shell-1");
    expect(cleared).toMatchObject({
      title: "New remote session",
      blocks: [],
      busy: false,
    });
  });

  it("applies a host snapshot to its shell only", () => {
    const other = shell("other");
    const sessions = [shell(), other];
    state.remoteSessionState.mockImplementation((entry: Session) => ({
      ...entry,
      title: "Updated",
    }));
    const next = withRemoteSnapshot(sessions, "shell-1", {} as never);
    expect(next[0].title).toBe("Updated");
    expect(next[1]).toBe(other);
    expect(withRemoteSnapshot(sessions, "missing", {} as never)).toBe(sessions);
  });
});
