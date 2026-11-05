// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { findIrgat, listIrgats, removeIrgat } from "./irgat";
import type { Habit } from "./irgatHabits";
import {
  ensureWatchIrgat,
  WATCH_HABIT,
  WATCH_IRGAT_ABILITIES,
  WATCH_IRGAT_NAME,
  watchIrgatId,
} from "./watchIrgat";

let files: Map<string, Habit[]>;
const deps = {
  updateHabits: async <T,>(
    irgatId: string,
    change: (habits: Habit[]) => { habits: Habit[]; result: T },
  ): Promise<T> => {
    const { habits, result } = change(files.get(irgatId) ?? []);
    files.set(irgatId, habits);
    return result;
  },
  now: () => new Date(2026, 10, 5, 10, 20).getTime(),
};

beforeEach(() => {
  files = new Map();
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
});
afterEach(() => vi.unstubAllGlobals());

it("sets up the watch Irgat with its abilities and an hourly look-only check at half past", async () => {
  const id = await ensureWatchIrgat(deps);
  const irgat = findIrgat(id!)!;
  expect(irgat.name).toBe(WATCH_IRGAT_NAME);
  expect(irgat.instructions).toMatch(/tools\.run/);
  expect(irgat.instructions).toMatch(/servers\.check/);
  expect(irgat.abilities).toEqual(WATCH_IRGAT_ABILITIES);
  const habits = files.get(id!)!;
  expect(habits).toHaveLength(1);
  expect(habits[0]).toMatchObject({
    name: WATCH_HABIT.name,
    readOnly: true,
    enabled: true,
    schedule: { scheduleKind: "hourly", minute: 30 },
  });
  expect(habits[0].nextRunAt).toBe(new Date(2026, 10, 5, 10, 30).getTime());
  expect(watchIrgatId()).toBe(id);
});

it("is set up once and does not come back once deleted", async () => {
  const id = await ensureWatchIrgat(deps);
  expect(await ensureWatchIrgat(deps)).toBe(id);
  expect(listIrgats()).toHaveLength(1);
  expect(files.get(id!)).toHaveLength(1);
  removeIrgat(id!);
  expect(await ensureWatchIrgat(deps)).toBeUndefined();
  expect(listIrgats()).toEqual([]);
});

it("abilities fit the catalog's limits", () => {
  expect(WATCH_IRGAT_ABILITIES.length).toBeLessThanOrEqual(12);
  for (const ability of WATCH_IRGAT_ABILITIES) expect(ability.length).toBeLessThanOrEqual(80);
});
