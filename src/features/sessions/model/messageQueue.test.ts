import { describe, expect, it } from "vitest";
import { appendPreparingHandoff } from "./handoff";
import {
  canDispatchQueuedHead,
  canSteerQueuedHead,
  canSteerQueuedMessage,
  dequeueQueuedMessage,
  dispatchableQueuedMessage,
  isEditingQueuedHead,
  queuedHead,
  keepUnsentMessage,
  queuedMessageForSubmit,
  retryUnsentMessages,
} from "./messageQueue";
import { newSession, type QueuedMessage, type Session } from "./session";

function queued(id: string, text = id): QueuedMessage {
  return { id, text, attachments: [] };
}

function chat(patch: Partial<Session> = {}): Session {
  return {
    ...newSession("claude", "/tmp/project"),
    queuedMessages: [queued("a", "first"), queued("b", "second")],
    queueStatus: "active",
    ...patch,
  };
}

describe("queuedHead", () => {
  it("returns the first queued follow-up", () => {
    expect(queuedHead(chat())?.id).toBe("a");
    expect(queuedHead(chat({ queuedMessages: undefined }))).toBeUndefined();
  });
});

describe("isEditingQueuedHead", () => {
  it("is true only when the head row is the one being edited", () => {
    expect(isEditingQueuedHead(chat())).toBe(false);
    expect(isEditingQueuedHead(chat({ editingQueuedMessageId: "a" }))).toBe(
      true,
    );
    expect(isEditingQueuedHead(chat({ editingQueuedMessageId: "b" }))).toBe(
      false,
    );
  });
});

describe("canDispatchQueuedHead", () => {
  it("dispatches an idle session with a queued head", () => {
    expect(canDispatchQueuedHead(chat())).toBe(true);
  });

  it("holds while the session is busy, paused, or resuming", () => {
    expect(canDispatchQueuedHead(chat({ busy: true }))).toBe(false);
    expect(canDispatchQueuedHead(chat({ queueStatus: "paused" }))).toBe(false);
    expect(canDispatchQueuedHead(chat({ queueStatus: "resuming" }))).toBe(
      false,
    );
  });

  it("holds while the last turn is stopped at a usage limit", () => {
    expect(
      canDispatchQueuedHead(chat({ usageLimit: { resetsAt: 1_000 } })),
    ).toBe(false);
  });

  it("holds only when the head item is being edited", () => {
    expect(canDispatchQueuedHead(chat({ editingQueuedMessageId: "a" }))).toBe(
      false,
    );
    expect(canDispatchQueuedHead(chat({ editingQueuedMessageId: "b" }))).toBe(
      true,
    );
  });

  it("does not dispatch during a preparing handoff", () => {
    const preparing = appendPreparingHandoff(
      chat({ queuedMessages: [queued("a")] }),
      "claude",
      "cursor",
    );
    expect(canDispatchQueuedHead(preparing)).toBe(false);
  });

  it("does not dispatch an empty queue", () => {
    expect(canDispatchQueuedHead(chat({ queuedMessages: undefined }))).toBe(
      false,
    );
  });
});

describe("canSteerQueuedHead", () => {
  it("still takes follow-ups while an optional asynchronous question is open", () => {
    expect(
      canSteerQueuedHead(
        chat({
          busy: true,
          turnReady: true,
          pendingQuestion: { requestId: 1, questions: [], autoResolveAt: 1000 },
        }),
      ),
    ).toBe(true);
  });
  it("holds during startup and allows delivery once the busy turn is ready", () => {
    expect(canSteerQueuedHead(chat({ busy: true }))).toBe(false);
    expect(canSteerQueuedHead(chat({ busy: true, turnReady: true }))).toBe(
      true,
    );
    expect(canSteerQueuedHead(chat({ turnReady: true }))).toBe(false);
  });

  it.each([
    { queueStatus: "paused" as const },
    { queueStatus: "resuming" as const },
    { editingQueuedMessageId: "a" },
    { worktreePreparing: true },
    { worktreeRemoved: true },
    { usageLimit: { resetsAt: 1000 } },
    { pendingQuestion: { requestId: 1, questions: [] } },
  ])("holds an unavailable session: %j", (patch) => {
    expect(
      canSteerQueuedHead(chat({ busy: true, turnReady: true, ...patch })),
    ).toBe(false);
  });

  it.each(["plan", "orchestrate"] as const)(
    "waits for an idle turn for %s",
    (intent) => {
      expect(
        canSteerQueuedHead(
          chat({
            busy: true,
            turnReady: true,
            queuedMessages: [{ ...queued("a"), intent }],
          }),
        ),
      ).toBe(false);
    },
  );
});

describe("dequeueQueuedMessage", () => {
  it("drops the id and clears queue state when the last item goes", () => {
    const one = chat({ queuedMessages: [queued("a")], queueStatus: "active" });
    expect(dequeueQueuedMessage(one, "a")).toMatchObject({
      queuedMessages: undefined,
      queueStatus: undefined,
    });
  });

  it("keeps editing another row after the head is sent", () => {
    const next = dequeueQueuedMessage(
      chat({ editingQueuedMessageId: "b" }),
      "a",
    );
    expect(next.queuedMessages?.map((message) => message.id)).toEqual(["b"]);
    expect(next.editingQueuedMessageId).toBe("b");
    expect(next.queueStatus).toBe("active");
  });
});

describe("queuedMessageForSubmit", () => {
  it("only auto-dispatches the idle head", () => {
    expect(queuedMessageForSubmit(chat(), "a", "dispatch")?.id).toBe("a");
    expect(queuedMessageForSubmit(chat(), "b", "dispatch")).toBeUndefined();
    expect(
      queuedMessageForSubmit(chat({ busy: true }), "a", "dispatch"),
    ).toBeUndefined();
  });

  it("lets Steer target any remaining row, including while busy or paused", () => {
    expect(queuedMessageForSubmit(chat({ busy: true }), "b", "steer")?.id).toBe(
      "b",
    );
    expect(
      queuedMessageForSubmit(chat({ queueStatus: "paused" }), "a", "steer")?.id,
    ).toBe("a");
    expect(queuedMessageForSubmit(chat(), "missing", "steer")).toBeUndefined();
  });
});

describe("unsent follow-ups", () => {
  it("keeps a queued row in place with its identity and an error", () => {
    const session = chat({ busy: true, sendingQueuedMessageId: "a" });
    const kept = keepUnsentMessage(session, queued("a", "first"), "Rejected");
    expect(kept.queuedMessages?.map((m) => [m.id, m.text, m.error])).toEqual([
      ["a", "first", "Rejected"],
      ["b", "second", undefined],
    ]);
    expect(kept.queueStatus).toBe("paused");
    expect(kept.sendingQueuedMessageId).toBeUndefined();
  });

  it("adds a typed follow-up that never reached the provider", () => {
    const kept = keepUnsentMessage(chat(), queued("typed", "Also"), "Ended");
    expect(kept.queuedMessages?.map((m) => m.id)).toEqual(["a", "b", "typed"]);
    expect(kept.queuedMessages?.[2].error).toBe("Ended");
  });

  it("Retry clears errors and lets the queue send again", () => {
    const failed = keepUnsentMessage(chat(), queued("a", "first"), "Rejected");
    expect(canDispatchQueuedHead(failed)).toBe(false);
    const retried = retryUnsentMessages(failed);
    expect(retried.queueStatus).toBe("active");
    expect(retried.queuedMessages?.every((m) => !m.error)).toBe(true);
    expect(canDispatchQueuedHead(retried)).toBe(true);
  });

  it("does not start a new turn with a row that is still being steered", () => {
    expect(canDispatchQueuedHead(chat({ sendingQueuedMessageId: "a" }))).toBe(
      false,
    );
  });
});

describe("queued plans", () => {
  const plan: QueuedMessage = { ...queued("plan", "Plan it"), intent: "plan" };

  it("cannot steer a busy turn", () => {
    const session = chat({ busy: true, queuedMessages: [plan] });
    expect(canSteerQueuedMessage(plan)).toBe(false);
    expect(queuedMessageForSubmit(session, "plan", "steer")).toBeUndefined();
  });

  it("can still be sent explicitly once the agent is idle", () => {
    const session = chat({ queuedMessages: [plan] });
    expect(queuedMessageForSubmit(session, "plan", "steer")).toBe(plan);
  });
});

describe("dispatchableQueuedMessage", () => {
  const completion: QueuedMessage = {
    id: "comp-1",
    text: "Irgatos notification: Ripefy has answered.",
    attachments: [],
    irgatSessionCompletion: {
      sessionId: "ripefy-1",
      title: "Ripefy",
      status: "completed",
      agentReply: true,
    },
  };

  it("delivers an Irgat completion even when an earlier user message is paused", () => {
    const session = chat({
      queueStatus: "paused",
      queuedMessages: [queued("paused-user", "held"), completion],
    });
    expect(canDispatchQueuedHead(session)).toBe(false);
    expect(dispatchableQueuedMessage(session)).toEqual(completion);
  });

  it("still holds normal paused user messages and failed completions", () => {
    expect(
      dispatchableQueuedMessage(chat({ queueStatus: "paused" })),
    ).toBeUndefined();
    expect(
      dispatchableQueuedMessage(
        chat({
          queueStatus: "paused",
          queuedMessages: [
            queued("paused-user", "held"),
            { ...completion, error: "Delivery failed" },
          ],
        }),
      ),
    ).toBeUndefined();
    expect(
      dispatchableQueuedMessage(
        chat({
          busy: true,
          queueStatus: "paused",
          queuedMessages: [queued("paused-user", "held"), completion],
        }),
      ),
    ).toBeUndefined();
  });
});
