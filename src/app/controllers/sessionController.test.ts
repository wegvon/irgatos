import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  newSession,
  type Block,
  type Session,
} from "../../features/sessions/model/session";

const store = vi.hoisted(() => ({ upsertSession: vi.fn() }));
vi.mock("../../features/sessions/data/sessionStore", async (original) => ({
  ...(await original<object>()),
  upsertSession: store.upsertSession,
}));

const remote = vi.hoisted(() => ({
  remoteProjectFor: vi.fn(),
  remoteSessionActions: vi.fn(),
}));
vi.mock(
  "../../features/connections/model/remoteProjects",
  async (original) => ({
    ...(await original<object>()),
    remoteProjectFor: remote.remoteProjectFor,
  }),
);
vi.mock(
  "../../features/connections/model/remoteSessionActions",
  async (original) => ({
    ...(await original<object>()),
    remoteSessionActions: remote.remoteSessionActions,
  }),
);

import {
  submitSessionTurn,
  type SessionTurnContext,
  lastAssistantTextInTurn,
  lastUserBlockId,
  providerSignInRequestKey,
  sameSettings,
  SessionPersistence,
  setsEqual,
  withPlanStatus,
} from "./sessionController";

const user = (id: string, text = "hi"): Block =>
  ({ id, role: "user", text }) as Block;
const assistant = (id: string, text: string): Block =>
  ({ id, role: "assistant", text }) as Block;

function chat(id: string, blocks: Block[] = [user("u1")]): Session {
  return { ...newSession("claude", "/repo"), id, blocks };
}

const noSkip = () => false;

beforeEach(() => {
  store.upsertSession.mockReset();
  remote.remoteProjectFor.mockReset();
  remote.remoteSessionActions.mockReset();
});

function turnContext(sessions: Session[], resending = false) {
  return {
    sessionsRef: { current: sessions },
    setSessions: vi.fn(),
    turnGen: { current: new Map() },
    flushHarnessEvents: vi.fn(),
    enqueueHarnessEvent: vi.fn(),
    editedResends: { isActive: () => resending },
  } as unknown as SessionTurnContext;
}

describe("submitSessionTurn", () => {
  it("hands a remote chat's prompt to its pane", () => {
    const session = chat("a");
    const submit = vi.fn(() => true);
    remote.remoteProjectFor.mockReturnValue({ projectId: "p" });
    remote.remoteSessionActions.mockReturnValue({ submit });
    const ctx = turnContext([session]);
    expect(submitSessionTurn(ctx, "a", "hello")).toBe(true);
    expect(submit).toHaveBeenCalledWith("hello", [], undefined);
    expect(ctx.flushHarnessEvents).not.toHaveBeenCalled();
  });

  it("refuses a prompt while an edited message is being resent", () => {
    const ctx = turnContext([chat("a")], true);
    expect(submitSessionTurn(ctx, "a", "hello")).toBe(false);
    expect(ctx.flushHarnessEvents).not.toHaveBeenCalled();
    expect(ctx.setSessions).not.toHaveBeenCalled();
  });
});

describe("SessionPersistence.observe", () => {
  it("writes a new user turn at once and queues the settled copy", () => {
    const persistence = new SessionPersistence();
    const persist = vi.fn();
    const session = chat("a");
    const delay = persistence.observe([session], {
      visibleIds: new Set(["a"]),
      now: 1_000,
      skip: noSkip,
      persist,
    });
    expect(persist).toHaveBeenCalledWith(session);
    expect(persistence.pending.get("a")).toBe(session);
    expect(delay).toBeGreaterThanOrEqual(0);
    expect(persistence.pendingSince).toBe(1_000);
  });

  it("ignores a session it has already seen, and one being removed", () => {
    const persistence = new SessionPersistence();
    const session = chat("a");
    persistence.seed([session]);
    const persist = vi.fn();
    expect(
      persistence.observe([session], {
        visibleIds: new Set(["a"]),
        now: 0,
        skip: noSkip,
        persist,
      }),
    ).toBeUndefined();
    const edited = { ...session, title: "Renamed" };
    expect(
      persistence.observe([edited], {
        visibleIds: new Set(["a"]),
        now: 0,
        skip: (id) => id === "a",
        persist,
      }),
    ).toBeUndefined();
    expect(persist).not.toHaveBeenCalled();
  });

  it("snapshots a running turn only every few seconds while it is shown", () => {
    const persistence = new SessionPersistence();
    const session = chat("a");
    persistence.seed([session]);
    const options = {
      visibleIds: new Set(["a"]),
      skip: noSkip,
      persist: vi.fn(),
    };
    const streaming = { ...session, busy: true, title: "1" };
    expect(persistence.observe([streaming], { ...options, now: 0 })).toBe(
      persistence.observe([streaming], { ...options, now: 0 }),
    );
    expect(persistence.takePending()).toEqual([streaming]);
    const later = { ...streaming, title: "2" };
    expect(
      persistence.observe([later], { ...options, now: 1 }),
    ).toBeUndefined();
    expect(persistence.pending.size).toBe(0);
  });

  it("queues a running turn that is parked out of view", () => {
    const persistence = new SessionPersistence();
    const session = chat("a");
    persistence.seed([session]);
    const parked = { ...session, busy: true };
    persistence.observe([parked], {
      visibleIds: new Set(),
      now: 0,
      skip: noSkip,
      persist: vi.fn(),
    });
    expect(persistence.pending.get("a")).toBe(parked);
  });

  it("forgets sessions that are no longer open", () => {
    const persistence = new SessionPersistence();
    const options = {
      visibleIds: new Set<string>(),
      now: 0,
      skip: noSkip,
      persist: vi.fn(),
    };
    persistence.observe([chat("a"), chat("b")], options);
    persistence.observe([chat("b")], options);
    expect([...persistence.observed.keys()]).toEqual(["b"]);
    expect([...persistence.pending.keys()]).toEqual(["b"]);
  });

  it("drops a removed session's fingerprints and reports it once", () => {
    const persistence = new SessionPersistence();
    const a = { ...chat("a"), providerSessionId: "p-a" };
    persistence.seed([a, chat("b")]);
    const removed = vi.fn();
    const options = {
      visibleIds: new Set<string>(),
      now: 0,
      skip: noSkip,
      persist: vi.fn(),
      removed,
    };
    persistence.observe([a, chat("b")], options);
    persistence.observe([chat("b")], options);
    persistence.observe([chat("b")], options);
    expect(removed).toHaveBeenCalledExactlyOnceWith(a);
    expect(persistence.lastPersisted.has("a")).toBe(false);
    expect(persistence.lastBoundProvider.has("a")).toBe(false);
    expect(persistence.lastPersistedUserBlock.has("a")).toBe(false);
    expect(persistence.lastPersisted.has("b")).toBe(true);
  });
});

describe("SessionPersistence.save", () => {
  it("skips a copy that is already on disk", async () => {
    const persistence = new SessionPersistence();
    const session = chat("a");
    persistence.seed([session]);
    const onSaved = vi.fn();
    await persistence.save(session, onSaved);
    expect(store.upsertSession).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("records what it wrote and reports the summary", async () => {
    const persistence = new SessionPersistence();
    const summary = { id: "a", cwd: "/repo" };
    store.upsertSession.mockResolvedValue(summary);
    const onSaved = vi.fn();
    await persistence.save(chat("a"), onSaved);
    expect(onSaved).toHaveBeenCalledWith(summary);
    expect(persistence.lastPersisted.has("a")).toBe(true);
  });

  it("keeps the session dirty when the write fails", async () => {
    const persistence = new SessionPersistence();
    store.upsertSession.mockRejectedValue(new Error("locked"));
    const onSaved = vi.fn();
    await persistence.save(chat("a"), onSaved);
    expect(onSaved).not.toHaveBeenCalled();
    expect(persistence.lastPersisted.has("a")).toBe(false);
  });
});

describe("session helpers", () => {
  it("marks a plan block's status", () => {
    const plan = { id: "p", role: "plan", text: "" } as Block;
    const next = withPlanStatus(chat("a", [plan]), "p", "building");
    expect(next.blocks[0].plan?.status).toBe("building");
  });

  it("reads the assistant's last reply in the current turn", () => {
    const session = chat("a", [
      user("u1"),
      assistant("a1", "first"),
      assistant("a2", "  "),
    ]);
    expect(lastAssistantTextInTurn(session)).toBe("first");
    expect(
      lastAssistantTextInTurn(chat("a", [assistant("a1", "x"), user("u2")])),
    ).toBe("");
  });

  it("keys a sign-in request by the turn that asked for it", () => {
    const session = chat("a", [user("u1"), assistant("a1", "x"), user("u2")]);
    expect(lastUserBlockId(session)).toBe("u2");
    expect(providerSignInRequestKey(session)).toBe("a:u2");
    expect(providerSignInRequestKey(chat("b", []))).toBe("b:auth");
  });

  it("compares sets and model settings by value", () => {
    expect(setsEqual(new Set([1, 2]), new Set([2, 1]))).toBe(true);
    expect(setsEqual(new Set([1]), new Set([1, 2]))).toBe(false);
    expect(sameSettings(undefined, {})).toBe(true);
    expect(sameSettings({ effort: "high" }, { effort: "low" })).toBe(false);
  });
});
