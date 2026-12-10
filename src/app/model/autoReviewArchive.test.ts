// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyHarnessEvents } from "../../integrations/harness";
import { newSession, type Session } from "../../features/sessions/model/session";
import { HarnessEventQueue } from "./harnessFlush";
import { archiveReviewerSession } from "./autoReviewArchive";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function setup(archiveOk = true) {
  const reviewer: Session = {
    ...newSession("vibe", "/work/app", "devstral", "full-access"),
    title: "Auto Review #1: Fix",
    blocks: [{ id: "u", role: "user", text: "Review this diff" }],
  };
  let sessions = [reviewer];
  const queue = new HarnessEventQueue(
    () => false,
    (batches) => {
      sessions = sessions.map((s) =>
        batches.has(s.id) ? applyHarnessEvents(s, batches.get(s.id)!) : s,
      );
    },
    () => true,
  );
  const calls: string[] = [];
  const saved: Session[] = [];
  const deps = {
    flush: queue.flush,
    find: (id: string) => sessions.find((s) => s.id === id),
    stop: vi.fn(async () => {
      calls.push("stop");
    }),
    forget: vi.fn(async () => {
      calls.push("forget");
    }),
    archive: vi.fn(async (id: string) => {
      calls.push("archive");
      const row = sessions.find((s) => s.id === id)!;
      saved.push({ ...row, archived: true } as Session);
      sessions = sessions.filter((s) => s.id !== id);
      return archiveOk;
    }),
  };
  return { reviewer, queue, deps, calls, saved, get: () => sessions };
}

it("saves the held transcript once, archived, after the agent is stopped", async () => {
  const { reviewer, queue, deps, calls, saved, get } = setup();
  queue.enqueue(reviewer.id, { type: "message.delta", text: "Verdict: " });
  queue.enqueue(reviewer.id, { type: "message.delta", text: "APPROVE" });
  queue.enqueue(reviewer.id, { type: "message.completed" });
  vi.advanceTimersByTime(5_000);
  // Held: nothing reached the live list while it streamed.
  expect(get()[0].blocks).toHaveLength(1);

  await archiveReviewerSession(reviewer.id, deps);

  expect(calls).toEqual(["stop", "forget", "archive"]);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ archived: true });
  const text = saved[0].blocks
    .filter((b) => b.role === "assistant")
    .map((b) => b.text)
    .join("");
  expect(text).toContain("Verdict: APPROVE");
  expect(get()).toEqual([]);
});

it("rejects when the archive is refused, so the caller keeps it hidden", async () => {
  const { reviewer, deps } = setup(false);
  await expect(archiveReviewerSession(reviewer.id, deps)).rejects.toThrow();
});
