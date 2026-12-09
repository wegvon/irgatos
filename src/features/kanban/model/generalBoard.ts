import {
  createCustomKanbanBoard,
  listKanbanBoards,
  loadKanbanBoard,
  type KanbanBoard,
} from "./kanban";

/** Where work with no project folder behind it is filed. */
export const GENERAL_BOARD = "board:general";

/**
 * The General board, made the first time something needs it: a chat whose
 * folder is home has no board of its own, and filing it on `/Users/me` would
 * give the user a board they can never open.
 */
export async function ensureGeneralBoard(): Promise<KanbanBoard> {
  const exists = await listKanbanBoards().then(
    (list) => list.some((summary) => summary.project === GENERAL_BOARD),
    () => false,
  );
  if (!exists) {
    // Another window may make it first; loading it is what matters.
    await createCustomKanbanBoard("General", "general").catch(() => undefined);
  }
  return loadKanbanBoard(GENERAL_BOARD);
}
