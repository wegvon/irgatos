import {
  type Dispatch,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type SetStateAction,
} from "react";
import { paneDropFromPoint, setExternalPaneDrop } from "../../../features/workspace/model/paneDrop";
import type { PaneEdge } from "../../../features/workspace/model/layout";
import { suppressTextSelection } from "../../../shared/lib/drag";
import { type SessionListDropTarget } from "../../../features/sessions/model/sessionFolders";
import {
  chatDockItem,
  dockColumnDropFromPoint,
  dockSurfaceNow,
  setDockDrag,
} from "../../../features/workspace/model/surfaceDock";
import { sessionListDropFromPoint } from "./SessionFolders";

/** Drags a session card onto a pane edge, a dock column or a sidebar folder. */
export function startSessionCardDrag(
  event: ReactPointerEvent<HTMLDivElement>,
  {
    sessionId,
    onPlaceOnPane,
    onListDrop,
    onListDropTargetChange,
    setDragging,
    skipClickUntil,
  }: {
    sessionId: string;
    onPlaceOnPane?: (sessionId: string, targetId: string, edge: PaneEdge) => void;
    onListDrop?: (draggedId: string, target: SessionListDropTarget) => void;
    onListDropTargetChange?: (target: SessionListDropTarget | null) => void;
    setDragging: Dispatch<SetStateAction<boolean>>;
    skipClickUntil: RefObject<number>;
  },
) {
  if (!onPlaceOnPane && !onListDrop) return;
  const handle = event.currentTarget;
  const pointerId = event.pointerId;
  const startX = event.clientX;
  const startY = event.clientY;
  let active = false;
  let lastX = startX;
  let lastY = startY;
  let lastList: SessionListDropTarget | null = null;
  handle.setPointerCapture(pointerId);
  const restoreSelection = suppressTextSelection();

  const setListTarget = (next: SessionListDropTarget | null) => {
    if (lastList?.kind === next?.kind && lastList?.id === next?.id) return;
    lastList = next;
    onListDropTargetChange?.(next);
  };

  const onMove = (ev: PointerEvent) => {
    lastX = ev.clientX;
    lastY = ev.clientY;
    if (!active) {
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
      active = true;
      setDragging(true);
      if (onPlaceOnPane) {
        setExternalPaneDrop({
          fromId: sessionId,
          overId: null,
          edge: "left",
        });
      }
    }
    setListTarget(
      onListDrop
        ? sessionListDropFromPoint(ev.clientX, ev.clientY, sessionId)
        : null,
    );
    if (!onPlaceOnPane) return;
    // Over a docked column the chat opens in a panel of its own there.
    const dockDrop = dockColumnDropFromPoint(ev.clientX, ev.clientY);
    setDockDrag(
      dockDrop
        ? {
            kind: chatDockItem(sessionId),
            x: ev.clientX,
            y: ev.clientY,
            drop: dockDrop,
          }
        : null,
    );
    if (dockDrop) {
      setExternalPaneDrop({
        fromId: sessionId,
        overId: null,
        edge: "left",
      });
      return;
    }
    const over = paneDropFromPoint(ev.clientX, ev.clientY);
    if (!over || over.id === sessionId) {
      setExternalPaneDrop({
        fromId: sessionId,
        overId: over?.id === sessionId ? sessionId : null,
        edge: over?.edge ?? "left",
      });
      return;
    }
    setExternalPaneDrop({
      fromId: sessionId,
      overId: over.id,
      edge: over.edge,
    });
  };

  const onUp = () => finish(true);
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape") return;
    ev.preventDefault();
    finish(false);
  };

  function finish(commit: boolean) {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onUp);
    window.removeEventListener("keydown", onKey);
    restoreSelection();
    setDragging(false);
    setExternalPaneDrop(null);
    setDockDrag(null);
    setListTarget(null);
    try {
      handle.releasePointerCapture(pointerId);
    } catch {
      /* already released */
    }
    if (!active) return;
    skipClickUntil.current = performance.now() + 400;
    if (!commit) return;
    const listOver = onListDrop
      ? sessionListDropFromPoint(lastX, lastY, sessionId)
      : null;
    if (listOver) {
      onListDrop?.(sessionId, listOver);
      return;
    }
    const dockDrop = onPlaceOnPane
      ? dockColumnDropFromPoint(lastX, lastY)
      : null;
    if (dockDrop) {
      dockSurfaceNow(chatDockItem(sessionId), dockDrop);
      return;
    }
    const over = paneDropFromPoint(lastX, lastY);
    if (over && over.id !== sessionId) {
      onPlaceOnPane?.(sessionId, over.id, over.edge);
    }
  }

  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onUp);
  window.addEventListener("keydown", onKey);
}
