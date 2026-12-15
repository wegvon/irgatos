import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TAB_BINDINGS_KEPT, tabBindings } from "./remoteTabBindings";

const quota = () => Object.assign(new Error("full"), { name: "QuotaExceededError" });

let storage: Map<string, string>;
/** Bytes left; a write that would go past it throws like WebKit does. */
let room: number;
const used = () => [...storage.values()].reduce((sum, value) => sum + value.length, 0);

beforeEach(() => {
  storage = new Map();
  room = Infinity;
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (used() - (storage.get(key)?.length ?? 0) + value.length > room) throw quota();
      storage.set(key, value);
    },
    removeItem: (key: string) => storage.delete(key),
    clear: () => storage.clear(),
    key: (index: number) => [...storage.keys()][index] ?? null,
    get length() {
      return storage.size;
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("remote tab bindings", () => {
  it("keeps a binding in memory when storage is full", () => {
    const tabs = tabBindings("tabs-full");
    room = 0;
    tabs.set("shell-1", "session-1");
    expect(storage.has("tabs-full")).toBe(false);
    expect(tabs.get("shell-1")).toBe("session-1");
    // Once there is room again the binding is saved with the next write.
    room = Infinity;
    tabs.set("shell-2", "session-2");
    expect(JSON.parse(storage.get("tabs-full")!)).toEqual({
      "shell-1": "session-1",
      "shell-2": "session-2",
    });
  });

  it("evicts cached remote history to make room, then saves", () => {
    storage.set("irgat.remote-history.v2:/p1", "x".repeat(500));
    storage.set("irgat.remote-history.v2:/p2", "x".repeat(500));
    storage.set("irgatos.settings", "keep");
    room = used();
    const tabs = tabBindings("tabs-evict");
    tabs.set("shell-1", "session-1");
    expect(JSON.parse(storage.get("tabs-evict")!)).toEqual({ "shell-1": "session-1" });
    expect([...storage.keys()].sort()).toEqual(["irgatos.settings", "tabs-evict"]);
  });

  it("starts clean when storage is cleared after good writes", () => {
    const tabs = tabBindings("tabs-clear");
    tabs.set("shell-1", "session-1");
    localStorage.clear();
    expect(tabs.get("shell-1")).toBeUndefined();
  });

  it("follows writes from another window, keeping unsaved local ones", () => {
    const tabs = tabBindings("tabs-other");
    room = 0;
    tabs.set("mine", "s-mine");
    room = Infinity;
    storage.set("tabs-other", JSON.stringify({ theirs: "s-theirs" }));
    expect(tabs.get("theirs")).toBe("s-theirs");
    expect(tabs.get("mine")).toBe("s-mine");
  });

  it("keeps only the newest tabs", () => {
    const tabs = tabBindings("tabs-cap");
    for (let index = 0; index < TAB_BINDINGS_KEPT + 5; index++)
      tabs.set(`shell-${index}`, `session-${index}`);
    const saved = JSON.parse(storage.get("tabs-cap")!) as Record<string, string>;
    expect(Object.keys(saved)).toHaveLength(TAB_BINDINGS_KEPT);
    expect(saved["shell-0"]).toBeUndefined();
    expect(saved[`shell-${TAB_BINDINGS_KEPT + 4}`]).toBe(`session-${TAB_BINDINGS_KEPT + 4}`);
    tabs.set("shell-3");
    expect(tabs.get("shell-3")).toBeUndefined();
  });
});
