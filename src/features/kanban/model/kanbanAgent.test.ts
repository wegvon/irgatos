import { describe, expect, it } from "vitest";
import type { KanbanBoard, KanbanCard } from "./kanban";
import { handleKanbanAgent, type KanbanAgentStore } from "./kanbanAgent";

function board(project: string, prefix: string): KanbanBoard {
  const column = (title: string, index: number) => ({
    id: `${prefix}-c${index}`,
    title,
    cards: [] as KanbanCard[],
    createdAt: 0,
    updatedAt: 0,
  });
  return {
    id: `${prefix}-board`,
    project,
    columns: ["Backlog", "In progress", "Review", "Done"].map(column),
    createdAt: 0,
  };
}

/** An in-memory board store that behaves like the app's for these calls. */
function memoryStore(...boards: KanbanBoard[]) {
  const byProject = new Map(boards.map((entry) => [entry.project, entry]));
  const all = () => [...byProject.values()].flatMap((entry) => entry.columns);
  const store: KanbanAgentStore = {
    load: async (project) => {
      const found = byProject.get(project);
      if (!found) throw new Error(`no board for ${project}`);
      return structuredClone(found);
    },
    create: async (columnId, input, index = 0) => {
      const column = all().find((entry) => entry.id === columnId)!;
      const card: KanbanCard = { ...input, columnId, createdAt: 1, updatedAt: 1 };
      column.cards.splice(index, 0, card);
      return card;
    },
    update: async (input) => {
      const card = all().flatMap((column) => column.cards).find((entry) => entry.id === input.id)!;
      Object.assign(card, input);
      return card;
    },
    move: async (id, columnId, index) => {
      const from = all().find((column) => column.cards.some((card) => card.id === id))!;
      const card = from.cards.find((entry) => entry.id === id)!;
      from.cards = from.cards.filter((entry) => entry.id !== id);
      const to = all().find((column) => column.id === columnId)!;
      card.columnId = columnId;
      to.cards.splice(index, 0, card);
    },
    link: async (id, sessionId) => {
      const card = all().flatMap((column) => column.cards).find((entry) => entry.id === id)!;
      card.session = { id: sessionId, saved: true };
      return card;
    },
  };
  return store;
}

const ids = { sourceId: "irgat-main", requestId: "r1" };

describe("kanban.* for Irgats", () => {
  it("lists every board an Irgat works on when it names none", async () => {
    const store = memoryStore(board("/p/shop", "a"), board("/p/blog", "b"));
    const result = (await handleKanbanAgent(
      "kanban.list",
      {},
      { projects: ["/p/shop", "/p/blog"] },
      ids,
      store,
    )) as { boards: { name: string; columns: { title: string }[] }[] };
    expect(result.boards.map((entry) => entry.name)).toEqual(["shop", "blog"]);
    expect(result.boards[0].columns.map((column) => column.title)).toEqual([
      "Backlog",
      "In progress",
      "Review",
      "Done",
    ]);
  });

  it("files a card once per request, linked to its session, then moves and completes it", async () => {
    const store = memoryStore(board("/p/shop", "a"), board("/p/blog", "b"));
    const scope = { projects: ["/p/shop", "/p/blog"], project: "/p/shop" };
    const added = (await handleKanbanAgent(
      "kanban.add",
      { title: "Fix checkout", column: "in progress", sessionId: "s1" },
      scope,
      ids,
      store,
    )) as { column: string; card: { id: string; session: { id: string } } };
    expect(added.column).toBe("In progress");
    expect(added.card.session.id).toBe("s1");
    const again = (await handleKanbanAgent(
      "kanban.add",
      { title: "Fix checkout" },
      scope,
      ids,
      store,
    )) as { alreadyAdded?: boolean };
    expect(again.alreadyAdded).toBe(true);

    // Found by id across the Irgat's boards, without naming the project.
    const all = { projects: ["/p/shop", "/p/blog"] };
    const done = (await handleKanbanAgent(
      "kanban.done",
      { cardId: added.card.id },
      all,
      { ...ids, requestId: "r2" },
      store,
    )) as { column: string; moved: boolean };
    expect(done).toMatchObject({ column: "Done", moved: true });
    const moved = (await handleKanbanAgent(
      "kanban.move",
      { cardId: added.card.id, column: "Review" },
      all,
      { ...ids, requestId: "r3" },
      store,
    )) as { column: string };
    expect(moved.column).toBe("Review");
  });

  it("asks which board to add to when an Irgat has several", async () => {
    const store = memoryStore(board("/p/shop", "a"), board("/p/blog", "b"));
    await expect(
      handleKanbanAgent(
        "kanban.add",
        { title: "Write post" },
        { projects: ["/p/shop", "/p/blog"] },
        ids,
        store,
      ),
    ).rejects.toThrow(/Pass "project"/);
  });

  it("names the columns when one is missing, and refuses unknown cards", async () => {
    const store = memoryStore(board("/p/shop", "a"));
    const scope = { projects: ["/p/shop"], project: "/p/shop" };
    await expect(
      handleKanbanAgent("kanban.add", { title: "X", column: "Later" }, scope, ids, store),
    ).rejects.toThrow(/Columns: Backlog, In progress, Review, Done/);
    await expect(
      handleKanbanAgent("kanban.done", { cardId: "nope" }, scope, ids, store),
    ).rejects.toThrow(/not found/);
  });
});
