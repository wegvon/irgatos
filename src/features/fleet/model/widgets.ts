import {
  habitSchedule,
  loadHabits,
  newHabit,
  QUIET_MARKER,
  updateHabits,
  type HabitSchedule,
} from "../../irgats/model/irgatHabits";

/**
 * A widget on the Home board: one number, a short list, a few sentences or a
 * small chart, kept current by an Irgat. Each widget has a habit on its Irgat
 * that looks the data up and rewrites the widget in place with
 * `app widgets.update`; it never posts to the chat unless the widget's alert
 * holds. The widget is data only: the app draws it, nothing the agent wrote runs.
 */
export type WidgetKind = "kpi" | "list" | "text" | "line" | "bars";
export const WIDGET_KINDS: readonly WidgetKind[] = ["kpi", "list", "text", "line", "bars"];

export type WidgetRow = { label: string; value?: string; status?: "ok" | "warn" };

export type Widget = {
  id: string;
  title: string;
  /** What to follow, in the user's words. */
  instructions: string;
  irgatId: string;
  /** The habit that keeps it current. */
  habitId?: string;
  kind: WidgetKind;
  /** When to tell the user in chat, in their words ("drops below 100"). */
  alert?: string;
  value?: string;
  change?: string;
  note?: string;
  items?: WidgetRow[];
  points?: number[];
  labels?: string[];
  text?: string;
  updatedAt?: number;
  createdAt: number;
};

const KEY = "irgat:widgets";
const CHANGED = "irgat:widgets-changed";
export const WIDGETS_MAX = 24;
const MAX_POINTS = 24;
const MAX_ROWS = 8;

function clip(value: unknown, max: number): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const text = String(value).replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function listWidgets(): Widget[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is Widget => !!entry && typeof entry.id === "string")
      : [];
  } catch {
    return [];
  }
}

function saveWidgets(widgets: readonly Widget[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(widgets.slice(0, WIDGETS_MAX)));
  } catch {
    return;
  }
  try {
    window.dispatchEvent(new Event(CHANGED));
  } catch {
    // No window.
  }
}

export function subscribeWidgets(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === KEY) listener();
  };
  window.addEventListener(CHANGED, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CHANGED, listener);
    window.removeEventListener("storage", onStorage);
  };
}

let snapshot: { raw: string | null; widgets: Widget[] } = { raw: null, widgets: [] };
/** A stable list for useSyncExternalStore. */
export function widgetsSnapshot(): Widget[] {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(KEY);
  } catch {
    raw = null;
  }
  if (raw !== snapshot.raw) snapshot = { raw, widgets: listWidgets() };
  return snapshot.widgets;
}

/** Finds a widget by id or by its title, any case. */
export function findWidget(ref: string): Widget | undefined {
  const wanted = ref.trim().toLowerCase();
  return listWidgets().find(
    (widget) => widget.id === ref || widget.title.toLowerCase() === wanted,
  );
}

/** The widget with what an agent sent, every field checked and clipped. */
export function applyWidgetUpdate(
  widget: Widget,
  input: Record<string, unknown>,
  now = Date.now(),
): Widget {
  const kind =
    typeof input.kind === "string" && (WIDGET_KINDS as readonly string[]).includes(input.kind)
      ? (input.kind as WidgetKind)
      : widget.kind;
  const next: Widget = { ...widget, kind, updatedAt: now };
  const set = <K extends keyof Widget>(key: K, value: Widget[K] | undefined) => {
    if (value === undefined) delete next[key];
    else next[key] = value;
  };
  if ("value" in input) set("value", clip(input.value, 24));
  if ("change" in input) set("change", clip(input.change, 24));
  if ("note" in input) set("note", clip(input.note, 140));
  if ("text" in input) set("text", clip(input.text, 600));
  if ("items" in input) {
    if (!Array.isArray(input.items)) throw new Error("items must be a list of {label, value, status}");
    set(
      "items",
      input.items.slice(0, MAX_ROWS).flatMap((row): WidgetRow[] => {
        const entry = (row ?? {}) as Record<string, unknown>;
        const label = clip(entry.label, 60);
        if (!label) return [];
        const value = clip(entry.value, 24);
        const status: WidgetRow["status"] =
          entry.status === "warn" ? "warn" : entry.status === "ok" ? "ok" : undefined;
        return [{ label, ...(value ? { value } : {}), ...(status ? { status } : {}) }];
      }),
    );
  }
  if ("points" in input) {
    if (!Array.isArray(input.points)) throw new Error("points must be a list of numbers");
    const points = input.points.map(Number).filter(Number.isFinite).slice(-MAX_POINTS);
    set("points", points.length ? points : undefined);
  }
  if ("labels" in input) {
    if (!Array.isArray(input.labels)) throw new Error("labels must be a list of short texts");
    const labels = input.labels.flatMap((label) => clip(label, 16) ?? []).slice(-MAX_POINTS);
    set("labels", labels.length ? labels : undefined);
  }
  return next;
}

export function updateWidget(ref: string, input: Record<string, unknown>, irgatId?: string): Widget {
  const widget = findWidget(ref);
  if (!widget) throw new Error(`No widget is called ${ref}: see widgets.list`);
  if (irgatId && widget.irgatId !== irgatId)
    throw new Error("That widget is another Irgat's to keep");
  const next = applyWidgetUpdate(widget, input);
  saveWidgets(listWidgets().map((entry) => (entry.id === widget.id ? next : entry)));
  return next;
}

/** What the widget's habit does on every run. */
export function widgetHabitInstructions(widget: Pick<Widget, "id" | "title" | "instructions" | "kind" | "alert">): string {
  const shape: Record<WidgetKind, string> = {
    kpi: '"value":"<the number, short>","change":"<+3% or -2 since yesterday>","note":"<one short sentence>"',
    list: '"items":[{"label":"...","value":"...","status":"ok|warn"}] (at most 8)',
    text: '"text":"<two or three plain sentences>"',
    line: '"points":[numbers, oldest first, at most 24],"labels":["short labels"],"value":"<latest>","note":"..."',
    bars: '"points":[numbers],"labels":["one per bar"],"note":"..."',
  };
  return `Keep the Home widget "${widget.title}" (id ${widget.id}) current. What to follow: ${widget.instructions}

Look it up with your tools now, then rewrite the widget with app widgets.update {"id":"${widget.id}",${shape[widget.kind]}}. Use plain words and the user's language.
${widget.alert ? `Tell the user in your chat only when this holds: ${widget.alert}. Otherwise` : "Never post to the chat about it:"} reply with exactly ${QUIET_MARKER}.`;
}

/** Adds a widget and the habit on its Irgat that keeps it current. */
export async function addWidget(
  draft: { title: string; instructions: string; irgatId: string; kind: WidgetKind; alert?: string; schedule: unknown },
  now = Date.now(),
): Promise<Widget> {
  if (listWidgets().length >= WIDGETS_MAX) throw new Error(`The board holds at most ${WIDGETS_MAX} widgets`);
  const title = clip(draft.title, 60);
  const instructions = clip(draft.instructions, 1_000);
  if (!title || !instructions) throw new Error("A widget needs a title and what to follow");
  if (findWidget(title)) throw new Error(`A widget called ${title} already exists`);
  const schedule: HabitSchedule = habitSchedule(draft.schedule);
  const widget: Widget = {
    id: crypto.randomUUID().slice(0, 8),
    title,
    instructions,
    irgatId: draft.irgatId,
    kind: draft.kind,
    ...(clip(draft.alert, 200) ? { alert: clip(draft.alert, 200) } : {}),
    createdAt: now,
  };
  const habit = await updateHabits(draft.irgatId, (habits) => {
    const created = newHabit(
      { name: `Widget: ${title}`, instructions: widgetHabitInstructions(widget), schedule },
      now,
    );
    // The first value comes now, not at the next scheduled time.
    const first = { ...created, runRequested: true };
    return { habits: [...habits, first], result: first };
  });
  const saved = { ...widget, habitId: habit.id };
  saveWidgets([...listWidgets(), saved]);
  return saved;
}

/** Removes the widget and the habit that kept it. */
export async function removeWidget(id: string): Promise<void> {
  const widget = listWidgets().find((entry) => entry.id === id);
  if (!widget) return;
  saveWidgets(listWidgets().filter((entry) => entry.id !== id));
  if (!widget.habitId) return;
  const habits = await loadHabits(widget.irgatId).catch(() => []);
  if (!habits.some((habit) => habit.id === widget.habitId)) return;
  await updateHabits(widget.irgatId, (list) => ({
    habits: list.filter((habit) => habit.id !== widget.habitId),
    result: undefined,
  }));
}
