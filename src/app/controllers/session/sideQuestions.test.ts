import { describe, expect, it, vi } from "vitest";
import {
  newSession,
  type Block,
  type BtwThread,
  type Session,
} from "../../../features/sessions/model/session";
import {
  changeSideQuestionModel,
  retrySideQuestion,
  stopSideQuestion,
  submitSideQuestion,
} from "./sideQuestions";

const turn: Block[] = [
  { id: "u1", role: "user", text: "hi" } as Block,
  { id: "a1", role: "assistant", text: "hello" } as Block,
];

function thread(patch: Partial<BtwThread> = {}): BtwThread {
  return {
    id: "t1",
    sourceEndBlockId: "a1",
    createdAt: 1,
    updatedAt: 1,
    status: "ready",
    harness: "claude",
    messages: [{ id: "m1", role: "user", text: "why?", createdAt: 1 }],
    ...patch,
  };
}

function chat(threads: BtwThread[] = []): Session {
  const blocks = [{ ...turn[0], btwThreads: threads }, turn[1]] as Block[];
  return { ...newSession("claude", "/repo"), id: "s", blocks };
}

/** Applies each update to a single stored thread, like the real updater. */
function harness(session: Session | undefined, start?: BtwThread) {
  let current = start;
  const updateBtwThread = vi.fn(
    (
      _sessionId: string,
      _userBlockId: string,
      _threadId: string,
      update: (thread: BtwThread | undefined) => BtwThread | undefined,
    ) => {
      current = update(current);
      return current ? session : undefined;
    },
  );
  return {
    ctx: {
      sessionsRef: { current: session ? [session] : [] },
      updateBtwThread,
      runBtwRequest: vi.fn(),
      btwRequestsRef: {
        current: new Map<
          string,
          { sessionId: string; controller: AbortController }
        >(),
      },
    },
    get thread() {
      return current;
    },
  };
}

describe("submitSideQuestion", () => {
  it("refuses a question for a session that is not open", () => {
    const h = harness(undefined);
    expect(submitSideQuestion(h.ctx, "s", turn, "t1", "m1", "why?")).toBe(
      false,
    );
    expect(h.ctx.runBtwRequest).not.toHaveBeenCalled();
  });

  it("starts a new running thread and hands it to the runner", () => {
    const session = chat();
    const h = harness(session);
    expect(
      submitSideQuestion(h.ctx, "s", turn, "t1", "m1", "why?", "opus"),
    ).toBe(true);
    expect(h.thread).toMatchObject({
      id: "t1",
      sourceEndBlockId: "a1",
      status: "running",
      harness: "claude",
      model: "opus",
      messages: [{ id: "m1", role: "user", text: "why?" }],
    });
    expect(h.ctx.runBtwRequest).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "s", userBlockId: "u1" }),
    );
  });

  it("refuses a follow-up while the thread is still answering", () => {
    const running = thread({ status: "running" });
    const h = harness(chat([running]), running);
    expect(submitSideQuestion(h.ctx, "s", turn, "t1", "m2", "and?")).toBe(
      false,
    );
  });
});

describe("retrySideQuestion", () => {
  it("reruns only a thread that failed", () => {
    const ready = thread();
    const h = harness(chat([ready]), ready);
    retrySideQuestion(h.ctx, "s", turn, "t1");
    expect(h.ctx.runBtwRequest).not.toHaveBeenCalled();

    const failed = thread({ status: "error", error: "boom" });
    const h2 = harness(chat([failed]), failed);
    retrySideQuestion(h2.ctx, "s", turn, "t1");
    expect(h2.thread).toMatchObject({ status: "running", error: undefined });
    expect(h2.ctx.runBtwRequest).toHaveBeenCalledOnce();
  });
});

describe("stopSideQuestion", () => {
  it("aborts the request and settles the running thread", () => {
    const running = thread({ status: "running", pendingBlocks: [] });
    const h = harness(chat([running]), running);
    const controller = new AbortController();
    h.ctx.btwRequestsRef.current.set("s:t1", { sessionId: "s", controller });
    stopSideQuestion(h.ctx, "s", turn, "t1");
    expect(controller.signal.aborted).toBe(true);
    expect(h.ctx.btwRequestsRef.current.has("s:t1")).toBe(false);
    expect(h.thread).toMatchObject({
      status: "ready",
      pendingBlocks: undefined,
    });
    expect(h.thread?.messages).toHaveLength(1);
  });
});

describe("changeSideQuestionModel", () => {
  it("stores the trimmed model and its settings", () => {
    const ready = thread();
    const h = harness(chat([ready]), ready);
    changeSideQuestionModel(h.ctx, "s", turn, "t1", " sonnet ", { e: "1" });
    expect(h.thread).toMatchObject({
      model: "sonnet",
      modelSettings: { e: "1" },
    });
  });

  it("ignores an empty model", () => {
    const ready = thread();
    const h = harness(chat([ready]), ready);
    changeSideQuestionModel(h.ctx, "s", turn, "t1", "  ", {});
    expect(h.ctx.updateBtwThread).not.toHaveBeenCalled();
  });
});
