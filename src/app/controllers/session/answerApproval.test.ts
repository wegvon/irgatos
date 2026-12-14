import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  newSession,
  type Session,
} from "../../../features/sessions/model/session";

const engine = vi.hoisted(() => ({ respondSessionApproval: vi.fn() }));
vi.mock(
  "../../../features/local-engine/model/localEngineRouting",
  async (original) => ({
    ...(await original<object>()),
    respondSessionApproval: engine.respondSessionApproval,
  }),
);

const harness = vi.hoisted(() => ({ setHarnessRuntimeMode: vi.fn() }));
vi.mock("../../../integrations/harness", async (original) => ({
  ...(await original<object>()),
  setHarnessRuntimeMode: harness.setHarnessRuntimeMode,
}));

const grant = vi.hoisted(() => vi.fn(async () => true));
vi.mock("../../../features/irgats/model/irgatHabits", async (original) => ({
  ...(await original<object>()),
  grantHabitFreeHand: grant,
}));
vi.mock("../../../features/irgats/model/irgat", async (original) => ({
  ...(await original<object>()),
  irgatForSession: (id: string) => (id === "chat" ? { id: "irgat-1" } : undefined),
  isIrgatSession: (id: string) => id === "chat",
}));

import {
  isHiddenRunTrusted,
  markHabitRun,
  relayApproval,
  userAnsweredRequest,
} from "../../../features/irgats/model/irgatHabits";
import { answerApproval, type AnswerApprovalContext } from "./answerApproval";

function context(sessions: Session[]) {
  return {
    remoteRunningRef: { current: undefined },
    sessionsRef: { current: sessions },
    decideIrgatBlockRef: { current: vi.fn() },
    appendLiveRef: { current: vi.fn() },
    submitSessionRef: { current: vi.fn() },
  } as unknown as AnswerApprovalContext;
}

beforeEach(() => {
  engine.respondSessionApproval.mockReset();
  harness.setHarnessRuntimeMode.mockReset();
  grant.mockClear();
});

describe("answerApproval", () => {
  it("passes a plain approval to the session's harness", () => {
    const session = { ...newSession("claude", "/repo"), id: "s" };
    answerApproval(context([session]), "s", 7, "allow");
    expect(engine.respondSessionApproval).toHaveBeenCalledWith(
      "claude",
      "s",
      7,
      "allow",
      false,
    );
    expect(harness.setHarnessRuntimeMode).not.toHaveBeenCalled();
  });

  it("ignores a session whose worktree was removed, or one not open", () => {
    const gone = {
      ...newSession("claude", "/repo"),
      id: "s",
      worktreeRemoved: true,
    };
    answerApproval(context([gone]), "s", 7, "allow");
    answerApproval(context([]), "x", 7, "deny");
    expect(engine.respondSessionApproval).not.toHaveBeenCalled();
  });
});

describe("allowing a hidden run for good", () => {
  function relayed(runId: string, sourceId: string) {
    const run = { ...newSession("claude", "/repo"), id: runId };
    const ids = [11, 12].map((requestId, i) =>
      relayApproval({ irgatId: "chat", runId, requestId, blockId: `${runId}-b${i}` }),
    );
    const chat: Session = {
      ...newSession("claude", "/irgat"),
      id: "chat",
      blocks: ids.map((requestId, i) => ({
        id: `${runId}-b${i}`,
        role: "approval",
        text: "git push",
        approval: { requestId },
        irgatHabit: { id: sourceId, name: "Sabah", at: 0 },
      })),
    };
    return { run, chat, ids };
  }

  it("trusts the run, allows every open request and frees the habit", () => {
    const { run, chat, ids } = relayed("run-h", "habit-1");
    markHabitRun(run.id, "irgat-1");
    const ctx = context([chat, run]);
    answerApproval(ctx, "chat", ids[0], "allowAll");
    expect(isHiddenRunTrusted(run.id)).toBe(true);
    expect(engine.respondSessionApproval.mock.calls).toEqual([
      ["claude", run.id, 11, "allow"],
      ["claude", run.id, 12, "allow"],
    ]);
    expect(ctx.decideIrgatBlockRef.current).toHaveBeenCalledWith("chat", "run-h-b0", "allow");
    expect(ctx.decideIrgatBlockRef.current).toHaveBeenCalledWith("chat", "run-h-b1", "allow");
    expect(grant).toHaveBeenCalledWith("irgat-1", "habit-1");
    // The run's watcher must not answer them again before the harness confirms.
    expect(userAnsweredRequest(run.id, 11)).toBe(true);
    expect(userAnsweredRequest(run.id, 12)).toBe(true);
  });

  it("trusts nothing for a run that is already gone", () => {
    const { chat, ids } = relayed("run-gone", "habit-2");
    const ctx = context([chat]);
    answerApproval(ctx, "chat", ids[0], "allowAll");
    expect(isHiddenRunTrusted("run-gone")).toBe(false);
    expect(engine.respondSessionApproval).not.toHaveBeenCalled();
    expect(ctx.decideIrgatBlockRef.current).toHaveBeenCalledWith("chat", "run-gone-b0", "cancelled");
  });

  it("trusts only the current run of a task wake-up", () => {
    const { run, chat, ids } = relayed("run-t", "task:t1");
    answerApproval(context([chat, run]), "chat", ids[1], "allowAll");
    expect(isHiddenRunTrusted(run.id)).toBe(true);
    expect(engine.respondSessionApproval).toHaveBeenCalledTimes(2);
    expect(grant).not.toHaveBeenCalled();
  });

  it("gives any other chat full access, live", () => {
    const session = { ...newSession("claude", "/repo"), id: "plain" };
    answerApproval(context([session]), "plain", 7, "allowAll");
    expect(engine.respondSessionApproval).toHaveBeenCalledWith("claude", "plain", 7, "allow", true);
    expect(harness.setHarnessRuntimeMode).toHaveBeenCalledWith("claude", "plain", "full-access");
    expect(grant).not.toHaveBeenCalled();
  });

  it("saves full access on the chat when the app can, so the next turn keeps it", () => {
    const session = { ...newSession("claude", "/repo"), id: "plain" };
    const setRuntimeMode = vi.fn();
    answerApproval({ ...context([session]), setRuntimeMode }, "plain", 7, "allowAll");
    expect(setRuntimeMode).toHaveBeenCalledWith("plain", "full-access");
    expect(engine.respondSessionApproval).toHaveBeenCalledWith("claude", "plain", 7, "allow", true);
  });
});
