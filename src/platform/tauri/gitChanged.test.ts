// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => null),
  convertFileSrc: (path: string) => path,
}));

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-03T10:00:00Z"));
});
afterEach(() => vi.useRealTimers());

async function listen() {
  const fs = await import("./fs");
  const seen: (string | undefined)[] = [];
  fs.subscribeGitChanged((cwd) => seen.push(cwd));
  return { fs, seen };
}

it("sends the first change at once and the ones that follow together", async () => {
  const { fs, seen } = await listen();
  fs.notifyGitChanged("/work/a");
  expect(seen).toEqual(["/work/a"]);
  // A turn reports a change per command: these must not each reload git.
  for (let i = 0; i < 50; i++) fs.notifyGitChanged("/work/a");
  fs.notifyGitChanged("/work/b");
  expect(seen).toEqual(["/work/a"]);
  vi.advanceTimersByTime(fs.GIT_CHANGED_GAP_MS);
  expect(seen).toEqual(["/work/a", "/work/a", "/work/b"]);
  vi.advanceTimersByTime(fs.GIT_CHANGED_GAP_MS * 3);
  expect(seen).toHaveLength(3);
});

it("reloads everything when any waiting change was not tied to a folder", async () => {
  const { fs, seen } = await listen();
  fs.notifyGitChanged();
  expect(seen).toEqual([undefined]);
  fs.notifyGitChanged("/work/a");
  fs.notifyGitChanged();
  vi.advanceTimersByTime(fs.GIT_CHANGED_GAP_MS);
  expect(seen).toEqual([undefined, undefined]);
});

it("knows which views a change in a folder can show in", async () => {
  const { fs } = await listen();
  expect(fs.gitChangeTouches(undefined, "/work/a")).toBe(true);
  expect(fs.gitChangeTouches("/work/a", "/work/a/")).toBe(true);
  expect(fs.gitChangeTouches("/work/a/packages/x", "/work/a")).toBe(true);
  expect(fs.gitChangeTouches("/work/a", "/work/a/packages/x")).toBe(true);
  expect(fs.gitChangeTouches("/work/ab", "/work/a")).toBe(false);
  expect(fs.gitChangeTouches("/work/b", "/work/a")).toBe(false);
});
