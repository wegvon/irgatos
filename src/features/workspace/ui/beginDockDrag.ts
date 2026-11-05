import type { PointerEvent as ReactPointerEvent } from "react";
import { setGrabbing, suppressTextSelection } from "../../../shared/lib/drag";
import {
  dockDropFromPoint,
  dockSurfaceNow,
  markDockDragEnded,
  setDockDrag,
  type DockItem,
} from "../model/surfaceDock";

/**
 * Starts dragging a view (a sidebar icon, or a docked view's handle). A
 * plain click stays a click; past a few pixels it becomes a drag, and
 * letting go over the window docks the view there. Escape cancels.
 */
export function beginDockDrag(
  event: ReactPointerEvent<HTMLElement>,
  kind: DockItem,
) {
  if (event.button !== 0) return;
  const handle = event.currentTarget;
  const pointerId = event.pointerId;
  const startX = event.clientX;
  const startY = event.clientY;
  let active = false;
  let restoreSelection: (() => void) | null = null;
  let lastX = startX;
  let lastY = startY;
  try {
    handle.setPointerCapture(pointerId);
  } catch {
    /* pointer already gone */
  }

  const onMove = (ev: PointerEvent) => {
    lastX = ev.clientX;
    lastY = ev.clientY;
    if (!active) {
      if (Math.hypot(lastX - startX, lastY - startY) < 6) return;
      active = true;
      restoreSelection = suppressTextSelection();
      setGrabbing(true);
    }
    setDockDrag({ kind, x: lastX, y: lastY, drop: dockDropFromPoint(lastX, lastY) });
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
    window.removeEventListener("pointercancel", onCancel);
    window.removeEventListener("keydown", onKey, true);
    try {
      handle.releasePointerCapture(pointerId);
    } catch {
      /* already released */
    }
    if (!active) return;
    restoreSelection?.();
    setGrabbing(false);
    setDockDrag(null);
    markDockDragEnded(kind);
    if (!commit) return;
    const drop = dockDropFromPoint(lastX, lastY);
    if (drop) dockSurfaceNow(kind, drop);
  }
  const onCancel = () => finish(false);

  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onCancel);
  window.addEventListener("keydown", onKey, true);
}
