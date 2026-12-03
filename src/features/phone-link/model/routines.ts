/**
 * An Irgat's habits as the iPhone app's routines. The app edits a schedule as a form
 * (`RoutineScheduleDraft`: hourly, daily, weekdays, weekly or once) and asks the
 * computer to describe it; habits keep the same five kinds, so a form maps onto a
 * habit schedule and back. Habits started by board events show, and can be paused or
 * run, but their schedule stays as it is.
 */
import {
  addHabit,
  checkHabitsNow,
  habitRunningSince,
  habitSchedule,
  loadHabits,
  updateHabits,
  habitScheduleLabel,
  nextHabitRunAt,
  type Habit,
  type HabitDraft,
  type HabitSchedule,
} from "../../irgats/model/irgatHabits";
import { PhoneApiError } from "./errors";

export type RoutineTrigger = {
  type: "cron" | "once" | "event";
  expression?: string;
  timeZone?: string;
  at?: number;
  source?: string;
  event?: string;
};

/** The app's schedule form (`RoutineScheduleDraft`). */
export type RoutineDraft = {
  kind: string;
  amount: string;
  unit: number;
  calendarStyle: string;
  weekday: number;
  selectedDays: number[];
  monthDay: number;
  minuteStep: number;
  hour: number;
  minute: number;
  at: number;
  expression: string;
  zone: string;
  original: RoutineTrigger[];
};

/** What Irgatos does with habits; the app's own functions, or a fake in tests. */
export type HabitStore = {
  load(irgatId: string): Promise<Habit[]>;
  /** Changes the Irgat's habits, retrying over a concurrent save. */
  update<T>(irgatId: string, change: (habits: Habit[]) => { habits: Habit[]; result: T }): Promise<T>;
  add(irgatId: string, draft: HabitDraft): Promise<Habit>;
  /** run, pause, resume, stop… as the habit's card does. */
  command(irgatId: string, habitId: string, command: string): Promise<void>;
  runningSince(habitId: string): number | undefined;
};

const pad = (n: number) => String(n).padStart(2, "0");

function localZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function timeParts(time: string): { hour: number; minute: number } {
  const [h, m] = time.split(":").map(Number);
  return { hour: h || 0, minute: m || 0 };
}

/** Local midnight-based time of a once habit, in ms. */
function onceAt(schedule: HabitSchedule): number {
  const [y, mo, d] = (schedule.date ?? "").split("-").map(Number);
  const { hour, minute } = timeParts(schedule.time);
  return new Date(y, (mo || 1) - 1, d || 1, hour, minute).getTime();
}

export function habitTriggers(schedule: HabitSchedule, zone = localZone()): RoutineTrigger[] {
  const { hour, minute } = timeParts(schedule.time);
  const cron = (expression: string): RoutineTrigger[] => [{ type: "cron", expression, timeZone: zone }];
  switch (schedule.scheduleKind) {
    case "hourly":
      return cron(`${schedule.minute} * * * *`);
    case "daily":
      return cron(`${minute} ${hour} * * *`);
    case "weekdays":
      return cron(`${minute} ${hour} * * 1-5`);
    case "weekly":
      return cron(`${minute} ${hour} * * ${schedule.dayOfWeek}`);
    case "once":
      return [{ type: "once", at: onceAt(schedule) }];
    case "event":
      return [{ type: "event", source: "irgatos", event: (schedule.events ?? []).join(",") }];
  }
}

const BLANK: RoutineDraft = {
  kind: "cron",
  amount: "1",
  unit: 3600,
  calendarStyle: "daily",
  weekday: 1,
  selectedDays: [],
  monthDay: 1,
  minuteStep: 15,
  hour: 9,
  minute: 0,
  at: 0,
  expression: "",
  zone: "",
  original: [],
};

/** The form for a habit's schedule. */
export function draftOf(schedule: HabitSchedule, zone = localZone(), now = Date.now()): RoutineDraft {
  const original = habitTriggers(schedule, zone);
  const { hour, minute } = timeParts(schedule.time);
  const base = { ...BLANK, zone, original, hour, minute, at: now + 3_600_000 };
  switch (schedule.scheduleKind) {
    case "hourly":
      return { ...base, calendarStyle: "hourly", minute: schedule.minute, expression: original[0].expression! };
    case "daily":
    case "weekdays":
      return { ...base, calendarStyle: schedule.scheduleKind, expression: original[0].expression! };
    case "weekly":
      return { ...base, calendarStyle: "weekly", weekday: schedule.dayOfWeek, expression: original[0].expression! };
    case "once":
      return { ...base, kind: "once", at: onceAt(schedule) };
    case "event":
      // The app has no form for these: it keeps the trigger as it is.
      return { ...base, kind: "keep" };
  }
}

/** A habit schedule from the cron this module writes; undefined for any other. */
function scheduleOfCron(expression: string): Record<string, unknown> | undefined {
  const [minute, hour, day, month, weekday] = expression.trim().split(/\s+/);
  if (day !== "*" || month !== "*") return undefined;
  const m = Number(minute);
  if (!Number.isInteger(m)) return undefined;
  if (hour === "*" && weekday === "*") return { kind: "hourly", minute: m };
  const h = Number(hour);
  if (!Number.isInteger(h)) return undefined;
  const time = `${pad(h)}:${pad(m)}`;
  if (weekday === "*") return { kind: "daily", time };
  if (weekday === "1-5") return { kind: "weekdays", time };
  const dow = Number(weekday);
  return Number.isInteger(dow) ? { kind: "weekly", time, dayOfWeek: dow } : undefined;
}

/** The schedule a form describes. `current` stands for "keep". */
export function scheduleOfDraft(draft: Partial<RoutineDraft>, current?: HabitSchedule): HabitSchedule {
  const kind = draft.kind ?? "cron";
  if (kind === "keep") {
    if (!current) throw new PhoneApiError(400, "Pick when it should run.");
    return current;
  }
  const hour = draft.hour ?? 9;
  const minute = draft.minute ?? 0;
  const time = `${pad(hour)}:${pad(minute)}`;
  if (kind === "once") {
    const at = new Date(draft.at ?? Date.now());
    const date = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
    return habitSchedule({ kind: "once", date, time: `${pad(at.getHours())}:${pad(at.getMinutes())}` });
  }
  if (kind !== "cron") throw new PhoneApiError(400, "Habits run on a schedule: hourly, daily, weekdays, weekly or once.");
  switch (draft.calendarStyle) {
    case "hourly":
      return habitSchedule({ kind: "hourly", minute });
    case "daily":
    case "weekdays":
      return habitSchedule({ kind: draft.calendarStyle, time });
    case "weekly":
      return habitSchedule({ kind: "weekly", time, dayOfWeek: draft.weekday ?? 1 });
    case "custom": {
      const parsed = draft.expression ? scheduleOfCron(draft.expression) : undefined;
      if (parsed) return habitSchedule(parsed);
      throw new PhoneApiError(400, "A habit can't use this schedule. Pick hourly, daily, weekdays or weekly.");
    }
    default:
      throw new PhoneApiError(400, "A habit can't use this schedule. Pick hourly, daily, weekdays or weekly.");
  }
}

/** A schedule from triggers the app sends back (the ones this module wrote). */
export function scheduleOfTriggers(triggers: RoutineTrigger[]): HabitSchedule | undefined {
  const first = triggers[0];
  if (!first) return undefined;
  if (first.type === "once" && typeof first.at === "number") return scheduleOfDraft({ kind: "once", at: first.at });
  if (first.type === "cron" && first.expression) {
    const parsed = scheduleOfCron(first.expression);
    return parsed ? habitSchedule(parsed) : undefined;
  }
  if (first.type === "event" && first.event)
    return habitSchedule({ kind: "event", events: first.event.split(",") });
  return undefined;
}

/** `routineSchedule`: the form described, as the editor shows it before saving. */
export function schedulePreview(body: Record<string, unknown>, now = Date.now()) {
  const zone = localZone();
  const schedule = body.draft
    ? scheduleOfDraft(body.draft as Partial<RoutineDraft>, scheduleOfTriggers(((body.draft as RoutineDraft).original ?? [])))
    : scheduleOfTriggers((body.triggers as RoutineTrigger[] | undefined) ?? []);
  if (!schedule) throw new PhoneApiError(400, "A habit can't use this schedule. Pick hourly, daily, weekdays or weekly.");
  return {
    draft: draftOf(schedule, zone, now),
    triggers: habitTriggers(schedule, zone),
    summary: habitScheduleLabel(schedule),
    nextRunAt: schedule.scheduleKind === "event" ? null : nextHabitRunAt(schedule, now),
    warning: null,
  };
}

const RUN_STATUS: Record<string, string> = {
  posted: "completed",
  quiet: "completed",
  skipped: "skipped",
  failed: "failed",
};

export function routineOf(habit: Habit, botId: string, zone = localZone()) {
  return {
    id: habit.id,
    botId,
    name: habit.name,
    instruction: habit.instructions,
    triggers: habitTriggers(habit.schedule, zone),
    enabled: habit.enabled && !habit.finishedAt,
    createdAt: habit.createdAt,
    updatedAt: habit.lastRunAt ?? habit.createdAt,
    triggerDescriptions: [habitScheduleLabel(habit.schedule)],
    ...(habit.enabled && !habit.finishedAt && habit.schedule.scheduleKind !== "event" ? { nextRunAt: habit.nextRunAt } : {}),
    ...(habit.lastError ? { lastError: habit.lastError } : {}),
  };
}

export function runsOf(habit: Habit, botId: string, runningSince: number | undefined) {
  const runs = (habit.runs ?? []).map((run) => ({
    id: `${habit.id}-${run.at}`,
    routineId: habit.id,
    botId,
    status: RUN_STATUS[run.outcome] ?? "completed",
    createdAt: run.at,
    finishedAt: run.at + run.durationMs,
    ...(run.error || run.reason || run.report ? { detail: run.error ?? run.reason ?? run.report } : {}),
  }));
  if (runningSince) runs.unshift({ id: `${habit.id}-${runningSince}`, routineId: habit.id, botId, status: "running", createdAt: runningSince, finishedAt: undefined as never });
  else if (habit.approval?.state === "pending")
    runs.unshift({ id: `${habit.id}-approval`, routineId: habit.id, botId, status: "pending", createdAt: habit.approval.requestedAt, finishedAt: undefined as never, detail: "Waiting for your approval on the Mac" });
  return runs;
}

/** The routine methods for one Irgat's bot. */
export class PhoneRoutines {
  constructor(private readonly store: HabitStore) {}

  async list(irgatId: string, botId: string) {
    const habits = await this.store.load(irgatId);
    return {
      routines: habits.map((habit) => routineOf(habit, botId)),
      runs: habits
        .flatMap((habit) => runsOf(habit, botId, this.store.runningSince(habit.id)))
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 50),
      followUps: [],
    };
  }

  async save(irgatId: string, botId: string, body: Record<string, unknown>) {
    const name = String(body.name ?? "").trim().slice(0, 120);
    const instructions = String(body.instruction ?? "").trim();
    if (!name) throw new PhoneApiError(400, "Give it a name.");
    if (!instructions) throw new PhoneApiError(400, "Say what it should do.");
    const id = typeof body.id === "string" && body.id ? body.id : undefined;
    const draft = (body.schedule ?? {}) as Partial<RoutineDraft>;
    if (!id) {
      const habit = await this.store.add(irgatId, { name, instructions, schedule: scheduleOfDraft(draft) });
      return { routine: routineOf(habit, botId) };
    }
    const saved = await this.store.update(irgatId, (habits) => {
      const current = habits.find((habit) => habit.id === id);
      if (!current) throw new PhoneApiError(404, "That habit no longer exists.");
      const schedule = scheduleOfDraft(draft, current.schedule);
      const moved = JSON.stringify(schedule) !== JSON.stringify(current.schedule);
      const next: Habit = {
        ...current,
        name,
        instructions,
        schedule,
        ...(moved ? { nextRunAt: nextHabitRunAt(schedule, Date.now()) } : {}),
      };
      return { habits: habits.map((habit) => (habit.id === id ? next : habit)), result: next };
    });
    return { routine: routineOf(saved, botId) };
  }

  async remove(irgatId: string, id: string) {
    await this.store.update(irgatId, (habits) => ({ habits: habits.filter((habit) => habit.id !== id), result: undefined }));
    return {};
  }

  async setEnabled(irgatId: string, id: string, enabled: boolean) {
    await this.store.command(irgatId, id, enabled ? "resume" : "pause");
    return {};
  }

  async run(irgatId: string, id: string) {
    await this.store.command(irgatId, id, "run");
    return {};
  }
}

/** The app's own habit functions; `command` goes through browser access's `irgatHabit`. */
export function appHabitStore(
  command: (irgatId: string, habitId: string, command: string) => Promise<unknown>,
): HabitStore {
  return {
    load: loadHabits,
    // The scheduler looks again at once, as after an edit in the panel.
    update: async (irgatId, change) => {
      const result = await updateHabits(irgatId, change);
      checkHabitsNow();
      return result;
    },
    add: async (irgatId, draft) => {
      const habit = await addHabit(irgatId, draft);
      checkHabitsNow();
      return habit;
    },
    runningSince: habitRunningSince,
    command: async (irgatId, habitId, name) => {
      await command(irgatId, habitId, name);
    },
  };
}
