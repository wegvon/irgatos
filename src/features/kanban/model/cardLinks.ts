import type { KanbanBoard, KanbanCard, KanbanColumn } from "./kanban";

/**
 * What an agent keeps written on a card: the goal, where the work stands,
 * what is still open, and what it assumed. Shown on the card and read back
 * by agents, so anyone can tell how a piece of work is going at a glance.
 */
export type CardBrief = {
  goal?: string;
  now?: string;
  questions?: string[];
  assumptions?: string[];
};

const BRIEF_TEXT_MAX = 600;
const BRIEF_ITEMS_MAX = 8;
const BRIEF_ITEM_MAX = 300;
const BRIEF_KEYS = ["goal", "now", "questions", "assumptions"] as const;

function briefText(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`brief.${field} must be a string`);
  const text = value.replace(/\s+/g, " ").trim();
  if (text.length > max) throw new Error(`brief.${field} is longer than ${max} characters`);
  return text || undefined;
}

function briefList(value: unknown, field: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  const items = typeof value === "string" ? [value] : value;
  if (!Array.isArray(items)) throw new Error(`brief.${field} must be a list of strings`);
  if (items.length > BRIEF_ITEMS_MAX)
    throw new Error(`brief.${field} holds at most ${BRIEF_ITEMS_MAX} items`);
  const list = items.flatMap((item, index) => {
    const text = briefText(item, `${field}[${index}]`, BRIEF_ITEM_MAX);
    return text ? [text] : [];
  });
  return list.length ? list : undefined;
}

/** An agent's brief, checked; null clears it. Throws on anything malformed. */
export function briefFromInput(value: unknown): CardBrief | null {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error('brief must be an object like {"goal":"…","now":"…","questions":[],"assumptions":[]}');
  const record = value as Record<string, unknown>;
  const unknown = Object.keys(record).filter(
    (key) => !(BRIEF_KEYS as readonly string[]).includes(key),
  );
  if (unknown.length)
    throw new Error(`Unknown brief fields: ${unknown.join(", ")}. Use goal, now, questions, assumptions.`);
  const goal = briefText(record.goal, "goal", BRIEF_TEXT_MAX);
  const now = briefText(record.now, "now", BRIEF_TEXT_MAX);
  const questions = briefList(record.questions, "questions");
  const assumptions = briefList(record.assumptions, "assumptions");
  const brief: CardBrief = {
    ...(goal ? { goal } : {}),
    ...(now ? { now } : {}),
    ...(questions ? { questions } : {}),
    ...(assumptions ? { assumptions } : {}),
  };
  return Object.keys(brief).length ? brief : null;
}

/** The stored brief, or null when there is none or it does not read. */
export function parseCardBrief(raw: string | null | undefined): CardBrief | null {
  if (!raw) return null;
  try {
    return briefFromInput(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function briefIsEmpty(brief: CardBrief | null): boolean {
  return !brief || Object.keys(brief).length === 0;
}

/** Where finished work goes: a column titled Done, else the last column. */
export function doneColumn(board: KanbanBoard): KanbanColumn | undefined {
  return (
    board.columns.find((column) => column.title.trim().toLowerCase() === "done") ??
    board.columns[board.columns.length - 1]
  );
}

/** A card's place among the others: its parent, sub-tasks, and what it waits on. */
export type CardLinks = {
  parent?: KanbanCard;
  children: KanbanCard[];
  childrenDone: number;
  /** Cards it waits on that are not done yet. */
  waitingOn: KanbanCard[];
  /** Every card it names as a blocker that still exists. */
  blockers: KanbanCard[];
  done: boolean;
};

const NO_LINKS: CardLinks = {
  children: [],
  childrenDone: 0,
  waitingOn: [],
  blockers: [],
  done: false,
};

/**
 * Reads the links on one board. Links to cards that were deleted are left
 * out, so a deleted blocker never holds a card up.
 */
export function boardLinks(board: KanbanBoard | null | undefined): (card: KanbanCard) => CardLinks {
  if (!board) return () => NO_LINKS;
  const doneId = doneColumn(board)?.id;
  const byId = new Map<string, KanbanCard>();
  const children = new Map<string, KanbanCard[]>();
  for (const column of board.columns)
    for (const card of column.cards) byId.set(card.id, card);
  for (const card of byId.values()) {
    const parent = card.parentId;
    if (!parent || parent === card.id || !byId.has(parent)) continue;
    const list = children.get(parent);
    if (list) list.push(card);
    else children.set(parent, [card]);
  }
  const isDone = (card: KanbanCard) => card.columnId === doneId;
  const cache = new Map<string, CardLinks>();
  return (card) => {
    const cached = cache.get(card.id);
    if (cached) return cached;
    const kids = children.get(card.id) ?? [];
    const blockers = (card.blockedBy ?? []).flatMap((id) => {
      const found = id !== card.id ? byId.get(id) : undefined;
      return found ? [found] : [];
    });
    const parent = card.parentId ? byId.get(card.parentId) : undefined;
    const links: CardLinks = {
      ...(parent && parent.id !== card.id ? { parent } : {}),
      children: kids,
      childrenDone: kids.filter(isDone).length,
      waitingOn: blockers.filter((blocker) => !isDone(blocker)),
      blockers,
      done: isDone(card),
    };
    cache.set(card.id, links);
    return links;
  };
}
