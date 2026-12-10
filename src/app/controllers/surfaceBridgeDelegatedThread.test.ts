// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { setComposerDraft } from "../../features/sessions/model/draftCache";
import { newTab, type WorkspaceTab } from "../../features/workspace/model/layout";
import { IrgatSessionCompletionBatches } from "../../features/irgats/model/irgatSessionCompletion";
import type { ControlOutcome } from "../../features/orchestration/model/orchestration";
import { newSession, type Block, type Session } from "../../features/sessions/model/session";
import {
  DELEGATED_THREAD_ARCHIVE_MS,
  delegatedThreadSettledQuietly,
  handleControlRequest,
  type ControlRequestContext,
} from "./surfaceBridgeController";

const done: ControlOutcome = { status: "completed", text: "Done." };
const sender = { id: "asistan", name: "Asistan", color: "#fff" };

/** A `From Asistan` thread whose one delegated turn ended. */
function thread(patch: Partial<Session> = {}, extra: Block[] = []): Session {
  return {
    ...newSession("claude", "/irgat"),
    title: "From Asistan",
    blocks: [
      { id: "u1", role: "user", text: "Check the backups", fromIrgat: sender },
      { id: "a1", role: "assistant", text: "Backups are fine." },
      ...extra,
    ],
    ...patch,
  };
}

it("archives a thread whose delegated turn finished with nothing for the user", () => {
  expect(delegatedThreadSettledQuietly(thread(), done)).toBe(true);
  // A project-access card the user already answered no longer holds it.
  expect(
    delegatedThreadSettledQuietly(
      thread({}, [
        {
          id: "pa",
          role: "approval",
          text: "Allow /code/app",
          irgatProjectAccess: { irgatId: "i", project: "/code/app" },
          approval: { requestId: 2, decided: "allow" },
        } as Block,
      ]),
      done,
    ),
  ).toBe(true);
});

it("keeps a thread with an open question or usage limit even once its worktree is gone", () => {
  const gone = { worktreeRemoved: true };
  expect(
    delegatedThreadSettledQuietly(
      thread({ ...gone, pendingQuestion: { questions: [{ prompt: "Which?" }] } as never }),
      done,
    ),
  ).toBe(false);
  expect(
    delegatedThreadSettledQuietly(thread({ ...gone, usageLimit: { resetsAt: 1 } as never }), done),
  ).toBe(false);
});

it("keeps a thread with unsent text in its composer", () => {
  const session = thread();
  setComposerDraft(session.id, "Actually, also check");
  expect(delegatedThreadSettledQuietly(session, done)).toBe(false);
  setComposerDraft(session.id, "");
  expect(delegatedThreadSettledQuietly(session, done)).toBe(true);
});

it("keeps a thread the user is writing a draft in", () => {
  expect(
    delegatedThreadSettledQuietly(
      thread({}, [{ id: "d", role: "user", text: "maybe", draft: true }]),
      done,
    ),
  ).toBe(false);
});

it("keeps a thread that failed, is gone, or is still running", () => {
  expect(delegatedThreadSettledQuietly(thread(), { status: "failed", text: "" })).toBe(false);
  expect(delegatedThreadSettledQuietly(thread(), { status: "cancelled", text: "" })).toBe(false);
  expect(delegatedThreadSettledQuietly(undefined, done)).toBe(false);
  expect(delegatedThreadSettledQuietly(thread({ busy: true }), done)).toBe(false);
  expect(
    delegatedThreadSettledQuietly(
      thread({ queuedMessages: [{ id: "q", text: "next", attachments: [] }] as never }),
      done,
    ),
  ).toBe(false);
});

it("keeps a thread a person wrote in", () => {
  expect(
    delegatedThreadSettledQuietly(
      thread({}, [{ id: "u2", role: "user", text: "Also check logs" }]),
      done,
    ),
  ).toBe(false);
});

it("keeps a thread that waits on the user", () => {
  const waiting: Block[][] = [
    [{ id: "ap", role: "approval", text: "rm -rf build", approval: { requestId: 1 } } as Block],
    [
      {
        id: "pa",
        role: "approval",
        text: "Allow /code/app",
        irgatProjectAccess: { irgatId: "i", project: "/code/app" },
        approval: { requestId: 2 },
      } as Block,
    ],
    [
      {
        id: "pr",
        role: "approval",
        text: "Set up Muhasebe",
        irgatProposal: { name: "Muhasebe" } as never,
        approval: { requestId: 3 },
      } as Block,
    ],
    [
      {
        id: "sr",
        role: "assistant",
        text: "",
        secretRequest: { name: "KEY", state: "pending" } as never,
      } as Block,
    ],
    [
      {
        id: "sa",
        role: "assistant",
        text: "",
        secretApproval: { name: "KEY", state: "pending" } as never,
      } as Block,
    ],
  ];
  for (const extra of waiting)
    expect(delegatedThreadSettledQuietly(thread({}, extra), done)).toBe(false);
  expect(
    delegatedThreadSettledQuietly(
      thread({ pendingQuestion: { questions: [{ prompt: "Which?" }] } as never }),
      done,
    ),
  ).toBe(false);
  expect(
    delegatedThreadSettledQuietly(thread({ usageLimit: { resetsAt: 1 } as never }), done),
  ).toBe(false);
});

// ---- messageIrgat: a busy recipient's "From" thread, end to end ----

const irgats = vi.hoisted(() => ({
  sender: { id: "asistan", sessionId: "asistan-chat", color: "#fff", projects: [] },
  recipient: {
    id: "muhasebe",
    sessionId: "muhasebe-main",
    color: "#000",
    projects: [],
    childSessionIds: [] as string[],
  },
}));
vi.mock("../../features/irgats/model/irgat", async (original) => {
  const byId = (id: string) =>
    [irgats.sender, irgats.recipient].find((irgat) => irgat.id === id);
  const owner = (sessionId: string) =>
    sessionId === "asistan-chat"
      ? irgats.sender
      : sessionId.startsWith("muhasebe") || irgats.recipient.childSessionIds.includes(sessionId)
        ? irgats.recipient
        : undefined;
  return {
    ...(await original<object>()),
    findIrgat: byId,
    irgatForSession: owner,
    isIrgatSession: (id: string) => !!owner(id),
    irgatLook: (irgat: { id: string }) => ({ name: irgat.id === "asistan" ? "Asistan" : "Muhasebe" }),
    irgatSessionIds: (irgat: { sessionId: string; childSessionIds?: string[] }) => [
      irgat.sessionId,
      ...(irgat.childSessionIds ?? []),
    ],
    updateIrgat: vi.fn(),
  };
});
vi.mock("../../features/irgats/model/irgatWorkspace", async (original) => ({
  ...(await original<object>()),
  ensureIrgatSession: vi.fn(async () => mainChat),
  createIrgatChildSession: vi.fn((_irgatId: string, parent: Session, _titles: unknown, options: { title: string }) => {
    const child = { ...newSession("claude", parent.cwd), id: "muhasebe-from", title: options.title };
    irgats.recipient.childSessionIds.push(child.id);
    return child;
  }),
}));
vi.mock("../../features/sessions/data/sessionStore", async (original) => ({
  ...(await original<object>()),
  upsertSession: vi.fn(async () => undefined),
}));
const captured = vi.hoisted(() => ({ deps: undefined as undefined | Record<string, unknown> }));
vi.mock("../../features/agent-app/model/agentApp", async (original) => ({
  ...(await original<object>()),
  handleAgentApp: (_source: unknown, _id: unknown, _action: unknown, _input: unknown, deps: Record<string, unknown>) => {
    captured.deps = deps;
    return Promise.resolve(undefined);
  },
}));

const mainChat: Session = { ...newSession("claude", "/irgat"), id: "muhasebe-main", busy: true };

afterEach(() => {
  vi.useRealTimers();
  irgats.recipient.childSessionIds = [];
});

/** Sends Muhasebe a message from Asistan while its main chat is busy. */
async function sendWhileBusy(
  thread: { topic?: string } = {},
  screen = {
    tabsRef: { current: [] as WorkspaceTab[] },
    irgatViewIdRef: { current: null as string | null },
    shownIrgatSessionIdRef: { current: undefined as string | undefined },
  },
) {
  const source: Session = { ...newSession("claude", "/irgat"), id: "asistan-chat" };
  const sessionsRef = { current: [source, mainChat] };
  let settleTurn!: (outcome: ControlOutcome) => void;
  const removeSession = vi.fn(async () => true);
  const ctx = {
    sessionsRef,
    setSessions: vi.fn(),
    persistSession: vi.fn(),
    submitSessionRef: {
      current: vi.fn((_id: string, _text: string, _files: unknown, options: { onSettled: typeof settleTurn }) => {
        settleTurn = options.onSettled;
        return true;
      }),
    },
    appReceipts: { current: new Map() },
    ensureOpenSessionRef: { current: async () => null },
    irgatCompletionBatches: { current: new IrgatSessionCompletionBatches(() => undefined) },
    turnGen: { current: new Map() },
    switchingWorktrees: { current: new Map() },
    removingSessionIds: { current: new Set<string>() },
    sidebarCwdRef: { current: "/irgat" },
    stopSessionRef: { current: vi.fn() },
    saveDraftRef: { current: vi.fn() },
    removeSessionRef: { current: removeSession },
    launchQuickSessionRef: { current: vi.fn() },
    flushHarnessEvents: vi.fn(),
    screen,
  } as unknown as ControlRequestContext;
  await handleControlRequest(ctx, {
    id: "r",
    namespace: "app",
    sessionId: "asistan-chat",
    requestId: "req",
    action: "irgats.send",
    input: {},
  });
  const messageIrgat = captured.deps!.messageIrgat as (...args: unknown[]) => Promise<{ sessionId: string }>;
  const sent = await messageIrgat("muhasebe", "Check the backups", "req-1", "asistan", thread);
  /** The thread's turn ends; `patch` is how it looks once the app re-renders. */
  const finish = (outcome: ControlOutcome, patch: Partial<Session> = {}) => {
    const delegated = sessionsRef.current.find((session) => session.id === sent.sessionId)!;
    sessionsRef.current = sessionsRef.current.map((session) =>
      session.id === delegated.id
        ? {
            ...delegated,
            busy: true,
            blocks: [
              { id: "u1", role: "user", text: "Check the backups", fromIrgat: { id: "asistan", name: "Asistan", color: "#fff" } },
              { id: "a1", role: "assistant", text: "Backups are fine." },
            ],
          }
        : session,
    );
    settleTurn(outcome);
    sessionsRef.current = sessionsRef.current.map((session) =>
      session.id === delegated.id ? { ...session, busy: false, ...patch } : session,
    );
  };
  return { sent, finish, removeSession, sessionsRef, screen };
}

it("archives a busy-fallback From thread through the app's archive once its turn ends quietly", async () => {
  const { sent, finish, removeSession } = await sendWhileBusy();
  expect(sent.sessionId).toBe("muhasebe-from");
  vi.useFakeTimers();
  finish(done);
  expect(removeSession).not.toHaveBeenCalled();
  vi.advanceTimersByTime(DELEGATED_THREAD_ARCHIVE_MS);
  expect(removeSession).toHaveBeenCalledWith("muhasebe-from", "archive", true, "cli");
});

it("keeps a From thread the user started writing in, or one that is still busy", async () => {
  const draft = await sendWhileBusy();
  vi.useFakeTimers();
  draft.finish(done, {
    blocks: [{ id: "d", role: "user", text: "wait", draft: true }],
  });
  vi.advanceTimersByTime(DELEGATED_THREAD_ARCHIVE_MS);
  expect(draft.removeSession).not.toHaveBeenCalled();
  vi.useRealTimers();
  irgats.recipient.childSessionIds = [];
  const busy = await sendWhileBusy();
  vi.useFakeTimers();
  busy.finish(done, { busy: true });
  vi.advanceTimersByTime(DELEGATED_THREAD_ARCHIVE_MS);
  expect(busy.removeSession).not.toHaveBeenCalled();
});

it("never archives a thread the sender opened under a topic", async () => {
  const { finish, removeSession } = await sendWhileBusy({ topic: "Backups" });
  vi.useFakeTimers();
  finish(done);
  vi.advanceTimersByTime(DELEGATED_THREAD_ARCHIVE_MS);
  expect(removeSession).not.toHaveBeenCalled();
});

it("keeps a From thread the user has open in a tab or the Irgat view", async () => {
  const tab = await sendWhileBusy();
  tab.screen.tabsRef.current = [newTab(tab.sent.sessionId)];
  vi.useFakeTimers();
  tab.finish(done);
  vi.advanceTimersByTime(DELEGATED_THREAD_ARCHIVE_MS);
  expect(tab.removeSession).not.toHaveBeenCalled();
  vi.useRealTimers();
  irgats.recipient.childSessionIds = [];
  const view = await sendWhileBusy();
  view.screen.shownIrgatSessionIdRef.current = view.sent.sessionId;
  vi.useFakeTimers();
  view.finish(done);
  vi.advanceTimersByTime(DELEGATED_THREAD_ARCHIVE_MS);
  expect(view.removeSession).not.toHaveBeenCalled();
});

it("archives once when the turn reports settling twice", async () => {
  const { finish, removeSession } = await sendWhileBusy();
  vi.useFakeTimers();
  finish(done);
  vi.advanceTimersByTime(DELEGATED_THREAD_ARCHIVE_MS / 2);
  finish(done);
  vi.advanceTimersByTime(DELEGATED_THREAD_ARCHIVE_MS * 3);
  expect(removeSession).toHaveBeenCalledTimes(1);
});

it("does not archive a thread that is gone before the check runs", async () => {
  const { sent, finish, removeSession, sessionsRef } = await sendWhileBusy();
  vi.useFakeTimers();
  finish(done);
  sessionsRef.current = sessionsRef.current.filter((session) => session.id !== sent.sessionId);
  vi.advanceTimersByTime(DELEGATED_THREAD_ARCHIVE_MS);
  expect(removeSession).not.toHaveBeenCalled();
});
