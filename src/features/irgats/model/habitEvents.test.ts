import { beforeEach, expect, it, vi } from "vitest";
import type { KanbanBoard, KanbanCard } from "../../kanban/model/kanban";
import {
  boardEvents,
  boardState,
  EVENT_RUNS_PER_HOUR,
  eventsForIrgat,
  fireHabitEvents,
  habitForEvents,
  habitWantsEvent,
  resetEventLimits,
  type AppEvent,
} from "./habitEvents";
import {
  afterRun,
  habitSchedule,
  habitScheduleLabel,
  HABIT_NEVER_DUE,
  newHabit,
  nextHabitRunAt,
  parseHabits,
  serializeHabits,
  type Habit,
} from "./irgatHabits";

vi.stubGlobal("crypto", { randomUUID: () => `id-${Math.random()}` });

function card(id: string, title: string, status?: KanbanCard["session"]): KanbanCard {
  return {
    id,
    columnId: "",
    title,
    notes: "",
    labels: [],
    createdAt: 0,
    updatedAt: 0,
    ...(status !== undefined ? { session: status } : {}),
  };
}

function board(columns: Record<string, KanbanCard[]>): KanbanBoard {
  return {
    id: "b",
    project: "/code/site",
    createdAt: 0,
    columns: Object.entries(columns).map(([title, cards]) => ({
      id: title.toLowerCase(),
      title,
      cards,
      createdAt: 0,
      updatedAt: 0,
    })),
  };
}

const session = (status: "running" | "finished" | "failed") => ({
  id: "s",
  status,
  saved: true,
});

function eventHabit(events: string[], match?: string): Habit {
  return newHabit(
    {
      name: "Tell me",
      instructions: "Say what happened",
      schedule: habitSchedule({ kind: "event", events, ...(match ? { match } : {}) }),
    },
    0,
  );
}

beforeEach(() => resetEventLimits());

it("reads what happened off two looks at a board", () => {
  const first = board({ Backlog: [card("a", "Fix links")], "In progress": [card("b", "Deploy", session("running"))], Done: [] });
  expect(boardEvents(undefined, first, 1)).toEqual([]);
  const second = board({
    Backlog: [card("c", "Write post")],
    "In progress": [],
    Done: [card("a", "Fix links"), card("b", "Deploy", session("finished"))],
  });
  const kinds = boardEvents(boardState(first), second, 2).map((event) => `${event.kind}:${event.cardId}`);
  expect(kinds.sort()).toEqual(["card_added:c", "card_done:a", "card_done:b", "work_finished:b"]);
  const third = board({ Backlog: [card("c", "Write post", session("failed"))], "In progress": [], Done: [] });
  expect(boardEvents(boardState(second), third, 3).map((event) => event.kind)).toEqual(["work_failed"]);
  // Nothing new, nothing happened.
  expect(boardEvents(boardState(third), third, 4)).toEqual([]);
});

it("keeps event habits off the clock and checks what they ask for", () => {
  const habit = eventHabit(["card_done", "work_failed"], "site");
  expect(habit.schedule).toMatchObject({ scheduleKind: "event", events: ["card_done", "work_failed"], match: "site" });
  expect(habit.nextRunAt).toBe(HABIT_NEVER_DUE);
  expect(nextHabitRunAt(habit.schedule, Date.now())).toBe(HABIT_NEVER_DUE);
  expect(habitScheduleLabel(habit.schedule)).toBe("When a card is done or an agent fails · “site”");
  expect(parseHabits(serializeHabits([habit]))[0].schedule).toEqual(habit.schedule);
  expect(() => habitSchedule({ kind: "event", events: [] })).toThrow("schedule.events");
  expect(() => habitSchedule({ kind: "event", events: ["mail"] })).toThrow("schedule.events");
  expect(() => habitSchedule({ kind: "event", events: ["card_done"], time: "09:00" })).toThrow("Unknown");
});

const done = (title: string, project = "/code/site"): AppEvent => ({
  kind: "card_done",
  at: 10,
  project,
  cardId: title,
  title,
  column: "Done",
});

it("starts a habit only for the events and cards it wants, gathering a burst", () => {
  const habit = eventHabit(["card_done"], "deploy");
  expect(habitWantsEvent(habit, done("Fix links"))).toBe(false);
  expect(habitWantsEvent(habit, done("Deploy the site"))).toBe(true);
  expect(habitWantsEvent(habit, done("Anything", "/code/deploy-tools"))).toBe(true);
  expect(habitWantsEvent({ ...habit, enabled: false }, done("Deploy"))).toBe(false);
  const scheduled = newHabit({ name: "x", instructions: "y", schedule: habitSchedule({ kind: "daily", time: "09:00" }) }, 0);
  expect(habitWantsEvent(scheduled, done("Deploy"))).toBe(false);

  const first = habitForEvents(habit, [done("Deploy one")])!;
  expect(first).toMatchObject({ runRequested: true, trigger: { source: "event" } });
  expect(first.trigger?.payload).toContain('Card done: "Deploy one"');
  const both = habitForEvents(first, [done("Deploy two"), done("Unrelated")])!;
  expect(both.trigger?.payload).toContain("Deploy one");
  expect(both.trigger?.payload).toContain("Deploy two");
  expect(both.trigger?.payload).not.toContain("Unrelated");
});

const irgat = { id: "irgat", projects: ["/code/site", "/code/deploy-tools"] };

it("fires across Irgats and stops a habit that keeps being set off", async () => {
  let stored: Habit[] = [eventHabit(["card_done"])];
  const deps = {
    loadHabits: vi.fn(async () => stored),
    updateHabits: vi.fn(async <T>(_id: string, change: (habits: Habit[]) => { habits: Habit[]; result: T }) => {
      const { habits, result } = change(stored);
      stored = habits;
      return result;
    }),
    checkHabitsNow: vi.fn(),
    now: () => 1_000,
  };
  expect(await fireHabitEvents([], [irgat], deps)).toBe(0);
  for (let run = 0; run < EVENT_RUNS_PER_HOUR; run++) {
    expect(await fireHabitEvents([done(`Job ${run}`)], [irgat], deps)).toBe(1);
    // The scheduler picks the run up and clears the request.
    stored = stored.map(({ runRequested: _, trigger: __, ...habit }) => habit);
  }
  expect(await fireHabitEvents([done("One too many")], [irgat], deps)).toBe(0);
  expect(deps.checkHabitsNow).toHaveBeenCalledTimes(EVENT_RUNS_PER_HOUR);
});

it("keeps events that arrive while a run works for the next run", () => {
  const habit = eventHabit(["card_done"]);
  const during = habitForEvents(habit, [{ ...done("Late"), at: 500 }])!;
  const ended = afterRun(during, 900, { kind: "quiet", startedAt: 100 });
  expect(ended).toMatchObject({ runRequested: true, trigger: { source: "event" } });
  expect(ended.trigger?.payload).toContain("Late");
  // The events the run itself was started for are used up.
  const before = habitForEvents(habit, [{ ...done("Early"), at: 50 }])!;
  const used = afterRun(before, 900, { kind: "quiet", startedAt: 100 });
  expect(used.runRequested).toBeUndefined();
  expect(used.trigger).toBeUndefined();
});

it("tells an Irgat only about its own projects", async () => {
  const elsewhere = done("Security Findings Triage", "/code/subnetpanel");
  expect(eventsForIrgat(irgat, [elsewhere, done("Deploy")])).toEqual([done("Deploy")]);
  expect(eventsForIrgat({ id: "x", projects: ["/code/site/"] }, [done("Deploy")])).toHaveLength(1);
  let stored: Habit[] = [eventHabit(["card_done"])];
  const deps = {
    loadHabits: vi.fn(async () => stored),
    updateHabits: vi.fn(async <T>(_id: string, change: (habits: Habit[]) => { habits: Habit[]; result: T }) => {
      const { habits, result } = change(stored);
      stored = habits;
      return result;
    }),
    checkHabitsNow: vi.fn(),
    now: () => 1_000,
  };
  expect(await fireHabitEvents([elsewhere], [irgat], deps)).toBe(0);
  expect(deps.loadHabits).not.toHaveBeenCalled();
  expect(await fireHabitEvents([elsewhere, done("Deploy")], [irgat], deps)).toBe(1);
  expect(stored[0].trigger?.payload).toContain("Deploy");
  expect(stored[0].trigger?.payload).not.toContain("subnetpanel");
});
