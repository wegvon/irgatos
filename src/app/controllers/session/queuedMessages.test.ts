import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  newSession,
  type Session,
} from "../../../features/sessions/model/session";
import { CONTINUE_PROMPT } from "../../../features/sessions/model/inFlight";

const irgats = vi.hoisted(() => ({ irgatForSession: vi.fn() }));
vi.mock("../../../features/irgats/model/irgat", async (original) => ({
  ...(await original<object>()),
  irgatForSession: irgats.irgatForSession,
}));

import {
  resumeSessionQueue,
  type ResumeSessionQueueContext,
} from "./queuedMessages";

function harness(session: Session) {
  let sessions = [session];
  const onSubmit = vi.fn(() => true);
  const ctx: ResumeSessionQueueContext = {
    sessionsRef: { current: sessions },
    setSessions: (next) => {
      sessions = typeof next === "function" ? next(sessions) : next;
    },
    onSubmit,
  };
  return { ctx, onSubmit, current: () => sessions[0] };
}

function paused(overrides: Partial<Session> = {}): Session {
  return {
    ...newSession("claude", "/repo"),
    id: "s",
    queueStatus: "paused",
    queuedMessages: [{ id: "q1", text: "next", attachments: [] }],
    ...overrides,
  };
}

beforeEach(() => irgats.irgatForSession.mockReset());

describe("resumeSessionQueue", () => {
  it("continues a paused queue with a steering continue prompt", () => {
    const { ctx, onSubmit, current } = harness(paused());
    resumeSessionQueue(ctx, "s");
    expect(current().queueStatus).toBe("resuming");
    expect(onSubmit).toHaveBeenCalledWith("s", CONTINUE_PROMPT, [], {
      followUpBehavior: "steer",
    });
  });

  it("does nothing for an active, empty or busy queue", () => {
    for (const session of [
      paused({ queueStatus: "active" }),
      paused({ queuedMessages: [] }),
      paused({ busy: true }),
    ]) {
      const { ctx, onSubmit, current } = harness(session);
      resumeSessionQueue(ctx, "s");
      expect(onSubmit).not.toHaveBeenCalled();
      expect(current()).toBe(session);
    }
  });

  it("re-activates an Irgat's queue and clears message errors", () => {
    irgats.irgatForSession.mockReturnValue({ id: "irgat" });
    const { ctx, onSubmit, current } = harness(
      paused({
        queuedMessages: [
          { id: "q1", text: "x", attachments: [], error: "failed" },
        ],
      }),
    );
    resumeSessionQueue(ctx, "s");
    expect(onSubmit).not.toHaveBeenCalled();
    expect(current().queueStatus).toBe("active");
    expect(current().queuedMessages?.[0]?.error).toBeUndefined();
  });

  it("retries an unsent message instead of sending a continue", () => {
    const { ctx, onSubmit, current } = harness(
      paused({
        queuedMessages: [
          { id: "q1", text: "x", attachments: [], error: "failed" },
        ],
      }),
    );
    resumeSessionQueue(ctx, "s");
    expect(onSubmit).not.toHaveBeenCalled();
    expect(current().queuedMessages?.[0]?.error).toBeUndefined();
  });
});
