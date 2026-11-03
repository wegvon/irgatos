import { expect, it } from "vitest";
import type { KanbanBoard, KanbanCard } from "./kanban";
import { mergeBoards, waitingCount } from "./allBoards";

function card(id: string, updatedAt: number): KanbanCard {
  return { id, columnId: "", title: id, notes: "", labels: [], createdAt: 0, updatedAt };
}

function board(project: string, columns: [string, KanbanCard[]][]): KanbanBoard {
  return {
    id: project,
    project,
    createdAt: 0,
    columns: columns.map(([title, cards], index) => ({
      id: `${project}-${index}`,
      title,
      cards,
      createdAt: 0,
      updatedAt: 0,
    })),
  };
}

it("merges same-named columns across projects in the usual order", () => {
  const merged = mergeBoards([
    board("/p/shop", [
      ["Backlog", [card("a", 1)]],
      ["Done", [card("b", 2)]],
    ]),
    board("/p/blog", [
      ["Ideas", [card("c", 3)]],
      ["backlog", [card("d", 4)]],
      ["In progress", []],
      ["Done", []],
    ]),
  ]);
  expect(merged.map((column) => column.title)).toEqual([
    "Backlog",
    "In progress",
    "Ideas",
    "Done",
  ]);
  // Newest first, each with its project.
  expect(merged[0].entries.map((entry) => [entry.card.id, entry.project])).toEqual([
    ["d", "/p/blog"],
    ["a", "/p/shop"],
  ]);
  expect(merged[3].entries.map((entry) => entry.done)).toEqual([true]);
});

it("puts cards waiting on the user first and counts them", () => {
  const waiting = (entry: KanbanCard) => entry.id === "old";
  const merged = mergeBoards(
    [board("/p/shop", [["Review", [card("new", 9), card("old", 1)]]])],
    waiting,
  );
  expect(merged[0].entries.map((entry) => entry.card.id)).toEqual(["old", "new"]);
  expect(waitingCount(merged, waiting)).toBe(1);
});
