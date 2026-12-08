import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveEvents, PUSH_GAP_MS, pushedKey, type LiveSource } from "./client";

class FakeSource implements LiveSource {
  readyState = 0;
  onopen: LiveSource["onopen"] = null;
  onmessage: LiveSource["onmessage"] = null;
  onerror: LiveSource["onerror"] = null;
  closed = false;
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  opened() {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }
  send(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
  }
  fail(closed: boolean) {
    this.readyState = closed ? 2 : 0;
    this.onerror?.(new Event("error"));
  }
}

function setup() {
  const sources: FakeSource[] = [];
  const events = new LiveEvents(() => {
    const source = new FakeSource();
    sources.push(source);
    return source;
  });
  return { events, sources };
}

afterEach(() => void vi.useRealTimers());

describe("live events", () => {
  it("pushes the lists and open chats only", () => {
    expect(pushedKey("overview")).toBe(true);
    expect(pushedKey("session:s1")).toBe(true);
    expect(pushedKey("ideas")).toBe(false);
  });

  it("opens while watched, reloads the named view, and closes when unwatched", () => {
    vi.useFakeTimers();
    const { events, sources } = setup();
    const chat = vi.fn();
    const lists = vi.fn();
    const offChat = events.watch("session:s1", chat);
    const offLists = events.watch("overview", lists);
    expect(sources).toHaveLength(1);
    sources[0].opened();
    expect(events.live).toBe(true);
    // Going live catches every view up once.
    expect(chat).toHaveBeenCalledTimes(1);
    expect(lists).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(PUSH_GAP_MS.overview);
    sources[0].send({ type: "session", sessionId: "s1" });
    sources[0].send({ type: "session", sessionId: "other" });
    expect(chat).toHaveBeenCalledTimes(2);
    expect(lists).toHaveBeenCalledTimes(1);
    sources[0].send({ type: "overview" });
    expect(lists).toHaveBeenCalledTimes(2);
    offChat();
    offLists();
    expect(sources[0].closed).toBe(true);
    expect(events.live).toBe(false);
  });

  it("reloads a streaming chat at most every PUSH_GAP_MS, ending with the last note", () => {
    vi.useFakeTimers();
    const { events, sources } = setup();
    const chat = vi.fn();
    events.watch("session:s1", chat);
    sources[0].opened();
    chat.mockClear();
    vi.advanceTimersByTime(PUSH_GAP_MS.session);
    for (let i = 0; i < 10; i++) {
      sources[0].send({ type: "session", sessionId: "s1" });
      vi.advanceTimersByTime(20);
    }
    expect(chat).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(PUSH_GAP_MS.session);
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it("falls back to polling while down and reconnects after a refused stream", () => {
    vi.useFakeTimers();
    const { events, sources } = setup();
    const chat = vi.fn();
    events.watch("session:s1", chat);
    sources[0].opened();
    // A dropped connection the browser retries itself.
    sources[0].fail(false);
    expect(events.live).toBe(false);
    expect(chat).toHaveBeenCalledTimes(2);
    sources[0].opened();
    expect(events.live).toBe(true);
    // A refused one is closed; the page opens a new one after a pause.
    sources[0].fail(true);
    expect(sources).toHaveLength(1);
    vi.advanceTimersByTime(2_000);
    expect(sources).toHaveLength(2);
    sources[1].opened();
    expect(events.live).toBe(true);
  });

  it("lets go while the page is hidden", () => {
    const { events, sources } = setup();
    events.watch("overview", () => {});
    events.setPaused(true);
    expect(sources[0].closed).toBe(true);
    events.setPaused(false);
    expect(sources).toHaveLength(2);
  });
});
