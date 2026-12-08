import { afterEach, describe, expect, it, vi } from "vitest";
import { ChangeFeed, CHANGE_DEBOUNCE_MS, type WebChange } from "./changes";

afterEach(() => void vi.useRealTimers());

describe("change feed", () => {
  it("batches notes for CHANGE_DEBOUNCE_MS, once per chat", () => {
    vi.useFakeTimers();
    const feed = new ChangeFeed();
    const batches: WebChange[][] = [];
    feed.subscribe((changes) => void batches.push(changes));
    feed.note({ type: "session", sessionId: "a" });
    feed.note({ type: "session", sessionId: "a" });
    feed.note({ type: "overview" });
    feed.note({ type: "session" });
    vi.advanceTimersByTime(CHANGE_DEBOUNCE_MS - 1);
    expect(batches).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(batches).toEqual([[{ type: "session", sessionId: "a" }, { type: "overview" }]]);
  });

  it("notes chats whose state changed, appeared or went", () => {
    const feed = new ChangeFeed();
    const batches: WebChange[][] = [];
    feed.subscribe((changes) => void batches.push(changes));
    const a = { id: "a" };
    const b = { id: "b" };
    feed.watch([a, b]);
    feed.flush();
    expect(batches).toEqual([]);
    feed.watch([a, b]);
    feed.flush();
    expect(batches).toEqual([]);
    feed.watch([{ id: "a" }, { id: "c" }]);
    feed.flush();
    expect(batches).toEqual([
      [
        { type: "session", sessionId: "a" },
        { type: "session", sessionId: "c" },
        { type: "session", sessionId: "b" },
        { type: "overview" },
      ],
    ]);
  });
});
