// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const disk = new Map<string, unknown>();
let maxSaved = Infinity;
let failSave = "";
const calls: string[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (command: string, args: Record<string, unknown> = {}) => {
    calls.push(command);
    switch (command) {
      case "irgat_groups_load":
        return disk.has("groups") ? disk.get("groups") : null;
      case "irgat_groups_save":
        disk.set("groups", args.groups);
        return;
      case "irgat_group_transcript_load": {
        const key = `t:${args.groupId}`;
        return disk.has(key) ? disk.get(key) : null;
      }
      case "irgat_group_transcript_save":
        if (failSave) throw new Error(failSave);
        if ((args.messages as unknown[]).length > maxSaved)
          throw new Error("The transcript is too large to save.");
        disk.set(`t:${args.groupId}`, args.messages);
        return;
      case "irgat_group_delete":
        disk.delete(`t:${args.groupId}`);
        return;
    }
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

let stored: Map<string, string>;
beforeEach(() => {
  vi.resetModules();
  disk.clear();
  calls.length = 0;
  maxSaved = Infinity;
  failSave = "";
  stored = new Map([["irgat:irgat-roster", "[]"]]);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  });
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
});
afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.unstubAllGlobals();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

it("moves rooms from localStorage to disk once, then frees the browser copy", async () => {
  stored.set(
    "irgat:irgat-groups",
    JSON.stringify([{ id: "g1", memberIds: ["a", "b"], mode: "auto", autoHandoff: true, createdAt: 1 }]),
  );
  stored.set(
    "irgat:irgat-group-chat:g1",
    JSON.stringify([{ id: "m1", role: "user", text: "hello", at: 1 }]),
  );
  const groups = await import("./irgatGroups");
  await groups.ensureIrgatGroupsLoaded("g1");
  expect(groups.listIrgatGroups().map((group) => group.id)).toEqual(["g1"]);
  expect(groups.loadIrgatGroupMessages("g1").map((m) => m.text)).toEqual(["hello"]);
  expect(disk.get("groups")).toMatchObject([{ id: "g1" }]);
  expect(disk.get("t:g1")).toMatchObject([{ id: "m1", text: "hello" }]);
  expect(stored.has("irgat:irgat-groups")).toBe(false);
  expect(stored.has("irgat:irgat-group-chat:g1")).toBe(false);
  // The list is written after the transcripts, so a failed move is retried.
  expect(calls.indexOf("irgat_groups_save")).toBeGreaterThan(
    calls.indexOf("irgat_group_transcript_save"),
  );
});

it("writes new lines to disk, and a deleted room is not written again", async () => {
  disk.set("groups", [{ id: "g2", memberIds: ["a", "b"], mode: "round", autoHandoff: true, createdAt: 1 }]);
  disk.set("t:g2", [{ id: "old", role: "user", text: "earlier", at: 1 }]);
  const groups = await import("./irgatGroups");
  await groups.ensureIrgatGroupsLoaded("g2");
  groups.appendIrgatGroupMessage("g2", { role: "user", text: "now" });
  await settle();
  expect((disk.get("t:g2") as { text: string }[]).map((m) => m.text)).toEqual(["earlier", "now"]);

  groups.removeIrgatGroup("g2");
  groups.appendIrgatGroupMessage("g2", { role: "irgat", text: "too late" });
  await settle();
  expect(disk.has("t:g2")).toBe(false);
  expect(groups.listIrgatGroups()).toEqual([]);
});

it("keeps a line written before the saved transcript arrived", async () => {
  disk.set("groups", [{ id: "g3", memberIds: ["a", "b"], mode: "round", autoHandoff: true, createdAt: 1 }]);
  disk.set("t:g3", [{ id: "old", role: "user", text: "earlier", at: 1 }]);
  const groups = await import("./irgatGroups");
  await groups.ensureIrgatGroupsLoaded();
  groups.appendIrgatGroupMessage("g3", { role: "user", text: "fast" });
  await groups.ensureIrgatGroupsLoaded("g3");
  await settle();
  expect(groups.loadIrgatGroupMessages("g3").map((m) => m.text)).toEqual(["earlier", "fast"]);
});

it("drops deleted Irgats from every room's members", async () => {
  disk.set("groups", [
    { id: "g4", memberIds: ["a", "b", "gone"], mode: "auto", autoHandoff: true, createdAt: 1 },
  ]);
  const groups = await import("./irgatGroups");
  await groups.ensureIrgatGroupsLoaded();
  groups.pruneIrgatGroupMembers(["a", "b"]);
  expect(groups.findIrgatGroup("g4")?.memberIds).toEqual(["a", "b"]);
  await settle();
  expect(disk.get("groups")).toMatchObject([{ id: "g4", memberIds: ["a", "b"] }]);
});

it("lets the oldest half go when disk refuses a transcript, never the newest line", async () => {
  disk.set("groups", [{ id: "g5", memberIds: ["a", "b"], mode: "round", autoHandoff: true, createdAt: 1 }]);
  disk.set("t:g5", [1, 2, 3, 4, 5].map((n) => ({ id: `m${n}`, role: "user", text: `line ${n}`, at: n })));
  const groups = await import("./irgatGroups");
  await groups.ensureIrgatGroupsLoaded("g5");
  maxSaved = 4;
  groups.appendIrgatGroupMessage("g5", { role: "user", text: "newest" });
  await settle();
  await settle();
  const saved = (disk.get("t:g5") as { text: string }[]).map((m) => m.text);
  expect(saved).toEqual(["line 4", "line 5", "newest"]);
  expect(groups.loadIrgatGroupMessages("g5").map((m) => m.text)).toEqual(saved);
});

it("keeps the whole room when a save fails for any other reason", async () => {
  disk.set("groups", [{ id: "g6", memberIds: ["a", "b"], mode: "round", autoHandoff: true, createdAt: 1 }]);
  disk.set("t:g6", [1, 2, 3].map((n) => ({ id: `m${n}`, role: "user", text: `line ${n}`, at: n })));
  const groups = await import("./irgatGroups");
  await groups.ensureIrgatGroupsLoaded("g6");
  failSave = "No space left on device (os error 28)";
  groups.appendIrgatGroupMessage("g6", { role: "user", text: "newest" });
  await settle();
  await settle();
  expect(groups.loadIrgatGroupMessages("g6").map((m) => m.text)).toEqual([
    "line 1",
    "line 2",
    "line 3",
    "newest",
  ]);
  // The last good copy on disk is untouched.
  expect((disk.get("t:g6") as unknown[]).length).toBe(3);
});
