import type { IrgatLook } from "./irgat";
import {
  IrgatFileConflict,
  irgatContext,
  readAgentFile,
  subscribeIrgatFiles,
  writeAgentFile,
  type AgentFilePath,
  type IrgatFiles,
} from "./irgatFiles";
import { QUIET_MARKER } from "./irgatHabits";
import {
  applyTaskPatch,
  closeTask,
  isOpenTask,
  newTask,
  parseTasks,
  serializeTasks,
  tidyTask,
  TASK_STATUS_LABEL,
  TASK_WAKE_ATTEMPTS_MAX,
  TASKS_FILE,
  TASKS_MAX,
  type IrgatTask,
  type TaskPatch,
  type TaskWakeReason,
} from "./irgatTaskLedger";

/**
 * The task ledger's storage and wake-up prompt. The ledger itself (schema,
 * parsing, changes, the turn's block) lives in irgatTaskLedger.ts, which
 * irgatFiles.ts reads without importing the storage back.
 */
export * from "./irgatTaskLedger";

/** The first message of a task's wake-up run. */
export function taskWakePrompt(
  look: IrgatLook,
  files: IrgatFiles,
  task: IrgatTask,
  reason: TaskWakeReason,
  now: number,
): string {
  const why =
    reason === "time"
      ? `its scheduled time came (wakeAt ${task.wakeAt ?? "now"}).`
      : `the session it waited on (${task.waitingOnSessionId}) has stopped. Read what it did with app sessions.read {"sessionId":"${task.waitingOnSessionId}"}.`;
  const attempt = task.wakeAttempts ?? 1;
  const field = (label: string, value: string | undefined) =>
    value ? `\n${label}: ${value}` : "";
  return `${irgatContext(look, files, { soul: true, memory: true, state: true })}

<task_wake>
Irgatos woke you for one of your open tasks; the user did not just message you and will not see this run. It is ${new Date(now).toLocaleString()}. It woke because ${why}${
    attempt > 1
      ? ` This is wake-up ${attempt} of at most ${TASK_WAKE_ATTEMPTS_MAX} without the task moving on; after that it goes to the user.`
      : ""
  }

Task ${task.id}: ${task.title}
Status: ${TASK_STATUS_LABEL[task.status]} · priority ${task.priority}${field("Target", task.target)}${field("Next step", task.nextStep)}${field("Last note", task.lastNote)}

Do the next step now with your tools and the app CLI, then settle the task before you reply:
- Resolved: app tasks.done {"id":"${task.id}","note":"<what came of it>"}.
- Still going: app tasks.update {"id":"${task.id}","wakeAt":"<when to look again, like 20m>","lastNote":"<what you found>"} (or "waitingOnSessionId" for a session you started), so it wakes you again at the right time.
- Needs the user (a decision, a password, something only they can do): app tasks.update {"id":"${task.id}","status":"waiting_user","lastNote":"<what they need to do, in plain words>"}, and say so in your reply.
- Cannot be done: app tasks.update {"id":"${task.id}","status":"failed","lastNote":"<why>"}.
Then reply with exactly the message you would send the user in your chat: short, in your own voice, only what they would want to know, with no preamble about being woken. If it was settled or rescheduled quietly and there is nothing they need to know, reply with exactly ${QUIET_MARKER} and nothing else.
</task_wake>`;
}

/** Reads and writes the ledger; the CLI passes its host's, the app the default. */
export type TaskFileAccess = {
  read(irgatId: string, path: AgentFilePath): Promise<{ text: string | null; hash: string }>;
  write(irgatId: string, path: AgentFilePath, text: string, hash: string): Promise<string>;
};

const appFiles: TaskFileAccess = {
  read: (irgatId, path) => readAgentFile(irgatId, path),
  write: (irgatId, path, text, hash) => writeAgentFile(irgatId, path, text, hash),
};

const TASKS_CHANGED = "irgat:irgat-tasks-changed";

/** The Irgat's task ledger from its folder. */
export async function loadTasks(
  irgatId: string,
  access: TaskFileAccess = appFiles,
): Promise<IrgatTask[]> {
  return parseTasks((await access.read(irgatId, TASKS_FILE)).text);
}

/**
 * Change tasks.json over the version that was read, retrying when the panel,
 * the CLI or a wake-up saved in between. Nothing is written when nothing changed.
 */
export async function updateTasks<T>(
  irgatId: string,
  change: (tasks: IrgatTask[]) => { tasks: IrgatTask[]; result: T },
  access: TaskFileAccess = appFiles,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const file = await access.read(irgatId, TASKS_FILE);
    const current = parseTasks(file.text);
    const { tasks, result } = change(current);
    const text = serializeTasks(tasks);
    if (text === (file.text ?? "") || (!file.text && !tasks.length)) return result;
    try {
      await access.write(irgatId, TASKS_FILE, text, file.hash);
      if (typeof window !== "undefined")
        window.dispatchEvent(new CustomEvent(TASKS_CHANGED, { detail: irgatId }));
      return result;
    } catch (error) {
      if (!(error instanceof IrgatFileConflict) || attempt >= 2) throw error;
    }
  }
}

/** Every surface showing tasks refreshes on any write to an Irgat's files. */
export function subscribeIrgatTasks(onChange: () => void): () => void {
  window.addEventListener(TASKS_CHANGED, onChange);
  const stopFiles = subscribeIrgatFiles(onChange);
  return () => {
    window.removeEventListener(TASKS_CHANGED, onChange);
    stopFiles();
  };
}

/** Adds a task, refusing past TASKS_MAX open ones. */
export function addTask(
  irgatId: string,
  patch: TaskPatch,
  now = Date.now(),
  access: TaskFileAccess = appFiles,
): Promise<IrgatTask> {
  return updateTasks(
    irgatId,
    (tasks) => {
      if (tasks.filter(isOpenTask).length >= TASKS_MAX)
        throw new Error(`At most ${TASKS_MAX} open tasks; close some with tasks.done or tasks.cancel first`);
      const task = newTask(patch, now);
      return { tasks: [...tasks, task], result: task };
    },
    access,
  );
}

/** Changes one task by id; throws when there is none. */
export function changeTask(
  irgatId: string,
  taskId: string,
  change: (task: IrgatTask) => IrgatTask,
  access: TaskFileAccess = appFiles,
): Promise<IrgatTask> {
  return updateTasks(
    irgatId,
    (tasks) => {
      const current = tasks.find((task) => task.id === taskId);
      if (!current) throw new Error("No task with that id; run tasks.list");
      const next = tidyTask(change(current));
      return {
        tasks: tasks.map((task) => (task.id === taskId ? next : task)),
        result: next,
      };
    },
    access,
  );
}

/** Snooze from the panel: it waits this long, then wakes the Irgat. */
export const TASK_SNOOZE_MS = 60 * 60_000;

/** The panel's and Fleet's quick actions on one task. */
export function taskActions(irgatId: string) {
  const change = (taskId: string, edit: (task: IrgatTask, now: number) => IrgatTask) => {
    const now = Date.now();
    return changeTask(irgatId, taskId, (task) => edit(task, now)).catch((error) => {
      console.warn("Could not change the task", error);
      return undefined;
    });
  };
  return {
    add: (title: string) => addTask(irgatId, { title }),
    done: (taskId: string) => change(taskId, (task, now) => closeTask(task, "done", undefined, now)),
    cancel: (taskId: string) => change(taskId, (task, now) => closeTask(task, "cancelled", undefined, now)),
    /** Out of the way for an hour; then the Irgat is woken to look again. */
    snooze: (taskId: string) =>
      change(taskId, (task, now) =>
        applyTaskPatch(task, { status: "waiting_time", wakeAt: new Date(now + TASK_SNOOZE_MS).toISOString() }, now),
      ),
  };
}
