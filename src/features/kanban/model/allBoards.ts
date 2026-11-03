import type { KanbanBoard, KanbanCard } from "./kanban";
import { doneColumn } from "./kanbanAgent";

/** One card on the all-projects board, with the board it lives on. */
export type BoardEntry = {
  card: KanbanCard;
  project: string;
  /** The card sits in its board's Done column. */
  done: boolean;
};

export type MergedColumn = {
  /** Lower-cased title: columns with the same name merge across projects. */
  key: string;
  title: string;
  entries: BoardEntry[];
};

/** The default columns keep their usual order; others follow as first seen. */
const ORDER = ["backlog", "waiting", "in progress", "review", "done"];

function columnKey(title: string): string {
  return title.trim().toLowerCase();
}

/**
 * Every project's board as one: columns with the same title merge, so the
 * user sees all work in one place. Cards waiting on the user come first in
 * each column, then the most recently changed.
 */
export function mergeBoards(
  boards: readonly KanbanBoard[],
  waitingOnUser: (card: KanbanCard) => boolean = () => false,
): MergedColumn[] {
  const columns = new Map<string, MergedColumn>();
  const seen: string[] = [];
  for (const board of boards) {
    const done = doneColumn(board);
    for (const column of board.columns) {
      const key = columnKey(column.title);
      let merged = columns.get(key);
      if (!merged) {
        merged = { key, title: column.title.trim(), entries: [] };
        columns.set(key, merged);
        seen.push(key);
      }
      for (const card of column.cards)
        merged.entries.push({ card, project: board.project, done: column.id === done?.id });
    }
  }
  const rank = (key: string) => {
    const known = ORDER.indexOf(key);
    // Unknown columns sit before Done, in the order they were first seen.
    if (known === -1) return ORDER.indexOf("done") - 0.5 + seen.indexOf(key) / 1000;
    return known;
  };
  const ordered = [...columns.values()].sort((a, b) => rank(a.key) - rank(b.key));
  for (const column of ordered) {
    column.entries.sort(
      (a, b) =>
        Number(waitingOnUser(b.card)) - Number(waitingOnUser(a.card)) ||
        b.card.updatedAt - a.card.updatedAt,
    );
  }
  return ordered;
}

/** How many cards wait on the user across the merged board. */
export function waitingCount(
  columns: readonly MergedColumn[],
  waitingOnUser: (card: KanbanCard) => boolean,
): number {
  return columns.reduce(
    (total, column) => total + column.entries.filter((entry) => waitingOnUser(entry.card)).length,
    0,
  );
}
