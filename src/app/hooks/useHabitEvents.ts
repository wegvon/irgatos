import { useEffect } from "react";
import { listIrgats } from "../../features/irgats/model/irgat";
import {
  boardEvents,
  boardState,
  fireHabitEvents,
  type BoardState,
} from "../../features/irgats/model/habitEvents";
import {
  kanbanProject,
  loadKanbanBoard,
  loadKanbanSessionLinks,
  subscribeKanban,
} from "../../features/kanban/model/kanban";

/**
 * Watches the boards and starts the habits that run when something happens
 * there. Each board is compared with how it looked the last time, so the
 * first look at a board only sets what later changes are measured against.
 */
export function useHabitEvents(enabled = true) {
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    const boards = new Map<string, BoardState>();
    // One look at a time per board, so two quick changes compare in order.
    const looking = new Map<string, Promise<void>>();
    const look = (project: string) => {
      const key = kanbanProject(project);
      const run = (looking.get(key) ?? Promise.resolve()).then(async () => {
        const board = await loadKanbanBoard(key).catch(() => undefined);
        if (!board || disposed) return;
        const events = boardEvents(boards.get(key), board, Date.now());
        boards.set(key, boardState(board));
        if (!events.length) return;
        await fireHabitEvents(
          events,
          // A paused Irgat's habits wait, like its schedule does.
          listIrgats()
            .filter(({ paused }) => !paused)
            .map(({ id }) => id),
        ).catch((error) => console.warn("[habit-events]", error));
      });
      looking.set(key, run);
      void run.finally(() => {
        if (looking.get(key) === run) looking.delete(key);
      });
    };
    // Boards with work on them, so their first change already counts.
    void loadKanbanSessionLinks()
      .then((links) => {
        if (disposed) return;
        const projects = new Set([
          ...links.map((link) => kanbanProject(link.project)),
          ...listIrgats().flatMap((irgat) => irgat.projects.map(kanbanProject)),
        ]);
        for (const project of projects) if (!boards.has(project)) look(project);
      })
      .catch(() => undefined);
    const stop = subscribeKanban(look);
    return () => {
      disposed = true;
      stop();
    };
  }, [enabled]);
}
