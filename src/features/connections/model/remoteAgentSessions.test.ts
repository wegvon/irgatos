import { beforeEach, describe, expect, it, vi } from "vitest";
import { newSession, type Block } from "../../sessions/model/session";
import type { HostSession } from "./protocol";

const remoteRequest = vi.fn();
const loadRemoteSession = vi.fn();
vi.mock("./connections", () => ({
  remoteRequest: (...args: unknown[]) => remoteRequest(...args),
  loadRemoteSession: (...args: unknown[]) => loadRemoteSession(...args),
  remoteMachineFor: async () => ({ id: "machine-1", environmentId: "env" }),
}));
vi.mock("./remoteProjects", async (original) => ({
  ...(await original<typeof import("./remoteProjects")>()),
  remoteProjectFor: (cwd: string) =>
    cwd === PROJECT
      ? { key: PROJECT, environmentId: "env", projectId: "proj", cwd: "/srv/app" }
      : undefined,
}));

const PROJECT = "remote://env/srv/app";

const {
  createRemoteAgentWorktree,
  draftRemoteAgentSession,
  listRemoteAgentSessions,
  loadRemoteAgentSession,
  remoteAgentSessionProject,
  remoteAgentWorktrees,
  removeRemoteAgentSession,
  resetRemoteAgentSessions,
  sendRemoteAgentSession,
  stopRemoteAgentSession,
  waitForRemoteSessionStopped,
} = await import("./remoteAgentSessions");

function snapshot(
  status: HostSession["status"],
  blocks: Block[] = [],
  extra: Partial<HostSession> = {},
): HostSession {
  return {
    session: { ...newSession("claude", "/srv/app"), id: "s1", blocks },
    projectId: "proj",
    revision: 4,
    status,
    updatedAt: 1,
    ...extra,
  };
}

async function listed() {
  remoteRequest.mockResolvedValueOnce([
    { id: "s1", title: "Review PRs", harness: "claude", model: "opus", status: "running", revision: 4, projectId: "proj", updatedAt: 1 },
  ]);
  return listRemoteAgentSessions(PROJECT);
}

beforeEach(() => {
  remoteRequest.mockReset();
  loadRemoteSession.mockReset();
  resetRemoteAgentSessions();
});

describe("sessions on another machine", () => {
  it("lists them from the machine and remembers their project", async () => {
    expect(await listed()).toEqual([
      { id: "s1", title: "Review PRs", harness: "claude", model: "opus", busy: true, hasDraft: false, archived: false },
    ]);
    expect(remoteRequest).toHaveBeenCalledWith("machine-1", "sessions.list", { projectId: "proj" });
    expect(remoteAgentSessionProject("s1")).toBe(PROJECT);
  });

  it("reads one placed in the remote project, its worktree addressed from here", async () => {
    await listed();
    loadRemoteSession.mockResolvedValueOnce(
      snapshot("running", [], {
        session: { ...newSession("claude", "/srv/app"), id: "s1", worktreeCwd: "/srv/app-wt/fix" },
      }),
    );
    const session = await loadRemoteAgentSession("s1");
    expect(session).toMatchObject({ id: "s1", cwd: PROJECT, busy: true, worktreeCwd: "remote://env/srv/app-wt/fix" });
  });

  it("refuses an unknown session", async () => {
    await expect(loadRemoteAgentSession("nope")).rejects.toThrow("not found");
  });

  it("sends a follow-up once per request ID", async () => {
    await listed();
    loadRemoteSession.mockResolvedValue(snapshot("idle"));
    remoteRequest.mockResolvedValueOnce({ commandId: "r:send", sessionId: "s1", revision: 5 });
    expect(await sendRemoteAgentSession("s1", "Now fix it", "r")).toEqual({
      alreadySubmitted: false,
      machineId: "machine-1",
    });
    expect(remoteRequest).toHaveBeenLastCalledWith("machine-1", "commands.dispatch", {
      type: "send", commandId: "r:send", sessionId: "s1", text: "Now fix it",
    });
    remoteRequest.mockResolvedValueOnce({ commandId: "r:send", sessionId: "s1", revision: 3 });
    expect((await sendRemoteAgentSession("s1", "Now fix it", "r")).alreadySubmitted).toBe(true);
  });

  it("says a running session is busy, and refuses one holding a draft", async () => {
    await listed();
    loadRemoteSession.mockResolvedValueOnce(snapshot("running"));
    remoteRequest.mockRejectedValueOnce(new Error("This session is already running"));
    await expect(sendRemoteAgentSession("s1", "x", "a")).rejects.toThrow("busy");
    loadRemoteSession.mockResolvedValueOnce(
      snapshot("idle", [{ id: "d", role: "user", text: "later", draft: true }]),
    );
    await expect(sendRemoteAgentSession("s1", "x", "b")).rejects.toThrow("draft");
  });

  it("saves a draft", async () => {
    await listed();
    loadRemoteSession.mockResolvedValueOnce(snapshot("idle"));
    remoteRequest.mockResolvedValueOnce({ commandId: "d:draft", sessionId: "s1", revision: 5 });
    expect(await draftRemoteAgentSession("s1", "Plan", "d")).toEqual({ alreadySaved: false, draft: true });
  });

  it("stops the running turn, and archives or deletes after stopping", async () => {
    await listed();
    loadRemoteSession.mockResolvedValue(snapshot("running", [], { runId: "run-9" }));
    remoteRequest.mockResolvedValue({});
    await stopRemoteAgentSession("s1");
    expect(remoteRequest).toHaveBeenLastCalledWith("machine-1", "commands.dispatch", {
      type: "cancel", commandId: "stop:s1:run-9", sessionId: "s1", runId: "run-9",
    });
    await removeRemoteAgentSession("s1", "archive");
    expect(remoteRequest).toHaveBeenLastCalledWith("machine-1", "sessions.update", {
      projectId: "proj", sessionId: "s1", archived: true,
    });
    loadRemoteSession.mockResolvedValue(snapshot("idle"));
    await removeRemoteAgentSession("s1", "delete");
    expect(remoteRequest).toHaveBeenLastCalledWith("machine-1", "sessions.delete", {
      projectId: "proj", sessionId: "s1",
    });
  });

  it("deletes a running session only once the machine says it stopped", async () => {
    await listed();
    const order: string[] = [];
    const states: HostSession["status"][] = ["running", "running", "running", "running", "interrupted"];
    loadRemoteSession.mockImplementation(async () => {
      const status = states.shift() ?? "interrupted";
      order.push(`load:${status}`);
      return snapshot(status, [], status === "running" ? { runId: "run-9" } : {});
    });
    remoteRequest.mockImplementation(async (_machine: string, method: string, params: { type?: string }) => {
      order.push(method === "commands.dispatch" ? `dispatch:${params.type}` : method);
      return {};
    });
    await removeRemoteAgentSession("s1", "delete");
    expect(order).toEqual([
      "load:running",
      "dispatch:cancel",
      "load:running",
      "load:running",
      "load:running",
      "load:interrupted",
      "sessions.delete",
    ]);
  });

  it("waits for a stop until the session is gone or the time is up", async () => {
    loadRemoteSession.mockRejectedValueOnce(new Error("Host rejected request: Session not found"));
    await expect(waitForRemoteSessionStopped("machine-1", "s1")).resolves.toBeUndefined();
    loadRemoteSession.mockResolvedValue(snapshot("running", [], { runId: "run-9" }));
    await expect(waitForRemoteSessionStopped("machine-1", "s1", 300)).rejects.toThrow("still stopping");
    loadRemoteSession.mockRejectedValueOnce(new Error("Machine is offline"));
    await expect(waitForRemoteSessionStopped("machine-1", "s1")).rejects.toThrow("offline");
  });

  it("lists and makes working copies with paths addressed from here", async () => {
    remoteRequest.mockResolvedValueOnce({
      worktrees: [{ path: "/srv/app", branch: "main", head: "abc", isMain: true, missing: false }],
      defaultRoot: "/srv/app-worktrees",
    });
    expect(await remoteAgentWorktrees(PROJECT)).toMatchObject({
      worktrees: [{ path: PROJECT, branch: "main", isMain: true }],
      defaultRoot: "remote://env/srv/app-worktrees",
    });
    remoteRequest.mockResolvedValueOnce({ path: "/srv/app-worktrees/fix", branch: "fix", head: "def", isMain: false, missing: false });
    expect((await createRemoteAgentWorktree(PROJECT, "fix", "HEAD", false)).path).toBe(
      "remote://env/srv/app-worktrees/fix",
    );
    expect(remoteRequest).toHaveBeenLastCalledWith("machine-1", "git.worktreeCreate", {
      projectId: "proj", branch: "fix", base: "HEAD", existing: false,
    });
  });
});
