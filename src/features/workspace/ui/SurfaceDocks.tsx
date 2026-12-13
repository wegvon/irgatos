import {
  Fragment,
  useEffect,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { GripVertical, Maximize2, X } from "../../../shared/ui/icons";
import { setGrabbing, suppressTextSelection } from "../../../shared/lib/drag";
import {
  DEFAULT_DOCK_WIDTH,
  DOCK_LABELS,
  PANEL_ONLY_KINDS,
  clampDockWidth,
  getDockLayout,
  resizeDockColumn,
  resizeDockItems,
  setDockLayout,
  shiftDockBoundary,
  undockSurfaceNow,
  useDockDrag,
  useDockLayout,
  useDockReveal,
  type DockColumn,
  type DockDrag,
  type DockItem,
  type DockKind,
  type DockSide,
} from "../model/surfaceDock";
import { IS_MAC } from "../../../platform/tauri/platform";
import { beginDockDrag } from "./beginDockDrag";

type Props = {
  /** The workspace; it keeps its place while columns come and go. */
  children: ReactNode;
  /** Draws a docked view. `focused` is true while the user works in it. */
  render: (kind: DockItem, focused: boolean) => ReactNode;
  /** Leaves the dock and opens the view on its own page. */
  onExpand: (kind: DockItem) => void;
  /** Header title; sidebar views default to their own name. */
  labelFor?: (kind: DockItem) => string;
  /**
   * The window's left edge is not covered by the sidebar, so the leftmost
   * column's first header leaves room for the Mac window buttons.
   */
  leadingInset?: boolean;
};

export function defaultDockLabel(kind: DockItem): string {
  return kind in DOCK_LABELS
    ? DOCK_LABELS[kind as keyof typeof DOCK_LABELS]
    : "Chat";
}

/**
 * Fixed columns of docked views left and right of the workspace, plus the
 * drop preview shown while a sidebar icon is being dragged.
 */
export function SurfaceDockFrame({
  children,
  render,
  onExpand,
  labelFor = defaultDockLabel,
  leadingInset = false,
}: Props) {
  const layout = useDockLayout();
  const [focusedKind, setFocusedKind] = useState<DockItem | null>(null);

  useEffect(() => {
    if (!focusedKind) return;
    const onDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      const item = target?.closest?.("[data-dock-item]") as HTMLElement | null;
      if (item?.dataset.dockItem !== focusedKind) setFocusedKind(null);
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [focusedKind]);

  const column = (side: DockSide, col: DockColumn, first: boolean) => (
    <DockColumnView
      key={col.id}
      side={side}
      column={col}
      labelFor={labelFor}
      inset={IS_MAC && leadingInset && first}
      focusedKind={focusedKind}
      onFocusKind={setFocusedKind}
      render={render}
      onExpand={onExpand}
    />
  );

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1" data-dock-frame>
      {layout.left.map((col, index) => (
        <Fragment key={col.id}>
          {column("left", col, index === 0)}
          <ColumnResizeHandle side="left" columnId={col.id} />
        </Fragment>
      ))}
      <div
        data-dock-center
        className="relative flex min-h-0 min-w-[320px] flex-1"
      >
        {children}
      </div>
      {layout.right.map((col) => (
        <Fragment key={col.id}>
          <ColumnResizeHandle side="right" columnId={col.id} />
          {column("right", col, false)}
        </Fragment>
      ))}
      <DockDropOverlay labelFor={labelFor} />
    </div>
  );
}

function DockColumnView({
  side,
  column,
  labelFor,
  inset,
  focusedKind,
  onFocusKind,
  render,
  onExpand,
}: {
  side: DockSide;
  column: DockColumn;
  labelFor: (kind: DockItem) => string;
  inset: boolean;
  focusedKind: DockItem | null;
  onFocusKind: (kind: DockItem) => void;
  render: Props["render"];
  onExpand: Props["onExpand"];
}) {
  return (
    <section
      data-dock-column={column.id}
      data-dock-side={side}
      aria-label={`Docked ${column.items.map(labelFor).join(", ")}`}
      style={{ width: column.width }}
      className="body-glass flex min-h-0 min-w-[240px] shrink flex-col overflow-hidden"
    >
      {column.items.map((kind, index) => (
        <Fragment key={kind}>
          {index > 0 ? (
            <ItemResizeHandle columnId={column.id} index={index - 1} />
          ) : null}
          <DockedView
            kind={kind}
            label={labelFor(kind)}
            inset={inset && index === 0}
            share={column.sizes[index] ?? 1 / column.items.length}
            focused={focusedKind === kind}
            onFocus={() => onFocusKind(kind)}
            onExpand={() => onExpand(kind)}
          >
            {render(kind, focusedKind === kind)}
          </DockedView>
        </Fragment>
      ))}
    </section>
  );
}

function DockedView({
  kind,
  label,
  inset,
  share,
  focused,
  onFocus,
  onExpand,
  children,
}: {
  kind: DockItem;
  label: string;
  inset: boolean;
  share: number;
  focused: boolean;
  onFocus: () => void;
  onExpand: () => void;
  children: ReactNode;
}) {
  const reveal = useDockReveal();
  const [flash, setFlash] = useState(false);
  useEffect(() => {
    if (reveal?.kind !== kind) return;
    setFlash(true);
    const timer = window.setTimeout(() => setFlash(false), 900);
    return () => window.clearTimeout(timer);
  }, [reveal, kind]);
  return (
    <div
      data-dock-item={kind}
      style={{ flexGrow: share, flexBasis: 0 }}
      className={`relative flex min-h-[120px] min-w-0 flex-col overflow-hidden transition-shadow ${
        flash ? "shadow-[inset_0_0_0_2px_var(--color-accent)]" : ""
      }`}
      onPointerDownCapture={onFocus}
      onFocusCapture={onFocus}
    >
      <div
        className={`group flex h-7 shrink-0 select-none items-center gap-1 border-b border-stroke pr-1 text-[11px] ${
          inset ? "pl-[78px]" : "pl-1"
        } ${focused ? "text-content" : "text-content/55"}`}
        data-tauri-drag-region={inset ? "deep" : undefined}
      >
        <div
          role="button"
          tabIndex={-1}
          title={`Drag to move ${label}`}
          aria-label={`Move ${label}`}
          data-tauri-drag-region="false"
          className="flex min-w-0 flex-1 cursor-grab items-center gap-1 rounded px-1 py-0.5 hover:bg-content/5 active:cursor-grabbing"
          onPointerDown={(event) => beginDockDrag(event, kind)}
        >
          <GripVertical
            className="size-3 shrink-0 text-content/35"
            strokeWidth={1.75}
          />
          <span className="truncate font-medium uppercase tracking-wide">
            {label}
          </span>
        </div>
        {PANEL_ONLY_KINDS.has(kind as DockKind) ? null : (
          <button
            type="button"
            title={`Open ${label} full page`}
            aria-label={`Open ${label} full page`}
            className="grid size-5 place-items-center rounded text-content/45 hover:bg-content/10 hover:text-content"
            onClick={onExpand}
          >
            <Maximize2 className="size-3" strokeWidth={1.75} />
          </button>
        )}
        <button
          type="button"
          title={`Close ${label}`}
          aria-label={`Close ${label}`}
          className="grid size-5 place-items-center rounded text-content/45 hover:bg-content/10 hover:text-content"
          onClick={() => undockSurfaceNow(kind)}
        >
          <X className="size-3" strokeWidth={1.75} />
        </button>
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {children}
      </div>
    </div>
  );
}

function startResize(
  event: ReactPointerEvent<HTMLElement>,
  onMove: (dx: number, dy: number) => void,
  onDone: (dx: number, dy: number) => void,
  cursor: string,
) {
  if (event.button !== 0) return;
  event.preventDefault();
  const handle = event.currentTarget;
  const pointerId = event.pointerId;
  const startX = event.clientX;
  const startY = event.clientY;
  let dx = 0;
  let dy = 0;
  handle.setPointerCapture(pointerId);
  const restore = suppressTextSelection();
  document.body.style.cursor = cursor;
  const move = (ev: PointerEvent) => {
    dx = ev.clientX - startX;
    dy = ev.clientY - startY;
    onMove(dx, dy);
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    restore();
    setGrabbing(false);
    try {
      handle.releasePointerCapture(pointerId);
    } catch {
      /* released */
    }
    onDone(dx, dy);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
}

function columnElement(columnId: string) {
  return document.querySelector<HTMLElement>(
    `[data-dock-column="${CSS.escape(columnId)}"]`,
  );
}

function ColumnResizeHandle({
  side,
  columnId,
}: {
  side: DockSide;
  columnId: string;
}) {
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize docked column"
      data-tauri-drag-region="false"
      className="relative z-10 w-px shrink-0 cursor-col-resize bg-stroke before:absolute before:inset-y-0 before:-left-1 before:-right-1 before:content-[''] hover:bg-accent/60"
      onDoubleClick={() =>
        setDockLayout(
          resizeDockColumn(getDockLayout(), columnId, DEFAULT_DOCK_WIDTH),
        )
      }
      onPointerDown={(event) => {
        const el = columnElement(columnId);
        if (!el) return;
        const start = el.getBoundingClientRect().width;
        const widthFor = (dx: number) =>
          clampDockWidth(side === "left" ? start + dx : start - dx);
        startResize(
          event,
          (dx) => {
            el.style.width = `${widthFor(dx)}px`;
          },
          (dx) =>
            setDockLayout(
              resizeDockColumn(getDockLayout(), columnId, widthFor(dx)),
            ),
          "col-resize",
        );
      }}
    />
  );
}

function ItemResizeHandle({
  columnId,
  index,
}: {
  columnId: string;
  index: number;
}) {
  return (
    <div
      role="separator"
      aria-orientation="horizontal"
      aria-label="Resize docked views"
      className="relative z-10 h-px shrink-0 cursor-row-resize bg-stroke before:absolute before:inset-x-0 before:-top-1 before:-bottom-1 before:content-[''] hover:bg-accent/60"
      onPointerDown={(event) => {
        const col = getDockLayout();
        const column = [...col.left, ...col.right].find(
          (c) => c.id === columnId,
        );
        const el = columnElement(columnId);
        if (!column || !el) return;
        const start = column.sizes;
        const height = Math.max(1, el.getBoundingClientRect().height);
        const items = Array.from(
          el.querySelectorAll<HTMLElement>(":scope > [data-dock-item]"),
        );
        const sizesFor = (dy: number) =>
          shiftDockBoundary(start, index, dy / height);
        startResize(
          event,
          (_dx, dy) => {
            sizesFor(dy).forEach((size, i) => {
              if (items[i]) items[i].style.flexGrow = String(size);
            });
          },
          (_dx, dy) =>
            setDockLayout(
              resizeDockItems(getDockLayout(), columnId, sizesFor(dy)),
            ),
          "row-resize",
        );
      }}
    />
  );
}

type Box = { left: number; top: number; width: number; height: number };

function previewBox(drag: DockDrag): Box | null {
  const drop = drag.drop;
  if (!drop) return null;
  if (drop.type === "side") {
    const center = document.querySelector<HTMLElement>("[data-dock-center]");
    if (!center) return null;
    const r = center.getBoundingClientRect();
    const width = Math.min(DEFAULT_DOCK_WIDTH, r.width * 0.45);
    return {
      left: drop.side === "left" ? r.left : r.right - width,
      top: r.top,
      width,
      height: r.height,
    };
  }
  const el = columnElement(drop.columnId);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (drop.type === "column") {
    const width = Math.min(r.width / 2, 220);
    return {
      left: drop.edge === "left" ? r.left : r.right - width,
      top: r.top,
      width,
      height: r.height,
    };
  }
  const items = Array.from(
    el.querySelectorAll<HTMLElement>(":scope > [data-dock-item]"),
  );
  if (items.length === 0) return { left: r.left, top: r.top, width: r.width, height: r.height };
  if (drop.position < items.length) {
    const b = items[drop.position].getBoundingClientRect();
    return { left: b.left, top: b.top, width: b.width, height: b.height / 2 };
  }
  const b = items[items.length - 1].getBoundingClientRect();
  return {
    left: b.left,
    top: b.top + b.height / 2,
    width: b.width,
    height: b.height / 2,
  };
}

function DockDropOverlay({
  labelFor,
}: {
  labelFor: (kind: DockItem) => string;
}) {
  const drag = useDockDrag();
  if (!drag) return null;
  const box = previewBox(drag);
  return (
    <div className="pointer-events-none fixed inset-0 z-[80]" aria-hidden>
      {box ? (
        <div
          className="absolute rounded-md border-2 border-accent bg-accent/15 transition-[left,top,width,height] duration-100"
          style={box}
        />
      ) : null}
      <div
        className="absolute rounded-md border border-stroke bg-background-base px-2 py-1 text-[11px] font-medium text-content shadow-lg"
        style={{ left: drag.x + 14, top: drag.y + 14 }}
      >
        {labelFor(drag.kind)}
        <span className="ml-1.5 text-content/45">
          {box ? "Release to dock" : "Drag onto the window"}
        </span>
      </div>
    </div>
  );
}
