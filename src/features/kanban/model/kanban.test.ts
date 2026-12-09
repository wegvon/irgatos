import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
const isTauri = vi.hoisted(() => vi.fn(() => true));
const listeners = vi.hoisted(() => ({
  current: new Map<string, (event: { payload: unknown }) => void>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke, isTauri }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, handler: (event: { payload: unknown }) => void) => {
    listeners.current.set(event, handler);
    return () => {
      listeners.current.delete(event);
    };
  },
}));

import {
  KANBAN_ANY_PROJECT,
  boardDisplayName,
  cardTitleFromText,
  createCustomKanbanBoard,
  enqueueKanbanWrite,
  forgetKanbanBoards,
  isCustomBoard,
  kanbanProject,
  kanbanWritesPending,
  listKanbanBoards,
  loadKanbanBoard,
  moveKanbanCard,
  normalizeCardLabels,
  parseQuickCard,
  peekKanbanBoard,
  renameKanbanProject,
  setKanbanCardMeta,
  subscribeKanban,
} from "./kanban";

beforeEach(() => {
  invoke.mockReset();
  listeners.current.clear();
  isTauri.mockReturnValue(true);
  forgetKanbanBoards();
});

afterEach(() => {
  listeners.current.clear();
});

describe("normalizeCardLabels", () => {
  it("matches the store's rules", () => {
    expect(normalizeCardLabels([" Bug ", "#bug", "needs review", "p1", "extra"])).toEqual([
      "bug",
      "needs-review",
      "p1",
    ]);
    expect(normalizeCardLabels(["###", "  "])).toEqual([]);
  });
});

describe("cardTitleFromText", () => {
  it("keeps titles on one line", () => {
    expect(cardTitleFromText("  Fix\n the  build ")).toBe("Fix the build");
  });
});

describe("parseQuickCard", () => {
  it("turns trailing tags into labels", () => {
    expect(parseQuickCard("Fix login redirect #bug #P1")).toEqual({
      title: "Fix login redirect",
      labels: ["bug", "p1"],
    });
  });

  it("keeps issue refs and inner tags in the title", () => {
    expect(parseQuickCard("Close #123")).toEqual({ title: "Close #123", labels: [] });
    expect(parseQuickCard("Ship #web build")).toEqual({
      title: "Ship #web build",
      labels: [],
    });
  });

  it("keeps a title made only of tags", () => {
    expect(parseQuickCard("#idea")).toEqual({ title: "#idea", labels: [] });
  });
});

describe("boards", () => {
  it("knows custom boards and names them readably", () => {
    expect(isCustomBoard("board:general")).toBe(true);
    expect(isCustomBoard("BOARD:-infra")).toBe(true);
    expect(isCustomBoard("/work/app")).toBe(false);
    expect(boardDisplayName("board:server-hop")).toBe("Server hop");
    expect(boardDisplayName("board:general", "Genel")).toBe("Genel");
    expect(boardDisplayName("/work/Edefyn")).toBe("Edefyn");
  });

  it("lists every board and creates one without a folder", async () => {
    invoke.mockResolvedValueOnce([
      { id: "b1", project: "board:general", title: "General", isCustom: true, cardCount: 2, openCount: 1, updatedAt: 5 },
    ]);
    await expect(listKanbanBoards()).resolves.toHaveLength(1);
    expect(invoke).toHaveBeenCalledWith("kanban_boards_list");

    isTauri.mockReturnValue(false);
    await expect(listKanbanBoards()).resolves.toEqual([]);

    isTauri.mockReturnValue(true);
    invoke.mockResolvedValueOnce({ id: "b2", project: "board:infra", columns: [], createdAt: 1 });
    await expect(createCustomKanbanBoard("Infra")).resolves.toMatchObject({ id: "b2" });
    expect(invoke).toHaveBeenCalledWith("kanban_board_create", { title: "Infra" });
  });
});

describe("board cache", () => {
  it("loads by project key and caches the result", async () => {
    invoke.mockResolvedValue({ id: "b", project: "/work/app", columns: [], createdAt: 1 });
    await loadKanbanBoard("/work/app/");
    expect(invoke).toHaveBeenCalledWith("kanban_board", { project: "/work/app" });
    expect(peekKanbanBoard("/work/app")?.id).toBe("b");
    expect(kanbanProject("/work/app/")).toBe("/work/app");
  });

  it("asks for archived cards when a view shows them", async () => {
    invoke.mockResolvedValue({ id: "b", project: "/work/app", columns: [], createdAt: 1 });
    await loadKanbanBoard("/work/app", { includeArchived: true });
    expect(invoke).toHaveBeenCalledWith("kanban_board", {
      project: "/work/app",
      includeArchived: true,
    });
  });

  it("moves a renamed project's board with it", async () => {
    invoke.mockResolvedValue(undefined);
    await renameKanbanProject("/work/app/", "/work/next");
    expect(invoke).toHaveBeenCalledWith("kanban_rename_project", {
      oldProject: "/work/app",
      newProject: "/work/next",
    });
  });
});

describe("card meta", () => {
  it("sends only what changes", async () => {
    invoke.mockResolvedValue({ id: "c1" });
    await setKanbanCardMeta("c1", { priority: "urgent", dueAt: 0 });
    expect(invoke).toHaveBeenCalledWith("kanban_card_set_meta", {
      id: "c1",
      priority: "urgent",
      dueAt: 0,
    });
  });
});

describe("write queue", () => {
  it("runs writes in order and keeps going after a failure", async () => {
    const order: string[] = [];
    let release: (() => void) | undefined;
    const first = enqueueKanbanWrite(
      () =>
        new Promise<void>((resolve) => {
          release = () => {
            order.push("first");
            resolve();
          };
        }),
    );
    const failing = enqueueKanbanWrite(async () => {
      order.push("second");
      throw new Error("nope");
    });
    const third = enqueueKanbanWrite(async () => {
      order.push("third");
    });
    expect(kanbanWritesPending()).toBe(true);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    release!();
    await first;
    await expect(failing).rejects.toThrow("nope");
    await third;
    expect(order).toEqual(["first", "second", "third"]);
    await vi.waitFor(() => expect(kanbanWritesPending()).toBe(false));
  });

  it("holds change notifications until local writes have landed", async () => {
    const changed = vi.fn();
    const stop = subscribeKanban(changed);
    await vi.waitFor(() => expect(listeners.current.size).toBe(2));
    let release: (() => void) | undefined;
    invoke.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const move = moveKanbanCard("card", "column", 0);
    listeners.current.get("irgat:kanban-changed")!({ payload: { project: "/work/app" } });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    expect(changed).not.toHaveBeenCalled();
    release!();
    await move;
    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith("/work/app"));
    stop();
  });

  it("refreshes every board on a change that names none", async () => {
    const changed = vi.fn();
    const stop = subscribeKanban(changed);
    await vi.waitFor(() => expect(listeners.current.size).toBe(2));
    listeners.current.get("kanban:changed")!({ payload: null });
    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(KANBAN_ANY_PROJECT));
    stop();
    expect(listeners.current.size).toBe(0);
  });
});
