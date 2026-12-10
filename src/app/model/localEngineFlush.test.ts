// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalEngineUpdate } from "../../features/local-engine/model/localEngineTransport";
import type { Block } from "../../features/sessions/model/session";
import {
  ENGINE_BACKGROUND_FLUSH_MS,
  ENGINE_FOREGROUND_FLUSH_MS,
  LocalEngineUpdateQueue,
} from "./localEngineFlush";

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** One push of a turn: its whole reply so far, as the engine mirrors it. */
function push(
  shown: Set<string>,
  text: string,
  extra: Partial<Block> = {},
  pendingQuestion?: LocalEngineUpdate["session"]["pendingQuestion"],
): LocalEngineUpdate {
  const block = { id: "reply", role: "assistant", text, ...extra } as Block;
  shown.add(block.id);
  return { blocks: [block], shownIds: shown, session: { pendingQuestion } };
}

function controlledQueue(
  foreground: Set<string>,
  hold?: (sessionId: string) => boolean,
) {
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  const apply =
    vi.fn<(batches: ReadonlyMap<string, LocalEngineUpdate>) => void>();
  const queue = new LocalEngineUpdateQueue(
    (id) => foreground.has(id),
    apply,
    hold,
  );
  const paint = () => {
    const pending = [...frames.values()];
    frames.clear();
    for (const callback of pending) callback(performance.now());
  };
  return { queue, apply, paint };
}

describe("local engine update queue", () => {
  it("applies a visible chat at most once per 50ms, latest blocks winning", () => {
    const { queue, apply, paint } = controlledQueue(new Set(["front"]));
    const shown = new Set<string>();
    for (let i = 0; i < 60; i++) {
      queue.enqueue("front", push(shown, `a${i}`));
      paint();
      vi.advanceTimersByTime(10);
    }
    // 600ms of 100Hz pushes: ~12 applies, never two inside 50ms.
    expect(apply.mock.calls.length).toBeLessThanOrEqual(
      600 / ENGINE_FOREGROUND_FLUSH_MS + 1,
    );
    vi.advanceTimersByTime(ENGINE_FOREGROUND_FLUSH_MS);
    paint();
    const last = apply.mock.lastCall![0].get("front")!;
    // Folded flat: one copy of the block, holding the newest text.
    expect(last.blocks).toEqual([
      expect.objectContaining({ id: "reply", text: "a59" }),
    ]);
    expect(last.shownIds).toBe(shown);
  });

  it("batches four streaming background chats into one apply per second", () => {
    const { queue, apply } = controlledQueue(new Set());
    const chats = ["c1", "c2", "c3", "c4"];
    const shown = new Map(chats.map((id) => [id, new Set<string>()]));
    for (let i = 0; i < 100; i++) {
      for (const id of chats) queue.enqueue(id, push(shown.get(id)!, `${i}`));
      vi.advanceTimersByTime(ENGINE_BACKGROUND_FLUSH_MS / 100 - 1);
    }
    expect(apply).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(100);
    expect(apply).toHaveBeenCalledTimes(1);
    const batch = apply.mock.calls[0][0];
    expect([...batch.keys()]).toEqual(chats);
    for (const id of chats)
      expect(batch.get(id)!.blocks.map((block) => block.text)).toEqual(["99"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shows a question or a pending approval at once", () => {
    const { queue, apply } = controlledQueue(new Set());
    const shown = new Set<string>();
    queue.enqueue("back", push(shown, "working"));
    expect(apply).not.toHaveBeenCalled();
    queue.enqueue("back", push(shown, "asks", {}, { requestId: 1 } as never));
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0][0].get("back")!.session.pendingQuestion).toEqual(
      { requestId: 1 },
    );
    // Still waiting: no repeat flush on every push.
    queue.enqueue("back", push(shown, "asks", {}, { requestId: 1 } as never));
    expect(apply).toHaveBeenCalledTimes(1);

    const other = new Set<string>();
    queue.enqueue(
      "other",
      push(other, "may I?", { role: "approval", approval: { requestId: 2 } }),
    );
    expect(apply).toHaveBeenCalledTimes(2);
    expect([...apply.mock.calls[1][0].keys()]).toEqual(["other"]);
  });

  it("holds a silent off-screen chat until its turn ends or it comes on screen", () => {
    const foreground = new Set<string>();
    const { queue, apply, paint } = controlledQueue(
      foreground,
      (id) => id === "review",
    );
    const shown = new Set<string>();
    for (let i = 0; i < 50; i++) queue.enqueue("review", push(shown, `${i}`));
    vi.advanceTimersByTime(ENGINE_BACKGROUND_FLUSH_MS * 5);
    paint();
    expect(apply).not.toHaveBeenCalled();
    queue.flushSession("review");
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0][0].get("review")!.blocks[0].text).toBe("49");

    queue.enqueue("review", push(shown, "more"));
    foreground.add("review");
    queue.flushForeground();
    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply.mock.calls[1][0].get("review")!.blocks[0].text).toBe("more");
  });

  it("catches up a newly focused chat without flushing hidden ones", () => {
    const foreground = new Set<string>();
    const { queue, apply } = controlledQueue(foreground);
    queue.enqueue("a", push(new Set(), "a"));
    queue.enqueue("b", push(new Set(), "b"));
    foreground.add("a");
    queue.flushForeground();
    expect(apply).toHaveBeenCalledTimes(1);
    expect([...apply.mock.calls[0][0].keys()]).toEqual(["a"]);
    vi.advanceTimersByTime(ENGINE_BACKGROUND_FLUSH_MS);
    expect(apply).toHaveBeenCalledTimes(2);
    expect([...apply.mock.calls[1][0].keys()]).toEqual(["b"]);
  });
});
