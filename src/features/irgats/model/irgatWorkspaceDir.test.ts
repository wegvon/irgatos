// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const { newSession } = await import("../../sessions/model/session");
const { createIrgat, findIrgat, saveIrgatSessionId } = await import("./irgat");
const {
  ensureIrgatSession,
  migratedIrgatCwd,
  movedIrgatSession,
  resetIrgatSession,
} = await import("./irgatWorkspace");

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
  invoke.mockReset();
  invoke.mockImplementation(async (command: string, args: { irgatId: string }) => {
    if (command !== "irgat_workspace_dir") throw new Error(command);
    return `/data/irgats/${args.irgatId}/workspace`;
  });
});
afterEach(() => vi.unstubAllGlobals());

it("starts a new Irgat's chat in its own workspace, not the home folder", async () => {
  const irgatId = createIrgat(["/p"]).id;
  const session = await ensureIrgatSession(irgatId, {
    home: async () => "/Users/me",
    load: vi.fn(),
    create: (cwd) => newSession("claude", cwd),
    add: vi.fn(),
  });
  expect(session!.cwd).toBe(`/data/irgats/${irgatId}/workspace`);
  expect(invoke).toHaveBeenCalledWith("irgat_workspace_dir", { irgatId });
});

it("falls back to the home folder when the app cannot make the folder", async () => {
  invoke.mockRejectedValue(new Error("no tauri"));
  const irgatId = createIrgat().id;
  const session = await ensureIrgatSession(irgatId, {
    home: async () => "/Users/me",
    load: vi.fn(),
    create: (cwd) => newSession("claude", cwd),
    add: vi.fn(),
  });
  expect(session!.cwd).toBe("/Users/me");
});

it("warns once per Irgat when it has to run in the fallback folder", async () => {
  const { irgatWorkspaceCwd } = await import("./irgatWorkspace");
  invoke.mockRejectedValue(new Error("no tauri"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  expect(await irgatWorkspaceCwd("warn-me", "/Users/me")).toBe("/Users/me");
  expect(await irgatWorkspaceCwd("warn-me", "/Users/me")).toBe("/Users/me");
  expect(warn).toHaveBeenCalledOnce();
  warn.mockRestore();
});

it("moves only a chat still in the home folder", async () => {
  expect(await migratedIrgatCwd("a", "/Users/me/", "/Users/me")).toBe(
    "/data/irgats/a/workspace",
  );
  expect(await migratedIrgatCwd("a", "/Users/me/proj", "/Users/me")).toBeUndefined();
  expect(await migratedIrgatCwd("a", "/Users/me", "")).toBeUndefined();
  invoke.mockRejectedValue(new Error("no tauri"));
  expect(await migratedIrgatCwd("a", "/Users/me", "/Users/me")).toBeUndefined();
});

it("resets a legacy home-folder chat into the Irgat's workspace", async () => {
  const current = { ...newSession("claude", "/Users/me"), id: "legacy" };
  const irgatId = createIrgat().id;
  saveIrgatSessionId(irgatId, current.id);
  const fresh = await resetIrgatSession(current, {
    stop: async () => current,
    remove: async () => undefined,
    replace: vi.fn(),
  });
  expect(fresh.cwd).toBe(`/data/irgats/${irgatId}/workspace`);
  expect(findIrgat(irgatId)!.sessionId).toBe(fresh.id);
});

it("drops the home-folder Claude conversation when a chat moves to its workspace", () => {
  const legacy = {
    ...newSession("claude", "/Users/me"),
    providerSessionId: "old-home-session",
  };
  const note = { id: "n", role: "system" as const, text: "moved" };
  const moved = movedIrgatSession(legacy, "/data/irgats/a/workspace", note);
  expect(moved.cwd).toBe("/data/irgats/a/workspace");
  expect(moved.providerSessionId).toBeUndefined();
  expect(moved.blocks.at(-1)).toBe(note);
  expect(legacy.providerSessionId).toBe("old-home-session");
});
