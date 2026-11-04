import { projectName } from "../../../shared/lib/paths";
import {
  boardLinks,
  briefFromInput,
  doneColumn,
  parseCardBrief,
  type CardLinks,
} from "./cardLinks";
import {
  createKanbanCard,
  linkKanbanSession,
  loadKanbanBoard,
  MAX_CARD_TITLE,
  moveKanbanCard,
  normalizeCardLabels,
  relateKanbanCard,
  setKanbanCardBrief,
  updateKanbanCard,
  type KanbanBoard,
  type KanbanCard,
  type KanbanCardInput,
  type KanbanColumn,
} from "./kanban";

/** The board operations an Irgat's kanban.* calls go through; tests swap them. */
export type KanbanAgentStore = {
  load(project: string): Promise<KanbanBoard>;
  create(columnId: string, card: KanbanCardInput, index?: number): Promise<KanbanCard>;
  update(card: KanbanCardInput): Promise<KanbanCard>;
  move(id: string, columnId: string, index: number): Promise<void>;
  link(id: string, sessionId: string): Promise<KanbanCard>;
  relate(id: string, parentId: string | null, blockedBy: readonly string[]): Promise<KanbanCard>;
  brief(id: string, brief: string | null): Promise<KanbanCard>;
};

export const KANBAN_AGENT_STORE: KanbanAgentStore = {
  load: loadKanbanBoard,
  create: createKanbanCard,
  update: updateKanbanCard,
  move: moveKanbanCard,
  link: linkKanbanSession,
  relate: relateKanbanCard,
  brief: setKanbanCardBrief,
};

export { doneColumn };

export const KANBAN_AGENT_ACTIONS = [
  "kanban.list",
  "kanban.add",
  "kanban.update",
  "kanban.move",
  "kanban.done",
] as const;

export type KanbanAgentAction = (typeof KANBAN_AGENT_ACTIONS)[number];

export function isKanbanAgentAction(action: string): action is KanbanAgentAction {
  return (KANBAN_AGENT_ACTIONS as readonly string[]).includes(action);
}

const NOTES_PREVIEW = 400;
const NOTES_MAX = 20_000;

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== "string") throw new Error(`${field} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${field} is required`);
  if (trimmed.length > max) throw new Error(`${field} is longer than ${max} characters`);
  return trimmed;
}

function optionalText(value: unknown, field: string, max: number): string | undefined {
  return value === undefined ? undefined : text(value, field, max);
}

function notes(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error("notes must be a string");
  if (value.length > NOTES_MAX) throw new Error(`notes is longer than ${NOTES_MAX} characters`);
  return value;
}

function labels(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string"))
    throw new Error("labels must be an array of strings");
  return normalizeCardLabels(value as string[]);
}

/** A column named by id or by title, ignoring case; "done" means the last one. */
export function findColumn(board: KanbanBoard, named: string): KanbanColumn | undefined {
  const wanted = named.trim().toLowerCase();
  return (
    board.columns.find((column) => column.id === named) ??
    board.columns.find((column) => column.title.trim().toLowerCase() === wanted) ??
    (wanted === "done" ? doneColumn(board) : undefined)
  );
}

const BLOCKERS_MAX = 12;

/** A card id from the same board, by id or by its exact title. */
function cardRef(board: KanbanBoard, value: unknown, field: string): string {
  const named = text(value, field, 256);
  const cards = board.columns.flatMap((column) => column.cards);
  const found =
    cards.find((card) => card.id === named) ??
    cards.find((card) => card.title.trim().toLowerCase() === named.toLowerCase());
  if (!found)
    throw new Error(`${field} "${named}" is not a card on this board. Use kanban.list to see card ids.`);
  return found.id;
}

function parentRef(board: KanbanBoard, value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  return cardRef(board, value, "parentId");
}

function blockerRefs(board: KanbanBoard, value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (value === null) return [];
  const list = typeof value === "string" ? [value] : value;
  if (!Array.isArray(list)) throw new Error("blockedBy must be a list of card ids");
  if (list.length > BLOCKERS_MAX) throw new Error(`blockedBy holds at most ${BLOCKERS_MAX} cards`);
  return [...new Set(list.map((entry, index) => cardRef(board, entry, `blockedBy[${index}]`)))];
}

function briefInput(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  const brief = briefFromInput(value);
  return brief ? JSON.stringify(brief) : null;
}

function columnChoices(board: KanbanBoard): string {
  return board.columns.map((column) => column.title).join(", ");
}

function cardView(card: KanbanCard, links?: CardLinks) {
  const preview =
    card.notes.length > NOTES_PREVIEW ? `${card.notes.slice(0, NOTES_PREVIEW)}…` : card.notes;
  const brief = parseCardBrief(card.brief);
  return {
    id: card.id,
    title: card.title,
    ...(preview ? { notes: preview } : {}),
    ...(card.labels.length ? { labels: card.labels } : {}),
    ...(brief ? { brief } : {}),
    ...(card.parentId ? { parentId: card.parentId } : {}),
    ...(card.blockedBy?.length ? { blockedBy: card.blockedBy } : {}),
    ...(links?.waitingOn.length
      ? { waitingOn: links.waitingOn.map((blocker) => blocker.title) }
      : {}),
    ...(links?.children.length
      ? { subtasks: { done: links.childrenDone, total: links.children.length } }
      : {}),
    ...(card.session
      ? {
          session: {
            id: card.session.id,
            ...(card.session.status ? { status: card.session.status } : {}),
            ...(card.session.title ? { title: card.session.title } : {}),
          },
        }
      : {}),
  };
}

function boardView(board: KanbanBoard) {
  const links = boardLinks(board);
  return {
    project: board.project,
    name: projectName(board.project),
    columns: board.columns.map((column) => ({
      id: column.id,
      title: column.title,
      cards: column.cards.map((card) => cardView(card, links(card))),
    })),
  };
}

/** Card ids allow only letters, digits, "-" and "_". */
function cardIdFor(sourceId: string, requestId: string): string {
  return `app-${sourceId}-${requestId}`.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 200);
}

async function locateCard(
  projects: readonly string[],
  cardId: string,
  store: KanbanAgentStore,
): Promise<{ board: KanbanBoard; card: KanbanCard }> {
  for (const project of projects) {
    const board = await store.load(project);
    for (const column of board.columns) {
      const card = column.cards.find((entry) => entry.id === cardId);
      if (card) return { board, card };
    }
  }
  throw new Error("Card was not found on your boards. Use kanban.list to see card ids.");
}

/**
 * Answers an Irgat's kanban.* calls. `projects` are the boards the caller may
 * touch: the named one, or every project it works on when none is named.
 * `project` is set when the caller named one or has only one.
 */
export async function handleKanbanAgent(
  action: KanbanAgentAction,
  input: Record<string, unknown>,
  scope: { projects: readonly string[]; project?: string },
  ids: { sourceId: string; requestId: string },
  store: KanbanAgentStore = KANBAN_AGENT_STORE,
): Promise<unknown> {
  const projects = scope.project ? [scope.project] : [...scope.projects];
  if (projects.length === 0)
    throw new Error("You have no projects yet; the user adds them from your details panel.");
  if (action === "kanban.list") {
    const boards = await Promise.all(projects.map((project) => store.load(project)));
    return { boards: boards.map(boardView) };
  }
  if (action === "kanban.add") {
    if (!scope.project)
      throw new Error(
        `Pass "project" to choose a board. Yours: ${projects.map(projectName).join(", ")}`,
      );
    const title = text(input.title, "title", MAX_CARD_TITLE);
    const body = notes(input.notes) ?? "";
    const tags = labels(input.labels) ?? [];
    const sessionId = optionalText(input.sessionId, "sessionId", 256);
    const brief = briefInput(input.brief);
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ids.requestId)) throw new Error("Invalid request ID");
    const board = await store.load(scope.project);
    const parentId = parentRef(board, input.parentId);
    const blockedBy = blockerRefs(board, input.blockedBy);
    const named = optionalText(input.column, "column", 120);
    const column = named ? findColumn(board, named) : board.columns[0];
    if (!column)
      throw new Error(`No column "${named}". Columns: ${columnChoices(board)}`);
    const id = cardIdFor(ids.sourceId, ids.requestId);
    const existing = board.columns
      .flatMap((entry) => entry.cards)
      .find((card) => card.id === id);
    if (existing) return { project: board.project, card: cardView(existing), alreadyAdded: true };
    let card = await store.create(column.id, { id, title, notes: body, labels: tags }, 0);
    if (sessionId) card = await store.link(card.id, sessionId);
    if (parentId || blockedBy?.length)
      card = await store.relate(card.id, parentId ?? null, blockedBy ?? []);
    if (brief) card = await store.brief(card.id, brief);
    return { project: board.project, column: column.title, card: cardView(card) };
  }
  const cardId = text(input.cardId, "cardId", 256);
  const { board, card } = await locateCard(projects, cardId, store);
  if (action === "kanban.update") {
    const title = optionalText(input.title, "title", MAX_CARD_TITLE);
    const body = notes(input.notes);
    const tags = labels(input.labels);
    const parentId = parentRef(board, input.parentId);
    const blockedBy = blockerRefs(board, input.blockedBy);
    const brief = briefInput(input.brief);
    if (
      title === undefined &&
      body === undefined &&
      tags === undefined &&
      parentId === undefined &&
      blockedBy === undefined &&
      brief === undefined
    )
      throw new Error("Supply title, notes, labels, brief, parentId or blockedBy to update a card");
    let updated = card;
    if (title !== undefined || body !== undefined || tags !== undefined)
      updated = await store.update({
        id: card.id,
        title: title ?? card.title,
        notes: body ?? card.notes,
        labels: tags ?? card.labels,
      });
    if (parentId !== undefined || blockedBy !== undefined)
      updated = await store.relate(
        card.id,
        parentId === undefined ? (card.parentId ?? null) : parentId,
        blockedBy ?? card.blockedBy ?? [],
      );
    if (brief !== undefined) updated = await store.brief(card.id, brief);
    return { project: board.project, card: cardView(updated) };
  }
  const target =
    action === "kanban.done"
      ? doneColumn(board)
      : findColumn(board, text(input.column, "column", 120));
  if (!target)
    throw new Error(`No such column. Columns: ${columnChoices(board)}`);
  if (target.id !== card.columnId) await store.move(card.id, target.id, 0);
  const links = boardLinks(board)(card);
  const openSubtasks = links.children.filter((child) => child.columnId !== target.id && child.columnId !== doneColumn(board)?.id);
  return {
    project: board.project,
    cardId: card.id,
    column: target.title,
    moved: target.id !== card.columnId,
    ...(action === "kanban.done" && openSubtasks.length
      ? { note: `${openSubtasks.length} sub-task card(s) are not done yet: ${openSubtasks.map((child) => child.title).join("; ")}` }
      : {}),
    ...(action === "kanban.move" && links.waitingOn.length
      ? { note: `This card still waits on: ${links.waitingOn.map((blocker) => blocker.title).join("; ")}` }
      : {}),
  };
}

