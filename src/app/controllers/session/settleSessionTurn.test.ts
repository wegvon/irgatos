import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Block, Session } from "../../../features/sessions/model/session";
import { FOLLOW_THROUGH_PROMPT } from "../../../features/irgats/model/irgatFollowThrough";
import { followUpBusySession } from "./busySessionFollowUp";
import { settleSessionTurn } from "./settleSessionTurn";

const mocks = vi.hoisted(() => ({
  isIrgatSession: vi.fn(() => true),
  isHiddenRun: vi.fn(() => false),
}));

vi.mock("../../../features/irgats/model/irgat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../features/irgats/model/irgat")>();
  return {
    ...actual,
    findIrgat: () => undefined,
    irgatForSession: () => undefined,
    irgatLook: () => ({ name: "Serverhop" }),
    isIrgatSession: mocks.isIrgatSession,
  };
});

vi.mock("../../../features/irgats/model/irgatHabits", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../features/irgats/model/irgatHabits")>();
  return {
    ...actual,
    hiddenRunIrgat: () => undefined,
    isHiddenRun: mocks.isHiddenRun,
  };
});

vi.mock("../../../features/quotas/model/irgatUsageShare", () => ({
  lastTurnMetrics: () => ({}),
  recordUsage: () => undefined,
  turnWeight: () => 0,
}));

vi.mock("../../../features/irgats/model/outsideActions", () => ({
  outsideActionsIn: () => [],
  recordOutsideActions: () => undefined,
}));

vi.mock("../../../features/sessions/model/completionGate", () => ({
  completionGateStatus: () => undefined,
  gateAppliesToTurn: () => false,
  loadProjectGate: () => null,
  loadSessionGate: () => null,
  resolveCompletionGate: () => null,
}));

vi.mock("../../../features/code-pipeline/model/autoReview", () => ({
  autoReviewAppliesToTurn: () => false,
}));

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "s1",
    harness: "claude",
    cwd: "/tmp",
    title: "Serverhop",
    busy: true,
    blocks: [
      { id: "u1", role: "user", text: "Kontrol et" } as Block,
      { id: "a1", role: "assistant", text: "Sunucuyu kontrol edeceğim." } as Block,
    ],
    ...overrides,
  } as Session;
}

describe("settleSessionTurn follow-through", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.isIrgatSession.mockReturnValue(true);
    mocks.isHiddenRun.mockReturnValue(false);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("defers the follow-through nudge until the settled session is no longer busy", () => {
    const session = makeSession({ busy: true });
    const sessionsRef = { current: [session] };
    const submit = vi.fn();
    const turnGen = { current: new Map([["s1", 1]]) };

    settleSessionTurn(
      {
        sessionsRef,
        turnGen,
        editedResends: { finish: vi.fn() } as never,
        completionGate: { afterTurn: vi.fn(), clear: vi.fn() } as never,
        autoReview: undefined,
        submitSessionRef: { current: submit },
      },
      {
        sessionId: "s1",
        gen: 1,
        intent: "default",
        controlOutcome: { status: "completed", text: "Sunucuyu kontrol edeceğim." },
        controlText: "Sunucuyu kontrol edeceğim.",
      },
    );

    // Must not submit synchronously while sessionsRef still holds busy: true.
    expect(submit).not.toHaveBeenCalled();

    // React commits stopStreaming(session) before the next tick.
    sessionsRef.current = [{ ...session, busy: false }];
    vi.runAllTimers();

    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith("s1", FOLLOW_THROUGH_PROMPT, [], {
      internal: true,
    });
  });

  it("skips the follow-through nudge if the session is still busy or has queued user messages", () => {
    const session = makeSession({ busy: true });
    const sessionsRef = { current: [session] };
    const submit = vi.fn();
    const turnGen = { current: new Map([["s1", 1]]) };

    settleSessionTurn(
      {
        sessionsRef,
        turnGen,
        editedResends: { finish: vi.fn() } as never,
        completionGate: { afterTurn: vi.fn(), clear: vi.fn() } as never,
        autoReview: undefined,
        submitSessionRef: { current: submit },
      },
      {
        sessionId: "s1",
        gen: 1,
        intent: "default",
        controlOutcome: { status: "completed", text: "Sunucuyu kontrol edeceğim." },
        controlText: "Sunucuyu kontrol edeceğim.",
      },
    );

    vi.runAllTimers();
    expect(submit).not.toHaveBeenCalled();
  });

  it("never queues or renders internal prompts in followUpBusySession", () => {
    const session = makeSession({ busy: true });
    const setSessions = vi.fn();
    const accepted = followUpBusySession(
      {
        sessionsRef: { current: [session] },
        setSessions,
        turnGen: { current: new Map([["s1", 1]]) },
        flushHarnessEvents: vi.fn(),
        enqueueHarnessEvent: vi.fn(),
        dismissNoticesForContinuedSession: vi.fn(),
      },
      {
        sessionId: "s1",
        current: session,
        text: FOLLOW_THROUGH_PROMPT,
        attachments: [],
        options: { internal: true },
        intent: "default",
        rawCommand: false,
        submittedText: FOLLOW_THROUGH_PROMPT,
        harnessText: FOLLOW_THROUGH_PROMPT,
        initialWorkCwd: "/tmp",
        operatorMatched: false,
        irgat: true,
      },
    );

    expect(accepted).toBe(false);
    expect(setSessions).not.toHaveBeenCalled();
  });
});
