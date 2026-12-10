// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createIrgat, findIrgat, saveIrgatSessionId } from "./irgat";
import { irgatContextScope, insideProject } from "./irgatContextScope";
import { markHabitRun } from "./irgatHabits";

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
});
afterEach(() => vi.unstubAllGlobals());

it("tells a project folder from a sibling with the same prefix", () => {
  expect(insideProject("/r/app", "/r/app")).toBe(true);
  expect(insideProject("/r/app/src/", "/r/app")).toBe(true);
  expect(insideProject("/r/app-site", "/r/app")).toBe(false);
  expect(insideProject("/r", "/r/app")).toBe(false);
});

it("lets the main assistant see everything and a specialist only its own", () => {
  const penduses = createIrgat(["/r/penduses"]);
  saveIrgatSessionId(penduses.id, "p-main");
  const record = findIrgat(penduses.id)!;
  expect(irgatContextScope(record, penduses.id)).toBeUndefined();
  const scope = irgatContextScope(record, "someone-else")!;
  expect(scope({ sessionId: "p-main" })).toBe(true);
  expect(scope({ sessionId: "x", irgatId: penduses.id })).toBe(true);
  expect(scope({ sessionId: "x", cwd: "/r/penduses/web" })).toBe(true);
  expect(scope({ sessionId: "x", cwd: "/r/ripefy" })).toBe(false);
  expect(scope({ sessionId: "x", irgatId: "ripefy" })).toBe(false);
  expect(scope({ sessionId: "legacy" })).toBe(false);
  markHabitRun("p-run", penduses.id);
  expect(scope({ sessionId: "p-run", cwd: "/elsewhere" })).toBe(true);
});
