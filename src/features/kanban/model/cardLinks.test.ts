import { describe, expect, it } from "vitest";
import { boardLinks, briefFromInput, parseCardBrief } from "./cardLinks";
import type { KanbanBoard, KanbanCard } from "./kanban";

const card = (id: string, columnId: string, extra: Partial<KanbanCard> = {}): KanbanCard => ({
  id,
  columnId,
  title: id,
  notes: "",
  labels: [],
  createdAt: 0,
  updatedAt: 0,
  ...extra,
});

function board(cards: KanbanCard[]): KanbanBoard {
  return {
    id: "b",
    project: "/p",
    createdAt: 0,
    columns: ["todo", "doing", "done"].map((id) => ({
      id,
      title: id === "done" ? "Done" : id,
      createdAt: 0,
      updatedAt: 0,
      cards: cards.filter((entry) => entry.columnId === id),
    })),
  };
}

describe("boardLinks", () => {
  it("reads parents, progress and open blockers", () => {
    const cards = [
      card("main", "doing"),
      card("a", "done", { parentId: "main" }),
      card("b", "todo", { parentId: "main", blockedBy: ["a", "c", "gone", "b"] }),
      card("c", "doing"),
    ];
    const links = boardLinks(board(cards));
    const main = links(cards[0]!);
    expect(main.children.map((child) => child.id)).toEqual(["b", "a"]);
    expect(main.childrenDone).toBe(1);
    const b = links(cards[2]!);
    expect(b.parent?.id).toBe("main");
    expect(b.blockers.map((entry) => entry.id)).toEqual(["a", "c"]);
    expect(b.waitingOn.map((entry) => entry.id)).toEqual(["c"]);
    expect(links(cards[1]!).done).toBe(true);
  });

  it("ignores a missing parent and reads nothing without a board", () => {
    const orphan = card("x", "todo", { parentId: "deleted" });
    expect(boardLinks(board([orphan]))(orphan).parent).toBeUndefined();
    expect(boardLinks(null)(orphan).children).toEqual([]);
  });
});

describe("brief", () => {
  it("keeps the known fields, trimmed, and drops empty ones", () => {
    expect(
      briefFromInput({ goal: "  Ship  it ", now: "", questions: ["Q1", " "], assumptions: "One" }),
    ).toEqual({ goal: "Ship it", questions: ["Q1"], assumptions: ["One"] });
    expect(briefFromInput({})).toBeNull();
    expect(briefFromInput(null)).toBeNull();
    expect(() => briefFromInput({ goal: 3 })).toThrow(/brief.goal/);
    expect(() => briefFromInput({ questions: Array(9).fill("q") })).toThrow(/at most 8/);
  });

  it("reads a stored brief and ignores a broken one", () => {
    expect(parseCardBrief('{"now":"Testing"}')).toEqual({ now: "Testing" });
    expect(parseCardBrief("{oops")).toBeNull();
    expect(parseCardBrief(null)).toBeNull();
  });
});
