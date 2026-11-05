import { describe, expect, it } from "vitest";
import {
  DEFAULT_DOCK_WIDTH,
  EMPTY_DOCK_LAYOUT,
  MIN_DOCK_WIDTH,
  dockSurface,
  dockedKinds,
  normalizeDockLayout,
  resizeDockColumn,
  shiftDockBoundary,
  undockSurface,
  chatDockItem,
  dockKindsFromKey,
  dockedChatId,
  dockedIrgatId,
  dockedProjectPath,
  irgatDockItem,
  projectDockItem,
  type DockLayout,
} from "./surfaceDock";

function shape(layout: DockLayout) {
  return {
    left: layout.left.map((c) => c.items),
    right: layout.right.map((c) => c.items),
  };
}

describe("dockSurface", () => {
  it("adds a column next to the workspace on either side", () => {
    let layout = dockSurface(EMPTY_DOCK_LAYOUT, "notes", {
      type: "side",
      side: "right",
    });
    layout = dockSurface(layout, "kanban", { type: "side", side: "right" });
    layout = dockSurface(layout, "mail", { type: "side", side: "left" });
    layout = dockSurface(layout, "feed", { type: "side", side: "left" });
    // The newest column sits closest to the workspace.
    expect(shape(layout)).toEqual({
      left: [["mail"], ["feed"]],
      right: [["kanban"], ["notes"]],
    });
    expect(layout.right[0].width).toBe(DEFAULT_DOCK_WIDTH);
  });

  it("stacks into a column and splits its height evenly", () => {
    let layout = dockSurface(EMPTY_DOCK_LAYOUT, "notes", {
      type: "side",
      side: "right",
    });
    const id = layout.right[0].id;
    layout = dockSurface(layout, "kanban", {
      type: "stack",
      columnId: id,
      position: 0,
    });
    expect(shape(layout).right).toEqual([["kanban", "notes"]]);
    expect(layout.right[0].sizes).toEqual([0.5, 0.5]);
  });

  it("adds a column beside an existing one", () => {
    let layout = dockSurface(EMPTY_DOCK_LAYOUT, "notes", {
      type: "side",
      side: "right",
    });
    const id = layout.right[0].id;
    layout = dockSurface(layout, "kanban", {
      type: "column",
      columnId: id,
      edge: "right",
    });
    expect(shape(layout).right).toEqual([["notes"], ["kanban"]]);
  });

  it("moves an already docked view instead of docking it twice", () => {
    let layout = dockSurface(EMPTY_DOCK_LAYOUT, "notes", {
      type: "side",
      side: "right",
    });
    layout = dockSurface(layout, "kanban", { type: "side", side: "left" });
    layout = dockSurface(layout, "notes", {
      type: "stack",
      columnId: layout.left[0].id,
      position: 1,
    });
    expect(shape(layout)).toEqual({ left: [["kanban", "notes"]], right: [] });
    expect(dockedKinds(layout)).toEqual(["kanban", "notes"]);
  });

  it("reorders within a column", () => {
    let layout = dockSurface(EMPTY_DOCK_LAYOUT, "notes", {
      type: "side",
      side: "right",
    });
    const id = layout.right[0].id;
    layout = dockSurface(layout, "kanban", {
      type: "stack",
      columnId: id,
      position: 1,
    });
    layout = dockSurface(layout, "mail", {
      type: "stack",
      columnId: id,
      position: 2,
    });
    // Drag "notes" (index 0) to below "kanban" (between kanban and mail).
    layout = dockSurface(layout, "notes", {
      type: "stack",
      columnId: id,
      position: 2,
    });
    expect(shape(layout).right).toEqual([["kanban", "notes", "mail"]]);
  });

  it("lets a view leave its own column for a new one beside it", () => {
    let layout = dockSurface(EMPTY_DOCK_LAYOUT, "notes", {
      type: "side",
      side: "right",
    });
    const id = layout.right[0].id;
    layout = resizeDockColumn(layout, id, 700);
    layout = dockSurface(layout, "notes", {
      type: "column",
      columnId: id,
      edge: "left",
    });
    expect(shape(layout).right).toEqual([["notes"]]);
    expect(layout.right[0].width).toBe(700);
  });

  it("undocks and removes empty columns", () => {
    let layout = dockSurface(EMPTY_DOCK_LAYOUT, "notes", {
      type: "side",
      side: "right",
    });
    layout = undockSurface(layout, "notes");
    expect(layout).toEqual({ left: [], right: [] });
  });
});

describe("normalizeDockLayout", () => {
  it("drops unknown views, duplicates and bad sizes", () => {
    const layout = normalizeDockLayout({
      left: [
        { id: "a", width: 10, items: ["notes", "bogus", "notes"], sizes: [1] },
        { id: "b", width: 500, items: [] },
      ],
      right: [{ items: ["kanban", "mail"], sizes: [3, 1] }],
    });
    expect(shape(layout)).toEqual({ left: [["notes"]], right: [["kanban", "mail"]] });
    expect(layout.left[0].width).toBe(MIN_DOCK_WIDTH);
    expect(layout.right[0].sizes).toEqual([0.75, 0.25]);
    expect(layout.right[0].id).toBeTruthy();
  });

  it("returns an empty layout for garbage", () => {
    expect(normalizeDockLayout("nope")).toEqual(EMPTY_DOCK_LAYOUT);
    expect(normalizeDockLayout(null)).toEqual(EMPTY_DOCK_LAYOUT);
  });
});

describe("shiftDockBoundary", () => {
  it("keeps both neighbours above the minimum", () => {
    const next = shiftDockBoundary([0.5, 0.5], 0, 0.9);
    expect(next[0]).toBeCloseTo(0.88);
    expect(next[1]).toBeCloseTo(0.12);
    expect(shiftDockBoundary([0.5, 0.5], 1, 0.1)).toEqual([0.5, 0.5]);
  });
});

describe("chat panels", () => {
  it("docks several chats side by side, each once", () => {
    let layout = dockSurface(EMPTY_DOCK_LAYOUT, chatDockItem("a"), {
      type: "side",
      side: "right",
    });
    layout = dockSurface(layout, chatDockItem("b"), {
      type: "side",
      side: "right",
    });
    layout = dockSurface(layout, chatDockItem("a"), {
      type: "stack",
      columnId: layout.right[0].id,
      position: 1,
    });
    expect(shape(layout).right).toEqual([["chat:b", "chat:a"]]);
  });

  it("keeps chat panels across a reload and reads their chat id", () => {
    const layout = normalizeDockLayout({
      right: [{ items: ["chat:abc-1", "chat:", "notes"], width: 500 }],
    });
    expect(shape(layout).right).toEqual([["chat:abc-1", "notes"]]);
    expect(dockedChatId("chat:abc-1")).toBe("abc-1");
    expect(dockedChatId("notes")).toBeUndefined();
    expect([...dockKindsFromKey("chat:x\nnotes\nbogus")]).toEqual([
      "chat:x",
      "notes",
    ]);
  });
});

describe("Irgat and project panels", () => {
  it("keeps Irgats and projects, paths with spaces included", () => {
    const project = projectDockItem("/Users/t/My Projects/site");
    const layout = normalizeDockLayout({
      left: [{ items: [irgatDockItem("i1"), project, "irgat:", "project:"] }],
    });
    expect(shape(layout).left).toEqual([["irgat:i1", project]]);
    expect(dockedIrgatId("irgat:i1")).toBe("i1");
    expect(dockedProjectPath(project)).toBe("/Users/t/My Projects/site");
    expect(dockedProjectPath("irgat:i1")).toBeUndefined();
  });
});
