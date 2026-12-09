import type { Habit, HabitOutcome, HabitRun } from "../../irgats/model/irgatHabits";
import type { IrgatTask } from "../../irgats/model/irgatTasks";

/**
 * The Morning Briefing on Fleet › Home: what the Irgats did while the user
 * was away, in one calm line, and only what still needs them below it. Pure,
 * so Home stays a view of what the app already keeps.
 */

/** Which Irgat a habit or task list belongs to. */
export type BriefingOwner = {
  irgatId: string;
  irgatName: string;
  irgatSessionId?: string;
  /** A paused Irgat runs nothing, so it is never "next". */
  paused?: boolean;
};

export type BriefingHabit = BriefingOwner & { habit: Habit };
export type BriefingTaskList = BriefingOwner & { tasks: readonly IrgatTask[] };

export type BriefingInput = {
  habits: readonly BriefingHabit[];
  tasks: readonly BriefingTaskList[];
  /** Approvals and questions sessions are waiting on, as Home counts them. */
  pendingRequests: number;
  /** The start of the window the briefing covers (the shift range). */
  from: number;
  now: number;
};

/** One habit run inside the window. */
export type BriefingRun = {
  irgatId: string;
  irgatName: string;
  irgatSessionId?: string;
  habitId: string;
  habitName: string;
  at: number;
  outcome: HabitOutcome;
  /** The report, or why it failed. */
  detail?: string;
};

export type BriefingNext = {
  kind: "habit" | "task";
  irgatName: string;
  title: string;
  at: number;
};

export type MorningBriefing = {
  /** Runs that found nothing worth saying, newest first. */
  quiet: BriefingRun[];
  /** Runs that told the user something, newest first. */
  posted: BriefingRun[];
  /** Habits whose latest run in the window failed, newest first. */
  failed: BriefingRun[];
  tasksDone: number;
  waitingUser: number;
  pendingRequests: number;
  /** Everything that needs the user: waiting tasks, requests, failed checks. */
  attention: number;
  next?: BriefingNext;
  /** The single scannable all-clear line. */
  summary: string;
};

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

/** A habit's runs, newest first; older files only kept the last outcome. */
function habitRuns(habit: Habit): HabitRun[] {
  if (habit.runs?.length) return habit.runs;
  return habit.lastRunAt != null && habit.lastOutcome
    ? [
        {
          at: habit.lastRunAt,
          durationMs: 0,
          outcome: habit.lastOutcome,
          ...(habit.lastError ? { error: habit.lastError } : {}),
        },
      ]
    : [];
}

function runOf(owner: BriefingHabit, run: HabitRun): BriefingRun {
  const detail = run.outcome === "failed" ? run.error : run.report;
  return {
    irgatId: owner.irgatId,
    irgatName: owner.irgatName,
    ...(owner.irgatSessionId ? { irgatSessionId: owner.irgatSessionId } : {}),
    habitId: owner.habit.id,
    habitName: owner.habit.name,
    at: run.at,
    outcome: run.outcome,
    ...(detail ? { detail } : {}),
  };
}

const newestFirst = (a: BriefingRun, b: BriefingRun) => b.at - a.at;

function inWindow(at: number, from: number, now: number) {
  return Number.isFinite(at) && at >= from && at <= now;
}

/** Whichever enabled habit or timed task wakes soonest. */
function nextUp(input: BriefingInput): BriefingNext | undefined {
  const { now } = input;
  const candidates: BriefingNext[] = [];
  for (const { habit, irgatName, paused } of input.habits) {
    if (paused || !habit.enabled || habit.finishedAt != null) continue;
    if (habit.schedule.scheduleKind === "event" || !(habit.nextRunAt > now)) continue;
    candidates.push({ kind: "habit", irgatName, title: habit.name, at: habit.nextRunAt });
  }
  for (const { tasks, irgatName, paused } of input.tasks) {
    if (paused) continue;
    for (const task of tasks) {
      if (task.status !== "waiting_time" || !task.wakeAt) continue;
      const at = Date.parse(task.wakeAt);
      if (at > now) candidates.push({ kind: "task", irgatName, title: task.title, at });
    }
  }
  return candidates.sort((a, b) => a.at - b.at)[0];
}

export function buildMorningBriefing(input: BriefingInput): MorningBriefing {
  const { from, now } = input;
  const quiet: BriefingRun[] = [];
  const posted: BriefingRun[] = [];
  const failed: BriefingRun[] = [];
  for (const owner of input.habits) {
    const runs = habitRuns(owner.habit).filter((run) => inWindow(run.at, from, now));
    for (const run of runs) {
      if (run.outcome === "quiet") quiet.push(runOf(owner, run));
      else if (run.outcome === "posted") posted.push(runOf(owner, run));
    }
    // A check that failed and then ran fine again needs nobody.
    const latest = runs.filter((run) => run.outcome !== "skipped").sort((a, b) => b.at - a.at)[0];
    if (latest?.outcome === "failed") failed.push(runOf(owner, latest));
  }
  quiet.sort(newestFirst);
  posted.sort(newestFirst);
  failed.sort(newestFirst);

  let tasksDone = 0;
  let waitingUser = 0;
  for (const { tasks } of input.tasks) {
    for (const task of tasks) {
      if (task.status === "waiting_user") waitingUser++;
      else if (task.status === "done" && inWindow(Date.parse(task.doneAt ?? task.updatedAt), from, now))
        tasksDone++;
    }
  }

  const pendingRequests = Math.max(0, input.pendingRequests);
  const attention = waitingUser + pendingRequests + failed.length;
  const parts = [
    quiet.length ? `${plural(quiet.length, "routine check", "routine checks")} quiet` : "",
    posted.length ? `${plural(posted.length, "report", "reports")} posted` : "",
    tasksDone ? `${plural(tasksDone, "task", "tasks")} done` : "",
  ].filter(Boolean);
  const summary = parts.length
    ? parts.join(" · ")
    : attention
      ? "No routine checks ran"
      : "All quiet overnight";
  const next = nextUp(input);
  return {
    quiet,
    posted,
    failed,
    tasksDone,
    waitingUser,
    pendingRequests,
    attention,
    ...(next ? { next } : {}),
    summary,
  };
}

/** The attention row: only the kinds that are there, in a fixed order. */
export function attentionLine(briefing: MorningBriefing): string {
  return [
    briefing.waitingUser
      ? `${plural(briefing.waitingUser, "task waits", "tasks wait")} on you`
      : "",
    briefing.pendingRequests
      ? plural(briefing.pendingRequests, "approval or question", "approvals or questions")
      : "",
    briefing.failed.length
      ? `${plural(briefing.failed.length, "check", "checks")} failed`
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
