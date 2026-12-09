import { redactSecrets } from "./irgatMemory";

/**
 * The Irgat's task ledger, tasks.json in its folder: multi-step work it is in
 * the middle of, follow-ups due at a time ("check the SSL renewal in two
 * hours"), work waiting on a session it started, and decisions waiting on the
 * user. It outlives the conversation and app restarts, so nothing it promised
 * is forgotten; the scheduler (useIrgatTasks) wakes it when a wait is over.
 */
export const TASK_STATUSES = [
  "active",
  "waiting_time",
  "waiting_user",
  "waiting_session",
  "done",
  "failed",
  "cancelled",
] as const;
export type IrgatTaskStatus = (typeof TASK_STATUSES)[number];

/** Still on the Irgat's plate: everything but done, failed and cancelled. */
export const OPEN_TASK_STATUSES: readonly IrgatTaskStatus[] = [
  "active",
  "waiting_time",
  "waiting_user",
  "waiting_session",
];

export const TASK_PRIORITIES = ["low", "normal", "high", "urgent"] as const;
export type IrgatTaskPriority = (typeof TASK_PRIORITIES)[number];

export type IrgatTask = {
  id: string;
  /** Short plain-language title. */
  title: string;
  status: IrgatTaskStatus;
  priority: IrgatTaskPriority;
  /** What it is about: a server, project, ticket. */
  target?: string;
  /** The concrete next action once it is woken. */
  nextStep?: string;
  /** The latest progress or finding. */
  lastNote?: string;
  /** ISO-8601 UTC, for `waiting_time`. */
  wakeAt?: string;
  /** For `waiting_session`: the session whose end wakes it. */
  waitingOnSessionId?: string;
  /** The Irgat chat where the task was opened, so Fleet's Open chat lands back there. */
  sourceSessionId?: string;
  /** Wake-ups since the Irgat last moved the task on itself. */
  wakeAttempts?: number;
  lastWakeAt?: string;
  createdAt: string;
  updatedAt: string;
  doneAt?: string;
};

export const TASKS_FILE = "tasks.json" as const;
/** The ledger keeps this many tasks; the oldest closed ones go first. */
export const TASKS_MAX = 100;
export const TASK_TITLE_MAX = 160;
export const TASK_TARGET_MAX = 200;
export const TASK_STEP_MAX = 1_000;
export const TASK_NOTE_MAX = 2_000;
const TASK_SESSION_ID_MAX = 128;
/** A wake-up at most this far ahead; anything later is a typo. */
export const TASK_WAKE_MAX_AHEAD_MS = 366 * 24 * 60 * 60_000;
/** At least this long between two wake-ups of the same task. */
export const TASK_WAKE_COOLDOWN_MS = 5 * 60_000;
/**
 * Wake-ups without the Irgat moving the task on (a new wakeAt, session or
 * status) before it is handed to the user instead of looping.
 */
export const TASK_WAKE_ATTEMPTS_MAX = 5;
/** What the turn carries of the ledger, whichever cuts first. */
export const OPEN_TASKS_PROMPT_MAX = 20;
export const OPEN_TASKS_PROMPT_BYTES = 4 * 1024;

export const TASK_STATUS_LABEL: Record<IrgatTaskStatus, string> = {
  active: "Active",
  waiting_time: "Scheduled",
  waiting_user: "Waiting on you",
  waiting_session: "Waiting on session",
  done: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
};

export const TASK_PRIORITY_LABEL: Record<IrgatTaskPriority, string> = {
  low: "Low",
  normal: "Normal",
  high: "High",
  urgent: "Urgent",
};

const PRIORITY_RANK: Record<IrgatTaskPriority, number> = {
  urgent: 0,
  high: 1,
  normal: 2,
  low: 3,
};

export function isTaskStatus(value: unknown): value is IrgatTaskStatus {
  return TASK_STATUSES.includes(value as IrgatTaskStatus);
}

export function isTaskPriority(value: unknown): value is IrgatTaskPriority {
  return TASK_PRIORITIES.includes(value as IrgatTaskPriority);
}

export function isOpenTask(task: Pick<IrgatTask, "status">): boolean {
  return OPEN_TASK_STATUSES.includes(task.status);
}

/** Redacted, trimmed and cut to `max`; one line when `oneLine`. */
function clean(text: string, max: number, oneLine = false): string {
  const redacted = redactSecrets(text).trim();
  const flat = oneLine ? redacted.replace(/\s+/g, " ") : redacted;
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

const SPAN_UNIT_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 60 * 60_000,
  d: 24 * 60 * 60_000,
  w: 7 * 24 * 60 * 60_000,
};
const SPAN = /^(?:in\s+)?((?:\d+\s*[smhdw]\s*)+)$/i;
const ISO_LIKE = /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/i;

/**
 * A wake-up time as ISO-8601 UTC: from an ISO time, or from a span after
 * `now` ("20m", "2h", "1d", "1h30m", "in 45m"). Throws on anything else.
 */
export function parseWakeAt(value: string, now: number): string {
  const text = value.trim();
  const span = text.match(SPAN);
  let at: number;
  if (span) {
    let ms = 0;
    for (const [, amount, unit] of span[1].matchAll(/(\d+)\s*([smhdw])/gi))
      ms += Number(amount) * SPAN_UNIT_MS[unit.toLowerCase()];
    if (ms <= 0) throw new Error("wakeAt must be a span after now, like 20m or 2h");
    at = now + ms;
  } else if (ISO_LIKE.test(text)) {
    at = Date.parse(text);
  } else at = Number.NaN;
  if (!Number.isFinite(at))
    throw new Error(
      'wakeAt must be an ISO-8601 time ("2026-12-09T14:30:00Z") or a span from now ("20m", "2h", "1d")',
    );
  if (at - now > TASK_WAKE_MAX_AHEAD_MS)
    throw new Error("wakeAt must be within a year from now");
  return new Date(at).toISOString();
}

function iso(value: unknown): string | undefined {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    ? value
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Keeps each field where the ledger expects it; a wait's field only on its wait. */
export function tidyTask(task: IrgatTask): IrgatTask {
  const next: IrgatTask = {
    id: task.id,
    title: clean(task.title, TASK_TITLE_MAX, true) || "Untitled task",
    status: task.status,
    priority: task.priority,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
  const target = task.target && clean(task.target, TASK_TARGET_MAX, true);
  if (target) next.target = target;
  const nextStep = task.nextStep && clean(task.nextStep, TASK_STEP_MAX);
  if (nextStep) next.nextStep = nextStep;
  const lastNote = task.lastNote && clean(task.lastNote, TASK_NOTE_MAX);
  if (lastNote) next.lastNote = lastNote;
  if (task.status === "waiting_time" && task.wakeAt) next.wakeAt = task.wakeAt;
  if (task.status === "waiting_session" && task.waitingOnSessionId)
    next.waitingOnSessionId = task.waitingOnSessionId;
  const sourceSessionId = task.sourceSessionId?.trim();
  if (sourceSessionId && sourceSessionId.length <= TASK_SESSION_ID_MAX)
    next.sourceSessionId = sourceSessionId;
  if (task.wakeAttempts && isOpenTask(task)) next.wakeAttempts = task.wakeAttempts;
  if (task.lastWakeAt) next.lastWakeAt = task.lastWakeAt;
  if (task.doneAt && !isOpenTask(task)) next.doneAt = task.doneAt;
  return next;
}

/** tasks.json as written by the app; anything malformed is left out. */
export function parseTasks(raw: string | null | undefined): IrgatTask[] {
  if (!raw?.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const tasks: IrgatTask[] = [];
  const seen = new Set<string>();
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") continue;
    const value = entry as Record<string, unknown>;
    const id = text(value.id);
    const title = text(value.title);
    if (!id || !title || seen.has(id) || !isTaskStatus(value.status)) continue;
    seen.add(id);
    const createdAt = iso(value.createdAt) ?? iso(value.updatedAt) ?? new Date(0).toISOString();
    const task: IrgatTask = {
      id,
      title,
      status: value.status,
      priority: isTaskPriority(value.priority) ? value.priority : "normal",
      createdAt,
      updatedAt: iso(value.updatedAt) ?? createdAt,
    };
    for (const key of ["target", "nextStep", "lastNote", "waitingOnSessionId", "sourceSessionId"] as const) {
      const field = text(value[key]);
      if (field) task[key] = field;
    }
    for (const key of ["wakeAt", "lastWakeAt", "doneAt"] as const) {
      const field = iso(value[key]);
      if (field) task[key] = field;
    }
    if (
      typeof value.wakeAttempts === "number" &&
      Number.isInteger(value.wakeAttempts) &&
      value.wakeAttempts > 0
    )
      task.wakeAttempts = value.wakeAttempts;
    tasks.push(tidyTask(task));
  }
  return tasks;
}

/**
 * Within TASKS_MAX: the oldest closed tasks go first, and only if the open
 * ones alone are still too many (adds refuse before that) the oldest of them.
 */
export function pruneTasks(tasks: readonly IrgatTask[]): IrgatTask[] {
  if (tasks.length <= TASKS_MAX) return [...tasks];
  const closedAt = (task: IrgatTask) => Date.parse(task.doneAt ?? task.updatedAt);
  const closed = tasks
    .filter((task) => !isOpenTask(task))
    .sort((a, b) => closedAt(a) - closedAt(b));
  const drop = new Set(
    closed.slice(0, tasks.length - TASKS_MAX).map((task) => task.id),
  );
  const kept = tasks.filter((task) => !drop.has(task.id));
  return kept.length > TASKS_MAX ? kept.slice(-TASKS_MAX) : kept;
}

/** The ledger as saved: tidy, redacted and within its cap. */
export function serializeTasks(tasks: readonly IrgatTask[]): string {
  return `${JSON.stringify(pruneTasks(tasks.map(tidyTask)), null, 2)}\n`;
}

/**
 * A change to a task as asked for: a value sets the field, null clears it,
 * absent leaves it. `wakeAt` is already ISO.
 */
export type TaskPatch = {
  title?: string;
  status?: IrgatTaskStatus;
  priority?: IrgatTaskPriority;
  target?: string | null;
  nextStep?: string | null;
  lastNote?: string | null;
  wakeAt?: string | null;
  waitingOnSessionId?: string | null;
  sourceSessionId?: string | null;
};

function optionalText(value: unknown, name: string, max: number): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string" || value.length > max * 4)
    throw new Error(`${name} must be a string under ${max} characters`);
  return value.trim() ? value : null;
}

/**
 * Checks what the CLI or the panel asked for and turns it into a patch.
 * Throws with a message the Irgat can act on.
 */
export function taskPatchInput(
  input: Record<string, unknown>,
  now: number,
  requireTitle = false,
): TaskPatch {
  const patch: TaskPatch = {};
  if (input.title !== undefined || requireTitle) {
    if (typeof input.title !== "string" || !input.title.trim())
      throw new Error(`title must be a short non-empty string (at most ${TASK_TITLE_MAX} characters)`);
    if (input.title.trim().length > TASK_TITLE_MAX)
      throw new Error(`title must be at most ${TASK_TITLE_MAX} characters; put detail in nextStep or lastNote`);
    patch.title = input.title;
  }
  if (input.status !== undefined) {
    if (!isTaskStatus(input.status))
      throw new Error(`status must be one of ${TASK_STATUSES.join(", ")}`);
    patch.status = input.status;
  }
  if (input.priority !== undefined) {
    if (!isTaskPriority(input.priority))
      throw new Error(`priority must be one of ${TASK_PRIORITIES.join(", ")}`);
    patch.priority = input.priority;
  }
  const target = optionalText(input.target, "target", TASK_TARGET_MAX);
  if (target !== undefined) patch.target = target;
  const nextStep = optionalText(input.nextStep, "nextStep", TASK_STEP_MAX);
  if (nextStep !== undefined) patch.nextStep = nextStep;
  const lastNote = optionalText(input.lastNote, "lastNote", TASK_NOTE_MAX);
  if (lastNote !== undefined) patch.lastNote = lastNote;
  if (input.wakeAt !== undefined) {
    if (input.wakeAt === null || input.wakeAt === "") patch.wakeAt = null;
    else if (typeof input.wakeAt !== "string")
      throw new Error('wakeAt must be an ISO-8601 time or a span like "20m"');
    else patch.wakeAt = parseWakeAt(input.wakeAt, now);
  }
  if (input.waitingOnSessionId !== undefined) {
    if (input.waitingOnSessionId === null || input.waitingOnSessionId === "")
      patch.waitingOnSessionId = null;
    else if (
      typeof input.waitingOnSessionId !== "string" ||
      !input.waitingOnSessionId.trim() ||
      input.waitingOnSessionId.length > TASK_SESSION_ID_MAX
    )
      throw new Error("waitingOnSessionId must be a session id from sessions.list or sessions.start");
    else patch.waitingOnSessionId = input.waitingOnSessionId.trim();
  }
  return patch;
}

/**
 * The task with `patch` applied. A new wakeAt or session alone also sets its
 * wait; any move the Irgat makes on the wait starts its wake-up count over.
 */
export function applyTaskPatch(task: IrgatTask, patch: TaskPatch, now: number): IrgatTask {
  const next: IrgatTask = { ...task, updatedAt: new Date(now).toISOString() };
  if (patch.title !== undefined) next.title = patch.title;
  if (patch.priority !== undefined) next.priority = patch.priority;
  for (const key of ["target", "nextStep", "lastNote", "wakeAt", "waitingOnSessionId", "sourceSessionId"] as const) {
    const value = patch[key];
    if (value === null) delete next[key];
    else if (value !== undefined) next[key] = value;
  }
  next.status =
    patch.status ??
    (patch.wakeAt
      ? "waiting_time"
      : patch.waitingOnSessionId
        ? "waiting_session"
        : task.status);
  if (patch.wakeAt && next.status !== "waiting_time")
    throw new Error('wakeAt goes with status "waiting_time"; leave status out or set it to waiting_time');
  if (patch.waitingOnSessionId && next.status !== "waiting_session")
    throw new Error('waitingOnSessionId goes with status "waiting_session"; leave status out or set it to waiting_session');
  if (next.status === "waiting_time" && !next.wakeAt)
    throw new Error('A waiting_time task needs wakeAt, like "20m", "2h" or an ISO time');
  if (next.status === "waiting_session" && !next.waitingOnSessionId)
    throw new Error("A waiting_session task needs waitingOnSessionId");
  if (next.status !== "waiting_time") delete next.wakeAt;
  if (next.status !== "waiting_session") delete next.waitingOnSessionId;
  if (isOpenTask(next)) delete next.doneAt;
  else if (isOpenTask(task) || !next.doneAt) next.doneAt = next.updatedAt;
  const moved =
    next.status !== task.status ||
    next.wakeAt !== task.wakeAt ||
    next.waitingOnSessionId !== task.waitingOnSessionId;
  if (moved || !isOpenTask(next)) delete next.wakeAttempts;
  return next;
}

/** A new task from a checked patch; it needs its title. */
export function newTask(patch: TaskPatch, now: number): IrgatTask {
  if (!patch.title) throw new Error("A task needs a title");
  const at = new Date(now).toISOString();
  const base: IrgatTask = {
    id: crypto.randomUUID(),
    title: patch.title,
    status: "active",
    priority: "normal",
    createdAt: at,
    updatedAt: at,
  };
  return tidyTask(applyTaskPatch(base, patch, now));
}

/** Done or dropped, with what came of it. */
export function closeTask(
  task: IrgatTask,
  status: "done" | "cancelled" | "failed",
  note: string | undefined,
  now: number,
): IrgatTask {
  return applyTaskPatch(
    task,
    { status, ...(note?.trim() ? { lastNote: note } : {}) },
    now,
  );
}

export type TaskStatusFilter = "open" | "all" | IrgatTaskStatus;

export function isTaskStatusFilter(value: unknown): value is TaskStatusFilter {
  return value === "open" || value === "all" || isTaskStatus(value);
}

export function filterTasks(
  tasks: readonly IrgatTask[],
  filter: TaskStatusFilter = "open",
): IrgatTask[] {
  if (filter === "all") return [...tasks];
  if (filter === "open") return tasks.filter(isOpenTask);
  return tasks.filter((task) => task.status === filter);
}

export function taskOverdue(task: IrgatTask, now: number): boolean {
  return task.status === "waiting_time" && !!task.wakeAt && Date.parse(task.wakeAt) <= now;
}

/**
 * What needs looking at first: the user's decisions, then overdue waits, then
 * by priority, the soonest wake-up, and the latest change.
 */
export function sortOpenTasks(tasks: readonly IrgatTask[], now: number): IrgatTask[] {
  const group = (task: IrgatTask) =>
    task.status === "waiting_user" ? 0 : taskOverdue(task, now) ? 1 : 2;
  const wake = (task: IrgatTask) =>
    task.wakeAt ? Date.parse(task.wakeAt) : Number.POSITIVE_INFINITY;
  return [...tasks].sort(
    (a, b) =>
      group(a) - group(b) ||
      PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] ||
      wake(a) - wake(b) ||
      Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
  );
}

/** "12m", "2h 5m", "3d": a span for people and prompts alike. */
export function spanText(ms: number): string {
  const minutes = Math.max(1, Math.round(Math.abs(ms) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

/** When a scheduled task wakes, relative to now. */
export function wakeText(task: IrgatTask, now: number): string | undefined {
  if (task.status !== "waiting_time" || !task.wakeAt) return undefined;
  const ms = Date.parse(task.wakeAt) - now;
  return ms <= 0 ? `overdue by ${spanText(ms)}` : `wakes in ${spanText(ms)}`;
}

/** One task as the CLI returns it. */
export function taskView(task: IrgatTask, now: number) {
  const wake = wakeText(task, now);
  return {
    ...task,
    statusLabel: TASK_STATUS_LABEL[task.status],
    ...(wake ? { wake } : {}),
    ...(taskOverdue(task, now) ? { overdue: true } : {}),
  };
}

function cut(value: string, max: number): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function promptLine(task: IrgatTask, now: number): string {
  const tags = [
    TASK_STATUS_LABEL[task.status],
    ...(task.priority === "normal" ? [] : [task.priority]),
  ];
  const wake = wakeText(task, now);
  const details = [
    task.target ? `target: ${cut(task.target, 80)}` : "",
    task.nextStep ? `next: ${cut(task.nextStep, 160)}` : "",
    task.lastNote ? `note: ${cut(task.lastNote, 160)}` : "",
    task.status === "waiting_time" && task.wakeAt ? `wakeAt ${task.wakeAt}${wake ? ` (${wake})` : ""}` : "",
    task.waitingOnSessionId ? `session ${task.waitingOnSessionId}` : "",
  ].filter(Boolean);
  const flag = task.status === "waiting_user" ? "! " : taskOverdue(task, now) ? "⏰ " : "";
  return `- ${flag}[${task.id}] (${tags.join(" · ")}) ${cut(task.title, TASK_TITLE_MAX)}${details.length ? ` — ${details.join("; ")}` : ""}`;
}

/**
 * The open tasks as a turn carries them, the most pressing first, within
 * OPEN_TASKS_PROMPT_MAX lines and OPEN_TASKS_PROMPT_BYTES. "" when none are open.
 */
export function openTasksBlock(tasks: readonly IrgatTask[], now: number): string {
  const open = sortOpenTasks(tasks.filter(isOpenTask), now);
  if (!open.length) return "";
  const encoder = new TextEncoder();
  const head =
    "Your task ledger (tasks.json): work you have open, the most pressing first. It survives restarts; trust it over older mentions in this conversation. Keep it current with app tasks.update, tasks.done and tasks.cancel. Irgatos wakes you on its own for scheduled (⏰ when overdue) and session waits; ! marks what waits on the user.";
  const lines: string[] = [];
  let bytes = encoder.encode(head).length;
  for (const task of open) {
    if (lines.length >= OPEN_TASKS_PROMPT_MAX) break;
    const line = promptLine(task, now);
    const size = encoder.encode(line).length + 1;
    if (bytes + size > OPEN_TASKS_PROMPT_BYTES - 120) break;
    lines.push(line);
    bytes += size;
  }
  const more = open.length - lines.length;
  return `<open_tasks>\n${head}\n${lines.join("\n")}${
    more ? `\n[${more} more open ${more === 1 ? "task" : "tasks"}; see them with app tasks.list.]` : ""
  }\n</open_tasks>`;
}

/** Whether the ledger text holds any open task, without keeping the list. */
export function hasOpenTasks(raw: string | null | undefined): boolean {
  return parseTasks(raw).some(isOpenTask);
}

/** How the Irgat keeps its ledger, handed with its soul. */
export const TASKS_RULES = `<tasks_rules>
You keep a task ledger that survives restarts, for the work that has to come back to you later: a timed 24/7 wake-up, a follow-up you promised, a session whose result you must act on, or a decision waiting on the user. It is your own reminder list, not a second board: work the user follows gets a Kanban card, and the ledger holds only what must wake you. Open a task with \`app tasks.add {"title":"<short plain title>","target":"<server, project or ticket>","nextStep":"<the concrete next action>"}\` whenever a timed follow-up comes due, you promise to check something later, you start a session whose result you must act on, or you need the user to decide something. For a timed follow-up add "wakeAt":"20m" (or "2h", "1d", or an ISO time); for work waiting on a session you started add "waitingOnSessionId":"<its id>". Irgatos wakes you in a separate run when the time comes or the session stops, even after the app restarted, and tells you which task woke you. When the user must act, set "status":"waiting_user" with a "lastNote" saying what they need to do in plain words: it shows in Fleet's Needs you. Record progress with tasks.update ("lastNote", the next "wakeAt"), and close tasks with tasks.done or tasks.cancel as soon as they are settled, with a short note. Keep titles short and in the user's language; never put secrets in a task. A board card needs no task of its own unless something must still wake you, and a task that only repeats a card is closed.
</tasks_rules>`;

/** Why the scheduler woke a task. */
export type TaskWakeReason = "time" | "session";

/** A session's state as the scheduler can see it. */
export type TaskSessionState = "running" | "stopped" | "unknown";

/**
 * Why the task should wake now, if it should: its time came, or the session
 * it waits on stopped. Never twice within TASK_WAKE_COOLDOWN_MS.
 */
export function taskWakeReason(
  task: IrgatTask,
  now: number,
  sessionState: (sessionId: string) => TaskSessionState,
  /** Count a session the app does not know as stopped (after start-up). */
  unknownStopped = true,
): TaskWakeReason | undefined {
  if (task.lastWakeAt && now - Date.parse(task.lastWakeAt) < TASK_WAKE_COOLDOWN_MS)
    return undefined;
  if (task.status === "waiting_time")
    return task.wakeAt && Date.parse(task.wakeAt) <= now ? "time" : undefined;
  if (task.status === "waiting_session" && task.waitingOnSessionId) {
    const state = sessionState(task.waitingOnSessionId);
    return state === "stopped" || (state === "unknown" && unknownStopped)
      ? "session"
      : undefined;
  }
  return undefined;
}

export type TaskWake = { task: IrgatTask; reason: TaskWakeReason };

/** Tasks due to wake, the most pressing first. */
export function dueTaskWakes(
  tasks: readonly IrgatTask[],
  now: number,
  sessionState: (sessionId: string) => TaskSessionState,
  unknownStopped = true,
): TaskWake[] {
  return sortOpenTasks(tasks.filter(isOpenTask), now).flatMap((task) => {
    const reason = taskWakeReason(task, now, sessionState, unknownStopped);
    return reason ? [{ task, reason }] : [];
  });
}

/**
 * Counts one wake-up, or, once TASK_WAKE_ATTEMPTS_MAX went by without the
 * Irgat moving the task on, hands it to the user instead of waking again.
 */
export function claimTaskWake(
  task: IrgatTask,
  now: number,
): { task: IrgatTask; escalated: boolean } {
  const at = new Date(now).toISOString();
  const attempts = task.wakeAttempts ?? 0;
  if (attempts < TASK_WAKE_ATTEMPTS_MAX)
    return {
      task: { ...task, wakeAttempts: attempts + 1, lastWakeAt: at, updatedAt: at },
      escalated: false,
    };
  const escalated: IrgatTask = {
    ...task,
    status: "waiting_user",
    lastNote: `Woken ${attempts} times without settling this, so it waits for you now.${
      task.lastNote ? ` Last note: ${task.lastNote}` : ""
    }`,
    lastWakeAt: at,
    updatedAt: at,
  };
  delete escalated.wakeAt;
  delete escalated.waitingOnSessionId;
  delete escalated.wakeAttempts;
  return { task: tidyTask(escalated), escalated: true };
}

