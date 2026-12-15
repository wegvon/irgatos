import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { goalStoreReady, loadGoals, resetGoalCache, saveGoals } from "./goalStore";
import type { Goal } from "./goals";

const tauri = vi.hoisted(() => ({
  disk: null as string | null,
  failSave: false,
  saves: [] as string[],
  isTauri: true,
}));

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => tauri.isTauri,
  invoke: vi.fn(async (command: string, args?: { json: string }) => {
    if (command === "goals_load") return tauri.disk;
    if (command === "goals_save") {
      await Promise.resolve();
      if (tauri.failSave) throw new Error("disk full");
      tauri.saves.push(args!.json);
      tauri.disk = args!.json;
      return null;
    }
    throw new Error(`unexpected ${command}`);
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

const KEY = "irgatos.goals.v1";
const goal = (id: string, title = id): Goal => ({
  id,
  title,
  request: "a long request prompt",
  cwd: "/work",
  createdAt: 1,
  updatedAt: 1,
  links: [],
});
const ids = (goals: readonly Goal[]) => goals.map((entry) => entry.id);

let storage: Map<string, string>;
beforeEach(() => {
  storage = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  Object.assign(tauri, { disk: null, failSave: false, saves: [], isTauri: true });
  resetGoalCache();
});
afterEach(() => vi.unstubAllGlobals());

describe("goal store on disk", () => {
  it("moves legacy localStorage goals to disk, then frees the key", async () => {
    storage.set(KEY, JSON.stringify([goal("a"), goal("b")]));
    // First paint already has the legacy list.
    expect(ids(loadGoals())).toEqual(["a", "b"]);
    await goalStoreReady();
    expect(ids(JSON.parse(tauri.disk!) as Goal[])).toEqual(["a", "b"]);
    expect(storage.has(KEY)).toBe(false);
  });

  it("keeps localStorage when the disk save fails", async () => {
    storage.set(KEY, JSON.stringify([goal("a")]));
    tauri.failSave = true;
    await goalStoreReady();
    expect(storage.get(KEY)).toBe(JSON.stringify([goal("a")]));
    expect(ids(loadGoals())).toEqual(["a"]);
    // A later successful save finishes the move.
    tauri.failSave = false;
    saveGoals([...loadGoals(), goal("b")]);
    await goalStoreReady();
    expect(ids(JSON.parse(tauri.disk!) as Goal[])).toEqual(["a", "b"]);
    expect(storage.has(KEY)).toBe(false);
  });

  it("prefers the disk list and removes the stale legacy key", async () => {
    tauri.disk = JSON.stringify([goal("disk")]);
    storage.set(KEY, JSON.stringify([goal("old")]));
    await goalStoreReady();
    expect(ids(loadGoals())).toEqual(["disk"]);
    expect(storage.has(KEY)).toBe(false);
    expect(tauri.saves).toEqual([]);
  });

  it("merges edits made before the disk copy arrived", async () => {
    tauri.disk = JSON.stringify([goal("old"), goal("disk-only")]);
    storage.set(KEY, JSON.stringify([goal("old"), goal("gone")]));
    loadGoals();
    saveGoals([goal("old", "renamed"), goal("new")]);
    await goalStoreReady();
    const merged = loadGoals();
    expect(ids(merged)).toEqual(["old", "new", "disk-only"]);
    expect(merged[0].title).toBe("renamed");
    expect(ids(JSON.parse(tauri.disk!) as Goal[])).toEqual(["old", "new", "disk-only"]);
  });

  it("writes the latest list when saves come quickly", async () => {
    tauri.disk = "[]";
    await goalStoreReady();
    saveGoals([goal("1")]);
    saveGoals([goal("1"), goal("2")]);
    saveGoals([goal("1"), goal("2"), goal("3")]);
    await goalStoreReady();
    expect(ids(JSON.parse(tauri.disk!) as Goal[])).toEqual(["1", "2", "3"]);
    expect(tauri.saves.length).toBeLessThanOrEqual(2);
    expect(storage.has(KEY)).toBe(false);
  });

  it("stays on localStorage outside the app", async () => {
    tauri.isTauri = false;
    saveGoals([goal("a")]);
    await goalStoreReady();
    expect(ids(JSON.parse(storage.get(KEY)!) as Goal[])).toEqual(["a"]);
    expect(tauri.saves).toEqual([]);
  });
});
