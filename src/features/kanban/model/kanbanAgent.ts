import { projectName } from "../../../shared/lib/paths";
import {
  createKanbanCard,
  linkKanbanSession,
  loadKanbanBoard,
  MAX_CARD_TITLE,
  moveKanbanCard,
  normalizeCardLabels,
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
};

export const KANBAN_AGENT_STORE: KanbanAgentStore = {
  load: loadKanbanBoard,
  create: createKanbanCard,
  update: updateKanbanCard,
  move: moveKanbanCard,
  link: linkKanbanSession,
};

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

/** Where finished work goes: a column titled Done, else the last column. */
export function doneColumn(board: KanbanBoard): KanbanColumn | undefined {
  return (
    board.columns.find((column) => column.title.trim().toLowerCase() === "done") ??
    board.columns[board.columns.length - 1]
  );
}

function columnChoices(board: KanbanBoard): string {
  return board.columns.map((column) => column.title).join(", ");
}

function cardView(card: KanbanCard) {
  const preview =
    card.notes.length > NOTES_PREVIEW ? `${card.notes.slice(0, NOTES_PREVIEW)}…` : card.notes;
  return {
    id: card.id,
    title: card.title,
    ...(preview ? { notes: preview } : {}),
    ...(card.labels.length ? { labels: card.labels } : {}),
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
  return {
    project: board.project,
    name: projectName(board.project),
    columns: board.columns.map((column) => ({
      id: column.id,
      title: column.title,
      cards: column.cards.map(cardView),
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
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ids.requestId)) throw new Error("Invalid request ID");
    const board = await store.load(scope.project);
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
    return { project: board.project, column: column.title, card: cardView(card) };
  }
  const cardId = text(input.cardId, "cardId", 256);
  const { board, card } = await locateCard(projects, cardId, store);
  if (action === "kanban.update") {
    const title = optionalText(input.title, "title", MAX_CARD_TITLE);
    const body = notes(input.notes);
    const tags = labels(input.labels);
    if (title === undefined && body === undefined && tags === undefined)
      throw new Error("Supply title, notes or labels to update a card");
    const updated = await store.update({
      id: card.id,
      title: title ?? card.title,
      notes: body ?? card.notes,
      labels: tags ?? card.labels,
    });
    return { project: board.project, card: cardView(updated) };
  }
  const target =
    action === "kanban.done"
      ? doneColumn(board)
      : findColumn(board, text(input.column, "column", 120));
  if (!target)
    throw new Error(`No such column. Columns: ${columnChoices(board)}`);
  if (target.id !== card.columnId) await store.move(card.id, target.id, 0);
  return {
    project: board.project,
    cardId: card.id,
    column: target.title,
    moved: target.id !== card.columnId,
  };
}

