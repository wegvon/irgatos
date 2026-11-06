import { projectKey, projectName } from "../../../shared/lib/paths";
import type { KanbanBoard, StoredSessionStatus } from "../../kanban/model/kanban";
import { doneColumn } from "../../kanban/model/kanbanAgent";
import { triggerHabit } from "./habitGuards";
import {
  checkHabitsNow,
  HABIT_TRIGGER_PAYLOAD_MAX,
  loadHabits,
  updateHabits,
  type Habit,
  type HabitEventKind,
} from "./irgatHabits";

/**
 * Habits that run when something happens, rather than on a clock. The board
 * is where all work across projects is filed, so what happens is read off
 * it: a card added, a card reaching Done, the agent on a card finishing or
 * failing. Comparing each board with how it looked before catches a change
 * whoever made it: the user, an Irgat, or a session the board follows.
 */

/** What the board said about one card, for the next comparison. */
export type CardState = {
  title: string;
  columnId: string;
  done: boolean;
  status?: StoredSessionStatus | null;
};

export type BoardState = Map<string, CardState>;

/** One thing that happened, as an event habit is told about it. */
export type AppEvent = {
  kind: HabitEventKind;
  at: number;
  project: string;
  cardId: string;
  title: string;
  column: string;
};

export function boardState(board: KanbanBoard): BoardState {
  const done = doneColumn(board);
  const state: BoardState = new Map();
  for (const column of board.columns)
    for (const card of column.cards)
      state.set(card.id, {
        title: card.title,
        columnId: column.id,
        done: column.id === done?.id,
        status: card.session?.status ?? null,
      });
  return state;
}

/**
 * What changed between two looks at the same board. With no earlier look
 * there is nothing to compare, so nothing happened.
 */
export function boardEvents(
  before: BoardState | undefined,
  board: KanbanBoard,
  at: number,
): AppEvent[] {
  if (!before) return [];
  const after = boardState(board);
  const columnTitle = new Map(board.columns.map((column) => [column.id, column.title]));
  const events: AppEvent[] = [];
  for (const [cardId, card] of after) {
    const was = before.get(cardId);
    const base = {
      at,
      project: board.project,
      cardId,
      title: card.title,
      column: columnTitle.get(card.columnId) ?? "",
    };
    if (!was) {
      events.push({ ...base, kind: "card_added" });
      // A card filed straight into Done counts as done too.
      if (card.done) events.push({ ...base, kind: "card_done" });
    } else if (card.done && !was.done) events.push({ ...base, kind: "card_done" });
    if (card.status !== (was?.status ?? null)) {
      if (card.status === "finished") events.push({ ...base, kind: "work_finished" });
      if (card.status === "failed") events.push({ ...base, kind: "work_failed" });
    }
  }
  return events;
}

/** Whether this habit runs on this event. */
export function habitWantsEvent(habit: Habit, event: AppEvent): boolean {
  const schedule = habit.schedule;
  if (!habit.enabled || schedule.scheduleKind !== "event") return false;
  if (!schedule.events?.includes(event.kind)) return false;
  const match = schedule.match?.trim().toLowerCase();
  if (!match) return true;
  return [event.title, projectName(event.project), event.project].some((text) =>
    text.toLowerCase().includes(match),
  );
}

const EVENT_WORDS: Record<HabitEventKind, string> = {
  card_added: "Card added",
  card_done: "Card done",
  work_finished: "Agent finished",
  work_failed: "Agent failed",
};

/** One line the habit's run reads about the event. */
export function eventLine(event: AppEvent): string {
  const title = event.title.replace(/\s+/g, " ").trim().slice(0, 200);
  return `${EVENT_WORDS[event.kind]}: "${title}" in ${projectName(event.project)} (${event.project}), now in ${event.column || "its column"}; card ${event.cardId}, ${new Date(event.at).toLocaleString()}.`;
}

/** At most this many event runs per habit an hour, so habits cannot chase each other. */
export const EVENT_RUNS_PER_HOUR = 6;
const HOUR_MS = 60 * 60 * 1000;

/**
 * Requests a run of the habit for these events. Events that arrive while a
 * run is already requested join it, so a burst of cards makes one run that
 * hears about all of them. Returns the habit unchanged when it is not wanted.
 */
export function habitForEvents(
  habit: Habit,
  events: readonly AppEvent[],
): Habit | undefined {
  const wanted = events.filter((event) => habitWantsEvent(habit, event));
  if (!wanted.length) return undefined;
  const lines = wanted.map(eventLine);
  const pending =
    habit.runRequested && habit.trigger?.source === "event" ? habit.trigger.payload : undefined;
  const payload = [pending, ...lines]
    .filter(Boolean)
    .join("\n")
    .slice(-HABIT_TRIGGER_PAYLOAD_MAX);
  return triggerHabit(habit, {
    source: "event",
    at: wanted[wanted.length - 1].at,
    payload,
  });
}

/** Event runs started per habit, newest last, for the hourly limit. */
const started = new Map<string, number[]>();

function underLimit(habitId: string, now: number): boolean {
  const recent = (started.get(habitId) ?? []).filter((at) => now - at < HOUR_MS);
  started.set(habitId, recent);
  return recent.length < EVENT_RUNS_PER_HOUR;
}

/** Forget the limit's counts; for tests. */
export function resetEventLimits(): void {
  started.clear();
}

type Deps = {
  loadHabits: typeof loadHabits;
  updateHabits: typeof updateHabits;
  checkHabitsNow: typeof checkHabitsNow;
  now: () => number;
};

/** An Irgat as the events see it: who it is and the projects it works on. */
export type EventIrgat = { id: string; projects: readonly string[] };

/**
 * The events on the Irgat's own projects. An Irgat hears only about work it
 * has been given; one that heard about every board would be woken by work
 * it cannot even read.
 */
export function eventsForIrgat(
  irgat: EventIrgat,
  events: readonly AppEvent[],
): AppEvent[] {
  const own = new Set(irgat.projects.map(projectKey));
  return events.filter((event) => own.has(projectKey(event.project)));
}

/**
 * Starts the event habits these events concern, across the given Irgats,
 * each told only about its own projects. Returns how many habits were asked
 * to run.
 */
export async function fireHabitEvents(
  allEvents: readonly AppEvent[],
  irgats: readonly EventIrgat[],
  deps: Deps = { loadHabits, updateHabits, checkHabitsNow, now: Date.now },
): Promise<number> {
  if (!allEvents.length) return 0;
  let fired = 0;
  for (const irgat of irgats) {
    const irgatId = irgat.id;
    const events = eventsForIrgat(irgat, allEvents);
    if (!events.length) continue;
    const habits = await deps.loadHabits(irgatId).catch(() => [] as Habit[]);
    if (!habits.some((habit) => events.some((event) => habitWantsEvent(habit, event))))
      continue;
    const now = deps.now();
    fired += await deps.updateHabits(irgatId, (current) => {
      let count = 0;
      const next = current.map((habit) => {
        const joining = habit.runRequested && habit.trigger?.source === "event";
        if (!joining && !underLimit(habit.id, now)) return habit;
        const triggered = habitForEvents(habit, events);
        if (!triggered) return habit;
        if (!joining) started.set(habit.id, [...(started.get(habit.id) ?? []), now]);
        count += 1;
        return triggered;
      });
      return { habits: count ? next : current, result: count };
    });
  }
  if (fired) deps.checkHabitsNow();
  return fired;
}
