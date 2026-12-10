import { useMemo, useRef, type MouseEvent as ReactMouseEvent } from "react";
import type { LinkedWorkItem } from "../../../features/sessions/model/session";
import type { SessionListDropTarget } from "../../../features/sessions/model/sessionFolders";
import type { PaneEdge } from "../../../features/workspace/model/layout";

type SelectModifiers = { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean };

export type SessionCardHandlers = {
  onSessionCardSelect: (sessionId: string, event: SelectModifiers) => void;
  onOpenInboxItem?: (item: LinkedWorkItem, sessionId: string) => void;
  onPrefetchSession?: (sessionId: string) => void;
  onPlaceSessionOnPane?: (sessionId: string, targetId: string, edge: PaneEdge) => void;
  onSessionListDrop: (draggedId: string, target: SessionListDropTarget) => void;
  onSessionContextMenu: (sessionId: string, e: ReactMouseEvent<HTMLDivElement>) => void;
  onArchiveSession?: (sessionId: string, archived: boolean) => void;
  setRenamingSessionId: (sessionId: string) => void;
  onDeleteSession?: (sessionId: string) => void;
};

/**
 * Cards are memoized. Their handlers go through one stable set that calls
 * the latest version, so a sidebar render no longer re-renders every card.
 */
export function useSessionCardActions(handlers: SessionCardHandlers) {
  const cardHandlers = useRef(handlers);
  cardHandlers.current = handlers;
  return useMemo(
    () => ({
      select: (sessionId: string, event: SelectModifiers) =>
        cardHandlers.current.onSessionCardSelect(sessionId, event),
      openWorkItem: (item: LinkedWorkItem, sessionId: string) =>
        cardHandlers.current.onOpenInboxItem?.(item, sessionId),
      prefetch: (sessionId: string) =>
        cardHandlers.current.onPrefetchSession?.(sessionId),
      placeOnPane: (sessionId: string, targetId: string, edge: PaneEdge) =>
        cardHandlers.current.onPlaceSessionOnPane?.(sessionId, targetId, edge),
      listDrop: (draggedId: string, target: SessionListDropTarget) =>
        cardHandlers.current.onSessionListDrop(draggedId, target),
      contextMenu: (sessionId: string, e: ReactMouseEvent<HTMLDivElement>) =>
        cardHandlers.current.onSessionContextMenu(sessionId, e),
      archive: (sessionId: string, archived: boolean) =>
        cardHandlers.current.onArchiveSession?.(sessionId, archived),
      rename: (sessionId: string) =>
        cardHandlers.current.setRenamingSessionId(sessionId),
      delete: (sessionId: string) =>
        cardHandlers.current.onDeleteSession?.(sessionId),
    }),
    [],
  );
}
