/**
 * Views from the sidebar (Notes, Board, Mail…) docked beside the main area.
 * Dragging a sidebar icon onto the window places that view in a fixed
 * column left or right of the workspace, or stacks it in a column already
 * there. Each view is docked at most once; the layout survives restarts.
 */

import { useSyncExternalStore } from "react";

export const DOCK_KINDS = [
  "search",
  "inbox",
  "mail",
  "ideas",
  "feed",
  "reminders",
  "chat",
  "notes",
  "automations",
  "kanban",
  "fleet",
] as const;

export type DockKind = (typeof DOCK_KINDS)[number];

/**
 * What a dock slot holds: a sidebar view, one chat of its own
 * (`chat:<session id>`), an Irgat's main chat (`irgat:<irgat id>`) or a
 * project (`project:<path>`), so any of them can stand side by side.
 */
export type DockItem =
  | DockKind
  | `chat:${string}`
  | `irgat:${string}`
  | `project:${string}`;

export function chatDockItem(sessionId: string): DockItem {
  return `chat:${sessionId}`;
}

export function irgatDockItem(irgatId: string): DockItem {
  return `irgat:${irgatId}`;
}

export function projectDockItem(path: string): DockItem {
  return `project:${path}`;
}

function afterPrefix(item: string, prefix: string): string | undefined {
  return item.startsWith(prefix) ? item.slice(prefix.length) : undefined;
}

/** The chat a `chat:<id>` slot shows, or undefined for anything else. */
export function dockedChatId(item: DockItem): string | undefined {
  return afterPrefix(item, "chat:");
}

/** The Irgat an `irgat:<id>` slot shows, or undefined for anything else. */
export function dockedIrgatId(item: DockItem): string | undefined {
  return afterPrefix(item, "irgat:");
}

/** The project a `project:<path>` slot shows, or undefined for anything else. */
export function dockedProjectPath(item: DockItem): string | undefined {
  return afterPrefix(item, "project:");
}

export const DOCK_LABELS: Record<DockKind, string> = {
  search: "Search",
  inbox: "Inbox",
  mail: "Mail",
  ideas: "Ideas",
  feed: "Feed",
  reminders: "Reminders",
  chat: "Chat",
  notes: "Notes",
  automations: "Automations",
  kanban: "Board",
  fleet: "Fleet",
};

/** Views that live only in a panel and have no full page to expand to. */
export const PANEL_ONLY_KINDS: ReadonlySet<DockKind> = new Set<DockKind>(["reminders"]);

export type DockSide = "left" | "right";

export type DockColumn = {
  id: string;
  /** Width in CSS pixels. */
  width: number;
  /** Views top to bottom. */
  items: DockItem[];
  /** Height shares of `items`; they add to 1. */
  sizes: number[];
};

/** Both sides list their columns left to right, as drawn. */
export type DockLayout = { left: DockColumn[]; right: DockColumn[] };

export type DockDrop =
  /** A new column next to the workspace. */
  | { type: "side"; side: DockSide }
  /** A new column beside an existing one. */
  | { type: "column"; columnId: string; edge: DockSide }
  /** Into an existing column, before the item at `position`. */
  | { type: "stack"; columnId: string; position: number };

export const DEFAULT_DOCK_WIDTH = 440;
export const MIN_DOCK_WIDTH = 260;
export const MAX_DOCK_WIDTH = 1600;
export const MIN_DOCK_ITEM_SHARE = 0.12;

const STORAGE_KEY = "irgatos.surfaceDocks.v1";

export const EMPTY_DOCK_LAYOUT: DockLayout = { left: [], right: [] };

function isDockKind(value: unknown): value is DockKind {
  return (
    typeof value === "string" &&
    (DOCK_KINDS as readonly string[]).includes(value)
  );
}

export function isDockItem(value: unknown): value is DockItem {
  return (
    isDockKind(value) ||
    (typeof value === "string" && /^(chat|irgat):\S+$/.test(value)) ||
    (typeof value === "string" && /^project:[^\n]+$/.test(value))
  );
}

function equalSizes(count: number): number[] {
  return Array.from({ length: count }, () => 1 / count);
}

export function clampDockWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_DOCK_WIDTH;
  return Math.round(Math.min(MAX_DOCK_WIDTH, Math.max(MIN_DOCK_WIDTH, width)));
}

let columnSeq = 0;
function newColumnId(): string {
  columnSeq += 1;
  return `dock-${Date.now().toString(36)}-${columnSeq}`;
}

function normalizeSizes(sizes: unknown, count: number): number[] {
  if (
    !Array.isArray(sizes) ||
    sizes.length !== count ||
    sizes.some((size) => typeof size !== "number" || !(size > 0))
  ) {
    return equalSizes(count);
  }
  const total = (sizes as number[]).reduce((sum, size) => sum + size, 0);
  return (sizes as number[]).map((size) => size / total);
}

/** Drops unknown views, duplicates and empty columns from stored data. */
export function normalizeDockLayout(raw: unknown): DockLayout {
  const seen = new Set<DockItem>();
  const side = (value: unknown): DockColumn[] => {
    if (!Array.isArray(value)) return [];
    const columns: DockColumn[] = [];
    for (const entry of value) {
      if (!entry || typeof entry !== "object") continue;
      const column = entry as Partial<DockColumn>;
      const items: DockItem[] = [];
      const keptSizes: number[] = [];
      const rawItems = Array.isArray(column.items) ? column.items : [];
      rawItems.forEach((item, index) => {
        if (!isDockItem(item) || seen.has(item)) return;
        seen.add(item);
        items.push(item);
        const size = Array.isArray(column.sizes)
          ? column.sizes[index]
          : undefined;
        keptSizes.push(typeof size === "number" ? size : NaN);
      });
      if (items.length === 0) continue;
      columns.push({
        id:
          typeof column.id === "string" && column.id
            ? column.id
            : newColumnId(),
        width: clampDockWidth(
          typeof column.width === "number" ? column.width : DEFAULT_DOCK_WIDTH,
        ),
        items,
        sizes: normalizeSizes(keptSizes, items.length),
      });
    }
    return columns;
  };
  if (!raw || typeof raw !== "object") return EMPTY_DOCK_LAYOUT;
  const value = raw as Partial<DockLayout>;
  return { left: side(value.left), right: side(value.right) };
}

export function dockedKinds(layout: DockLayout): DockItem[] {
  return [...layout.left, ...layout.right].flatMap((column) => column.items);
}

export function isDocked(layout: DockLayout, kind: DockItem): boolean {
  return dockedKinds(layout).includes(kind);
}

function mapColumns(
  layout: DockLayout,
  fn: (column: DockColumn) => DockColumn,
): DockLayout {
  return { left: layout.left.map(fn), right: layout.right.map(fn) };
}

function pruneEmpty(layout: DockLayout): DockLayout {
  const keep = (columns: DockColumn[]) =>
    columns.filter((column) => column.items.length > 0);
  return { left: keep(layout.left), right: keep(layout.right) };
}

function withoutKind(column: DockColumn, kind: DockItem): DockColumn {
  const index = column.items.indexOf(kind);
  if (index < 0) return column;
  const items = column.items.filter((item) => item !== kind);
  if (items.length === 0) return { ...column, items, sizes: [] };
  const sizes = column.sizes.filter((_, i) => i !== index);
  return { ...column, items, sizes: normalizeSizes(sizes, items.length) };
}

export function undockSurface(layout: DockLayout, kind: DockItem): DockLayout {
  if (!isDocked(layout, kind)) return layout;
  return pruneEmpty(mapColumns(layout, (column) => withoutKind(column, kind)));
}

function findColumn(
  layout: DockLayout,
  columnId: string,
): { side: DockSide; index: number } | null {
  for (const side of ["left", "right"] as const) {
    const index = layout[side].findIndex((column) => column.id === columnId);
    if (index >= 0) return { side, index };
  }
  return null;
}

/**
 * Places `kind` where it was dropped. A view already docked elsewhere moves;
 * a column it leaves empty disappears.
 */
export function dockSurface(
  layout: DockLayout,
  kind: DockItem,
  drop: DockDrop,
  width = DEFAULT_DOCK_WIDTH,
): DockLayout {
  // Positions refer to the layout as the user saw it while dragging, so a
  // column the view leaves stays (empty) until the view has landed.
  let from: { columnId: string; index: number } | null = null;
  for (const column of [...layout.left, ...layout.right]) {
    const index = column.items.indexOf(kind);
    if (index >= 0) from = { columnId: column.id, index };
  }
  const lifted = mapColumns(layout, (column) => withoutKind(column, kind));
  const fresh = (): DockColumn => ({
    id: newColumnId(),
    width: clampDockWidth(width),
    items: [kind],
    sizes: [1],
  });

  let next: DockLayout;
  if (drop.type === "side") {
    next =
      drop.side === "left"
        ? { ...lifted, left: [...lifted.left, fresh()] }
        : { ...lifted, right: [fresh(), ...lifted.right] };
  } else {
    const at = findColumn(lifted, drop.columnId);
    if (!at) return layout;
    const columns = [...lifted[at.side]];
    if (drop.type === "column") {
      const source = columns[at.index];
      // A view dragged off a column it had alone keeps that column's width.
      const column = fresh();
      if (source.items.length === 0 && from?.columnId === source.id) {
        column.width = source.width;
      }
      columns.splice(drop.edge === "left" ? at.index : at.index + 1, 0, column);
    } else {
      const column = columns[at.index];
      let position = Math.max(0, Math.min(drop.position, column.items.length));
      if (from?.columnId === column.id && from.index < drop.position) {
        position = Math.max(0, position - 1);
      }
      const items = [...column.items];
      items.splice(position, 0, kind);
      columns[at.index] = {
        ...column,
        items,
        sizes: equalSizes(items.length),
      };
    }
    next = { ...lifted, [at.side]: columns };
  }
  return pruneEmpty(next);
}

export function resizeDockColumn(
  layout: DockLayout,
  columnId: string,
  width: number,
): DockLayout {
  return mapColumns(layout, (column) =>
    column.id === columnId ? { ...column, width: clampDockWidth(width) } : column,
  );
}

export function resizeDockItems(
  layout: DockLayout,
  columnId: string,
  sizes: number[],
): DockLayout {
  return mapColumns(layout, (column) =>
    column.id === columnId
      ? { ...column, sizes: normalizeSizes(sizes, column.items.length) }
      : column,
  );
}

/**
 * Moves the boundary between item `index` and `index + 1` by `delta`
 * (a share of the column's height), keeping both above the minimum.
 */
export function shiftDockBoundary(
  sizes: number[],
  index: number,
  delta: number,
): number[] {
  if (index < 0 || index + 1 >= sizes.length) return sizes;
  const pair = sizes[index] + sizes[index + 1];
  const min = Math.min(MIN_DOCK_ITEM_SHARE, pair / 2);
  const first = Math.min(pair - min, Math.max(min, sizes[index] + delta));
  const next = [...sizes];
  next[index] = first;
  next[index + 1] = pair - first;
  return next;
}

// ---------------------------------------------------------------- store ----

function readStored(): DockLayout {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw ? normalizeDockLayout(JSON.parse(raw)) : EMPTY_DOCK_LAYOUT;
  } catch {
    return EMPTY_DOCK_LAYOUT;
  }
}

let current: DockLayout | null = null;
const listeners = new Set<() => void>();

export function getDockLayout(): DockLayout {
  current ??= typeof window === "undefined" ? EMPTY_DOCK_LAYOUT : readStored();
  return current;
}

export function setDockLayout(next: DockLayout) {
  if (next === current) return;
  current = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* storage unavailable: the layout still applies for this run */
  }
  for (const listener of listeners) listener();
}

export function subscribeDockLayout(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useDockLayout(): DockLayout {
  return useSyncExternalStore(
    subscribeDockLayout,
    getDockLayout,
    () => EMPTY_DOCK_LAYOUT,
  );
}

function dockedKey(): string {
  return dockedKinds(getDockLayout()).sort().join("\n");
}

/**
 * The docked views as a stable string, so a screen that only needs to know
 * which views are docked does not redraw when a column is resized.
 */
export function useDockedKindsKey(): string {
  return useSyncExternalStore(subscribeDockLayout, dockedKey, () => "");
}

export function dockKindsFromKey(key: string): Set<DockItem> {
  return new Set(key.split("\n").filter(isDockItem));
}

export function dockSurfaceNow(kind: DockItem, drop: DockDrop) {
  setDockLayout(dockSurface(getDockLayout(), kind, drop));
}

/**
 * Docks `item` without a drag: a view already docked is only highlighted,
 * otherwise it gets a new column right of the workspace.
 */
export function openInDock(item: DockItem) {
  if (isDocked(getDockLayout(), item)) {
    revealDockedSurface(item);
    return;
  }
  dockSurfaceNow(item, { type: "side", side: "right" });
}

export function undockSurfaceNow(kind: DockItem) {
  setDockLayout(undockSurface(getDockLayout(), kind));
}

// ------------------------------------------------- project panel choice ----

const PROJECT_CHOICE_KEY = "irgatos.surfaceDocks.projectChat.v1";
let projectChoice: Record<string, string> | null = null;
const choiceListeners = new Set<() => void>();

function getProjectChoices(): Record<string, string> {
  if (projectChoice) return projectChoice;
  try {
    const raw = JSON.parse(
      window.localStorage.getItem(PROJECT_CHOICE_KEY) ?? "{}",
    );
    projectChoice =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? Object.fromEntries(
            Object.entries(raw).filter(
              (entry): entry is [string, string] =>
                typeof entry[1] === "string",
            ),
          )
        : {};
  } catch {
    projectChoice = {};
  }
  return projectChoice;
}

/** Which chat a docked project shows, chosen in its panel. */
export function setDockedProjectChat(path: string, sessionId: string) {
  projectChoice = { ...getProjectChoices(), [path]: sessionId };
  try {
    window.localStorage.setItem(PROJECT_CHOICE_KEY, JSON.stringify(projectChoice));
  } catch {
    /* storage unavailable */
  }
  for (const listener of choiceListeners) listener();
}

export function useDockedProjectChats(): Record<string, string> {
  return useSyncExternalStore(
    (listener) => {
      choiceListeners.add(listener);
      return () => {
        choiceListeners.delete(listener);
      };
    },
    getProjectChoices,
    () => ({}),
  );
}

// ------------------------------------------------------------ reveal -------

let reveal: { kind: DockItem; at: number } | null = null;
const revealListeners = new Set<() => void>();

/** Briefly highlights a docked view, e.g. when its sidebar icon is clicked. */
export function revealDockedSurface(kind: DockItem) {
  reveal = { kind, at: Date.now() };
  for (const listener of revealListeners) listener();
}

export function useDockReveal() {
  return useSyncExternalStore(
    (listener) => {
      revealListeners.add(listener);
      return () => {
        revealListeners.delete(listener);
      };
    },
    () => reveal,
    () => null,
  );
}

// -------------------------------------------------------------- drag -------

export type DockDrag = {
  kind: DockItem;
  x: number;
  y: number;
  drop: DockDrop | null;
};

let drag: DockDrag | null = null;
const dragListeners = new Set<() => void>();
let suppressClick: { kind: DockItem; until: number } | null = null;

export function setDockDrag(next: DockDrag | null) {
  drag = next;
  for (const listener of dragListeners) listener();
}

export function useDockDrag(): DockDrag | null {
  return useSyncExternalStore(
    (listener) => {
      dragListeners.add(listener);
      return () => {
        dragListeners.delete(listener);
      };
    },
    () => drag,
    () => null,
  );
}

/** True right after `kind` was dragged, so that press does not also click. */
export function dockDragJustEnded(kind: DockItem): boolean {
  return (
    suppressClick?.kind === kind && performance.now() < suppressClick.until
  );
}

export function markDockDragEnded(kind: DockItem) {
  suppressClick = { kind, until: performance.now() + 400 };
}

/**
 * Lets a list that already reorders by dragging (Irgats, projects) also
 * dock an item: past the list, over the window, the drag becomes a dock
 * drag; back over the list it reorders again.
 */
export function dockReorderDrop(toItem: (id: string) => DockItem) {
  // Only the docks and the workspace answer; over the sidebar the list
  // keeps reordering.
  const over = (_id: string, event: PointerEvent): DockDrop | null =>
    dockDropFromPoint(event.clientX, event.clientY);
  return {
    onMove(id: string, event: PointerEvent) {
      const drop = over(id, event);
      setDockDrag(
        drop
          ? { kind: toItem(id), x: event.clientX, y: event.clientY, drop }
          : null,
      );
      return drop !== null;
    },
    onDrop(id: string, event: PointerEvent) {
      const drop = over(id, event);
      setDockDrag(null);
      if (!drop) return false;
      dockSurfaceNow(toItem(id), drop);
      return true;
    },
    onEnd() {
      setDockDrag(null);
    },
  };
}

/** Share of a column's width, from either edge, that drops beside it. */
const COLUMN_EDGE_SHARE = 0.22;

/** Where a view dragged to (x, y) would land, read from the drawn layout. */
export function dockDropFromPoint(x: number, y: number): DockDrop | null {
  const el = document.elementFromPoint(x, y);
  if (!el) return null;
  const columnEl = el.closest<HTMLElement>("[data-dock-column]");
  if (columnEl) {
    const columnId = columnEl.dataset.dockColumn!;
    const rect = columnEl.getBoundingClientRect();
    const edgeBand = Math.min(120, rect.width * COLUMN_EDGE_SHARE);
    if (x < rect.left + edgeBand)
      return { type: "column", columnId, edge: "left" };
    if (x > rect.right - edgeBand)
      return { type: "column", columnId, edge: "right" };
    const items = Array.from(
      columnEl.querySelectorAll<HTMLElement>("[data-dock-item]"),
    );
    let position = items.length;
    for (let i = 0; i < items.length; i += 1) {
      const box = items[i].getBoundingClientRect();
      if (y < box.top + box.height / 2) {
        position = i;
        break;
      }
    }
    return { type: "stack", columnId, position };
  }
  const center = el.closest<HTMLElement>("[data-dock-center]");
  if (center) {
    const rect = center.getBoundingClientRect();
    return {
      type: "side",
      side: x < rect.left + rect.width / 2 ? "left" : "right",
    };
  }
  return null;
}

/**
 * Whether a window-wide key handler of `kind`'s view should act on `event`.
 * On its own page the view owns the keyboard; docked, it only answers keys
 * pressed inside it, so Escape or Delete in the workspace stay there.
 */
export function viewOwnsKey(event: Event, kind: DockKind): boolean {
  if (!isDocked(getDockLayout(), kind)) return true;
  const target = event.target;
  if (!(target instanceof Element)) return false;
  return target.closest(`[data-dock-item="${kind}"]`) !== null;
}

/**
 * Like dockDropFromPoint, but only over docked columns: for drags whose
 * own targets (workspace panes) fill the middle.
 */
export function dockColumnDropFromPoint(x: number, y: number): DockDrop | null {
  const drop = dockDropFromPoint(x, y);
  return drop && drop.type !== "side" ? drop : null;
}
