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
  sendRemoteSessionTurn: vi.fn(),
  startRemoteChatSession: vi.fn(),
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
  createIrgat,
  saveIrgatSessionId,
} from "../../features/irgats/model/irgat";
import { clearHabitRun, markHabitRun } from "../../features/irgats/model/irgatHabits";
import {
  buildWebAccessDeps,
  connectControlRequests,
  connectSecretRequests,
  secretCardChat,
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

describe("Vault cards of hidden habit and task runs", () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  function setup(open?: (id: string) => Promise<Session | null>, closed = false) {
    const stored = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    });
    const target = new EventTarget();
    vi.stubGlobal("window", {
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
      setTimeout,
    });
    const irgat = createIrgat([]);
    saveIrgatSessionId(irgat.id, "irgat-chat");
    markHabitRun("habit-run", irgat.id);
    const sessionsRef = {
      current: [...(closed ? [] : [chat("irgat-chat")]), chat("habit-run"), chat("plain")],
    };
    const submit = vi.fn(async () => true);
    const stop = connectSecretRequests({
      sessionsRef,
      setSessions: vi.fn(),
      persistSession: vi.fn(),
      submitSessionRef: { current: submit as never },
    }, open);
    const blocksOf = (id: string) =>
      sessionsRef.current.find((session) => session.id === id)!.blocks;
    return { sessionsRef, submit, blocksOf, stop };
  }

  it("shows the card in its Irgat's chat and continues the run once answered", async () => {
    const { sessionsRef, submit, blocksOf, stop } = setup();
    await Promise.resolve();
    expect(secretCardChat(sessionsRef.current, "habit-run")).toBe("irgat-chat");
    expect(secretCardChat(sessionsRef.current, "plain")).toBe("plain");
    const request = {
      requestId: "q1",
      sessionId: "habit-run",
      name: "OVH_TOKEN",
      hosts: ["api.ovh.com"],
    };
    tauri.listeners.get("secrets:request")!({ payload: request });
    await flush();
    expect(blocksOf("habit-run")).toEqual([]);
    const [card] = blocksOf("irgat-chat");
    // It keeps the run's session, so saving it authorizes the run.
    expect(card.secretRequest).toMatchObject({ sessionId: "habit-run", state: "pending" });
    window.dispatchEvent(
      new CustomEvent("irgatos:secret-answered", {
        detail: { blockId: card.id, request: { ...card.secretRequest!, state: "saved" } },
      }),
    );
    expect(blocksOf("irgat-chat")[0].secretRequest?.state).toBe("saved");
    expect(submit).toHaveBeenCalledWith(
      "habit-run",
      expect.stringContaining("OVH_TOKEN"),
      [],
      { internal: true },
    );

    tauri.listeners.get("secrets:approval")!({
      payload: { requestId: "a1", sessionId: "habit-run", secretId: "s1", name: "OVH_TOKEN" },
    });
    await flush();
    const approval = blocksOf("irgat-chat").find((block) => block.secretApproval)!;
    expect(approval.secretApproval?.sessionId).toBe("habit-run");
    window.dispatchEvent(
      new CustomEvent("irgatos:secret-approved", {
        detail: { blockId: approval.id, approval: { ...approval.secretApproval!, state: "once" } },
      }),
    );
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[1][0]).toBe("habit-run");
    stop();
    clearHabitRun("habit-run");
    vi.unstubAllGlobals();
  });

  it("keeps a chat's own card in that chat", async () => {
    const { blocksOf, stop } = setup();
    await Promise.resolve();
    tauri.listeners.get("secrets:request")!({
      payload: { requestId: "q2", sessionId: "plain", name: "KEY", hosts: ["a.com"] },
    });
    await flush();
    expect(blocksOf("plain")).toHaveLength(1);
    expect(blocksOf("irgat-chat")).toHaveLength(0);
    stop();
    clearHabitRun("habit-run");
    vi.unstubAllGlobals();
  });

  it("opens its Irgat's chat when it is closed, instead of hiding the card", async () => {
    let sessionsRef!: { current: Session[] };
    const open = vi.fn(async (id: string) => {
      const opened = chat(id);
      sessionsRef.current = [...sessionsRef.current, opened];
      return opened;
    });
    const setupResult = setup(open, true);
    sessionsRef = setupResult.sessionsRef;
    await Promise.resolve();
    tauri.listeners.get("secrets:request")!({
      payload: { requestId: "q3", sessionId: "habit-run", name: "OVH", hosts: ["a.com"] },
    });
    await flush();
    expect(open).toHaveBeenCalledWith("irgat-chat");
    expect(setupResult.blocksOf("irgat-chat")).toHaveLength(1);
    expect(setupResult.blocksOf("habit-run")).toHaveLength(0);
    setupResult.stop();
    clearHabitRun("habit-run");
    vi.unstubAllGlobals();
  });
});
