import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  newSession,
  type Session,
} from "../../features/sessions/model/session";

const remote = vi.hoisted(() => ({
  configureRemoteSession: vi.fn(),
  readRemoteSession: vi.fn(),
  remoteCatalog: vi.fn(),
  removeRemoteSession: vi.fn(),
  removeRemoteWorktree: vi.fn(),
  renameRemoteSession: vi.fn(),
  stopRemoteRun: vi.fn(),
}));
vi.mock("./remoteController", () => remote);

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(async () => undefined),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<object>()),
  invoke: tauri.invoke,
}));
vi.mock("@tauri-apps/api/event", async (original) => ({
  ...(await original<object>()),
  listen: vi.fn(async (name: string, handler: (event: never) => void) => {
    tauri.listeners.set(name, handler as never);
    return () => tauri.listeners.delete(name);
  }),
}));

const remoteProjects = vi.hoisted(() => ({ remoteProjectFor: vi.fn() }));
vi.mock(
  "../../features/connections/model/remoteProjects",
  async (original) => ({
    ...(await original<object>()),
    remoteProjectFor: remoteProjects.remoteProjectFor,
  }),
);

import {
  buildWebAccessDeps,
  connectControlRequests,
  type ControlRequestContext,
  type WebAccessContext,
} from "./surfaceBridgeController";

function chat(id: string): Session {
  return { ...newSession("claude", "/repo"), id };
}

function webContext(sessions: Session[] = []) {
  return {
    sessionsRef: { current: sessions },
    setSessions: vi.fn(),
    fleetSessions: () => sessions,
    interruptedSessionIdsRef: { current: new Set<string>() },
    launchQuickSessionRef: { current: vi.fn() },
    sessionDefaults: undefined,
    onSubmit: vi.fn(() => true),
    ensureOpenSession: vi.fn(),
    onModelChange: vi.fn(),
    onModelSettingsChange: vi.fn(),
    onRuntimeModeChange: vi.fn(),
    onApproval: vi.fn(),
    onQuestionReply: vi.fn(),
    onStop: vi.fn(),
    onRenameHistorySession: vi.fn(async () => undefined),
    onForkSession: vi.fn(async () => ({ id: "fork" })),
    onRemoveHistorySession: vi.fn(async () => true),
    onRemoveWorktree: vi.fn(async () => undefined),
    launchAutomation: vi.fn(),
    onUsageLimitResume: vi.fn(),
    onResumeInterrupted: vi.fn(),
  } satisfies WebAccessContext;
}

beforeEach(() => {
  vi.clearAllMocks();
  tauri.listeners.clear();
  remote.stopRemoteRun.mockReturnValue(false);
  remoteProjects.remoteProjectFor.mockReturnValue(undefined);
});

describe("buildWebAccessDeps", () => {
  it("reads the live session lists", () => {
    const ctx = webContext([chat("a")]);
    const deps = buildWebAccessDeps(ctx);
    ctx.sessionsRef.current = [chat("a"), chat("b")];
    expect(deps.sessions().map((session) => session.id)).toEqual(["a", "b"]);
    expect(deps.fleetSessions?.()).toHaveLength(1);
  });

  it("stops a tabless remote run on its machine, anything else here", () => {
    const ctx = webContext();
    const deps = buildWebAccessDeps(ctx);
    remote.stopRemoteRun.mockReturnValueOnce(true);
    deps.stop("remote-running:x");
    expect(ctx.onStop).not.toHaveBeenCalled();
    deps.stop("a");
    expect(ctx.onStop).toHaveBeenCalledWith("a");
  });

  it("removes a worktree here, or on the project's machine", async () => {
    const ctx = webContext();
    const deps = buildWebAccessDeps(ctx);
    await deps.removeWorktree!("/repo", "/repo-wt", true);
    expect(ctx.onRemoveWorktree).toHaveBeenCalledWith(
      "/repo",
      "/repo-wt",
      true,
      false,
    );
    const project = { projectId: "p" };
    remoteProjects.remoteProjectFor.mockReturnValue(project);
    await deps.removeWorktree!("remote://env/repo", "remote://env/wt", false);
    expect(remote.removeRemoteWorktree).toHaveBeenCalledWith(
      project,
      "remote://env/wt",
      false,
    );
  });

  it("renames an open remote tab after its host", async () => {
    const open = chat("a");
    const ctx = webContext([open]);
    const deps = buildWebAccessDeps(ctx);
    await deps.remote!.rename(open, "Title");
    expect(remote.renameRemoteSession).toHaveBeenCalledWith(open, "Title");
    expect(ctx.onRenameHistorySession).toHaveBeenCalledWith("a", "Title");
    await deps.remote!.rename(chat("closed"), "Other");
    expect(ctx.onRenameHistorySession).toHaveBeenCalledTimes(1);
  });

  it("forks, deletes and hosts Irgat chats the way the desktop does", async () => {
    const ctx = webContext();
    const deps = buildWebAccessDeps(ctx);
    await expect(deps.fork("a")).resolves.toBe("fork");
    expect(ctx.onForkSession).toHaveBeenCalledWith("a", undefined, false);
    await deps.remove("a");
    expect(ctx.onRemoveHistorySession).toHaveBeenCalledWith(
      "a",
      "delete",
      true,
    );
    const created = chat("irgat");
    deps.irgatHost.add(created);
    expect(ctx.sessionsRef.current).toEqual([created]);
    expect(ctx.setSessions).toHaveBeenCalledWith([created]);
    expect(deps.defaultMode?.()).toBeTruthy();
  });
});

describe("connectControlRequests", () => {
  const request = (namespace: string) => ({
    id: "reply-1",
    namespace,
    sessionId: "missing",
    requestId: "r-1",
    action: "sessions.list",
    input: {},
  });

  async function send(namespace: string) {
    const ctx = {
      sessionsRef: { current: [] },
      appReceipts: { current: new Map() },
    } as unknown as ControlRequestContext;
    const stop = connectControlRequests(ctx);
    await vi.waitFor(() =>
      expect(tauri.listeners.has("irgat-control-request")).toBe(true),
    );
    tauri.listeners.get("irgat-control-request")!({
      payload: request(namespace),
    });
    await vi.waitFor(() => expect(tauri.invoke).toHaveBeenCalled());
    stop();
    return tauri.invoke.mock.calls[0];
  }

  it("replies with the error of a request from an unknown namespace", async () => {
    expect(await send("nope")).toEqual([
      "control_reply",
      {
        id: "reply-1",
        response: { ok: false, error: "Unknown CLI namespace" },
      },
    ]);
  });

  it("refuses an app request from a session that is not open", async () => {
    expect(await send("app")).toEqual([
      "control_reply",
      {
        id: "reply-1",
        response: {
          ok: false,
          error: "This session cannot use the Irgatos app CLI",
        },
      },
    ]);
  });
});
