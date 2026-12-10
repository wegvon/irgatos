// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Dispatch, SetStateAction } from "react";
import { applyHarnessEvents } from "../../integrations/harness";
import { newSession, type Session } from "../../features/sessions/model/session";
import { HarnessEventQueue } from "./harnessFlush";
import { archiveReviewerSession } from "./autoReviewArchive";
import { updateSessionState } from "./sessionState";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const tick = () => new Promise<void>((resolve) => queueMicrotask(resolve));

/**
 * Mirrors App: the queue writes through `updateSessionState`, React commits
 * on a later tick, and every render resets the ref to the committed state.
 */
function setup(archiveResult: boolean | "throw" = true) {
  const reviewer: Session = {
    ...newSession("vibe", "/work/app", "devstral", "full-access"),
    title: "Auto Review #1: Fix",
    blocks: [{ id: "u", role: "user", text: "Review this diff" }],
  };
  let state: Session[] = [reviewer];
  const ref = { current: state };
  const setSessions: Dispatch<SetStateAction<Session[]>> = (action) => {
    queueMicrotask(() => {
      state = typeof action === "function" ? action(state) : action;
      ref.current = state; // `sessionsRef.current = sessions` on render
    });
  };
  const queue = new HarnessEventQueue(
    () => false,
    (batches) => {
      updateSessionState(ref, setSessions, (current) =>
        current.map((s) =>
          batches.has(s.id) ? applyHarnessEvents(s, batches.get(s.id)!) : s,
        ),
      );
    },
    () => true,
  );
  const calls: string[] = [];
  const saved: Session[] = [];
  const kept: Session[] = [];
  const deps = {
    flush: queue.flush,
    find: (id: string) => ref.current.find((s) => s.id === id),
    stop: vi.fn(async () => {
      await tick();
      calls.push("stop");
    }),
    forget: vi.fn(async () => {
      await tick();
      calls.push("forget");
    }),
    archive: vi.fn(async (id: string) => {
      await tick();
      calls.push("archive");
      if (archiveResult === "throw") throw new Error("disk full");
      if (!archiveResult) return false;
      saved.push({ ...ref.current.find((s) => s.id === id)!, archived: true } as Session);
      ref.current = ref.current.filter((s) => s.id !== id);
      setSessions(ref.current);
      return true;
    }),
    keep: vi.fn((id: string) => {
      kept.push(ref.current.find((s) => s.id === id)!);
    }),
  };
  const stream = () => {
    queue.enqueue(reviewer.id, { type: "message.delta", text: "Verdict: " });
    queue.enqueue(reviewer.id, { type: "message.delta", text: "APPROVE" });
    queue.enqueue(reviewer.id, { type: "message.completed" });
  };
  return { reviewer, deps, calls, saved, kept, stream, ref };
}

const assistantText = (session: Session) =>
  session.blocks
    .filter((b) => b.role === "assistant")
    .map((b) => b.text)
    .join("");

it("saves the held transcript once, archived, after the agent is stopped", async () => {
  const { reviewer, deps, calls, saved, stream, ref } = setup();
  stream();
  vi.advanceTimersByTime(5_000);
  // Held: nothing reached the live list while it streamed.
  expect(ref.current[0].blocks).toHaveLength(1);

  await archiveReviewerSession(reviewer.id, deps);

  expect(calls).toEqual(["stop", "forget", "archive"]);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ archived: true });
  expect(assistantText(saved[0])).toContain("Verdict: APPROVE");
  await tick();
  expect(ref.current).toEqual([]);
});

it.each([false, "throw"] as const)(
  "keeps the transcript as an ordinary chat when the archive fails (%s)",
  async (result) => {
    const { reviewer, deps, kept, stream } = setup(result);
    stream();
    await expect(archiveReviewerSession(reviewer.id, deps)).rejects.toThrow();
    expect(deps.keep).toHaveBeenCalledOnce();
    expect(assistantText(kept[0])).toContain("Verdict: APPROVE");
  },
);
