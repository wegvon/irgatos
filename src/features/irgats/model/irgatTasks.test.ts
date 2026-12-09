// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { IrgatFileConflict, type AgentFilePath } from "./irgatFiles";
import {
  addTask,
  applyTaskPatch,
  changeTask,
  claimTaskWake,
  closeTask,
  dueTaskWakes,
  filterTasks,
  loadTasks,
  newTask,
  OPEN_TASKS_PROMPT_BYTES,
  OPEN_TASKS_PROMPT_MAX,
  openTasksBlock,
  parseTasks,
  parseWakeAt,
  serializeTasks,
  subscribeIrgatTasks,
  TASK_WAKE_ATTEMPTS_MAX,
  TASK_WAKE_COOLDOWN_MS,
  taskPatchInput,
  TASKS_MAX,
  type IrgatTask,
  type TaskFileAccess,
} from "./irgatTasks";

const NOW = Date.UTC(2026, 11, 9, 12);
const iso = (ms: number) => new Date(ms).toISOString();

const task = (patch: Partial<IrgatTask> = {}): IrgatTask => ({
  id: "t1",
  title: "Check SSL renewal",
  status: "active",
  priority: "normal",
  createdAt: iso(NOW - 60_000),
  updatedAt: iso(NOW - 60_000),
  ...patch,
});

/** An in-memory folder whose hash moves on every write. */
function memoryFolder(initial?: string) {
  let text: string | null = initial ?? null;
  let version = 0;
  const access: TaskFileAccess = {
    read: async () => ({ text, hash: `v${version}` }),
    write: vi.fn(async (_id: string, _path: AgentFilePath, next: string, hash: string) => {
      if (hash !== `v${version}`) throw new IrgatFileConflict();
      text = next;
      version++;
      return `v${version}`;
    }),
  };
  return {
    access,
    text: () => text,
    bump: (next: string) => {
      text = next;
      version++;
    },
  };
}

describe("wakeAt", () => {
  it("parses spans after now and ISO times to UTC", () => {
    expect(parseWakeAt("20m", NOW)).toBe(iso(NOW + 20 * 60_000));
    expect(parseWakeAt("2h", NOW)).toBe(iso(NOW + 2 * 3_600_000));
    expect(parseWakeAt("1d", NOW)).toBe(iso(NOW + 86_400_000));
    expect(parseWakeAt("in 1h30m", NOW)).toBe(iso(NOW + 90 * 60_000));
    expect(parseWakeAt("2026-12-09T14:30:00+01:00", NOW)).toBe("2026-12-09T13:30:00.000Z");
  });

  it("refuses nonsense, zero spans and far-off times", () => {
    for (const bad of ["soon", "0m", "", "tomorrow", "20 minutes later"])
      expect(() => parseWakeAt(bad, NOW), bad).toThrow("wakeAt");
    expect(() => parseWakeAt("400d", NOW)).toThrow("within a year");
  });
});

describe("the ledger file", () => {
  it("drops malformed entries and duplicate ids, and defaults priority", () => {
    const tasks = parseTasks(
      JSON.stringify([
        { id: "a", title: "Keep", status: "active", createdAt: iso(NOW) },
        { id: "a", title: "Duplicate", status: "active" },
        { id: "b", title: "Bad status", status: "later" },
        { title: "No id", status: "active" },
        "nope",
      ]),
    );
    expect(tasks.map((entry) => entry.title)).toEqual(["Keep"]);
    expect(tasks[0].priority).toBe("normal");
    expect(parseTasks("not json")).toEqual([]);
    expect(parseTasks("{}")).toEqual([]);
  });

  it("redacts secrets and keeps titles short and on one line", () => {
    const text = serializeTasks([
      task({
        title: `Rotate\nthe   key ${"x".repeat(300)}`,
        lastNote: "token ghp_abcdefghijklmnopqrstuvwxyz0123456789",
        nextStep: "use sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789",
      }),
    ]);
    const [saved] = parseTasks(text);
    expect(saved.title.length).toBeLessThanOrEqual(160);
    expect(saved.title).not.toContain("\n");
    expect(text).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(text).not.toContain("sk-ant-api03-abcdefghij");
    expect(saved.lastNote).toContain("redacted");
  });

  it("prunes the oldest closed tasks beyond the cap and keeps every open one", () => {
    const open = Array.from({ length: 60 }, (_, index) => task({ id: `o${index}` }));
    const closed = Array.from({ length: 60 }, (_, index) =>
      task({ id: `c${index}`, status: "done", doneAt: iso(NOW - (60 - index) * 60_000) }),
    );
    const saved = parseTasks(serializeTasks([...closed, ...open]));
    expect(saved).toHaveLength(TASKS_MAX);
    expect(saved.filter((entry) => entry.status === "active")).toHaveLength(60);
    expect(saved.some((entry) => entry.id === "c0")).toBe(false);
    expect(saved.some((entry) => entry.id === "c59")).toBe(true);
  });
});

describe("changing tasks", () => {
  it("infers the wait from wakeAt or a session, and requires what a wait needs", () => {
    const timed = newTask(taskPatchInput({ title: "Verify VM install", wakeAt: "20m" }, NOW, true), NOW);
    expect(timed).toMatchObject({ status: "waiting_time", wakeAt: iso(NOW + 20 * 60_000) });
    const session = newTask(taskPatchInput({ title: "Review", waitingOnSessionId: "s-1" }, NOW, true), NOW);
    expect(session).toMatchObject({ status: "waiting_session", waitingOnSessionId: "s-1" });
    expect(() => newTask(taskPatchInput({ title: "x", status: "waiting_time" }, NOW, true), NOW)).toThrow("needs wakeAt");
    expect(() => newTask(taskPatchInput({ title: "x", status: "active", wakeAt: "5m" }, NOW, true), NOW)).toThrow("waiting_time");
    expect(() => taskPatchInput({}, NOW, true)).toThrow("title");
    expect(() => taskPatchInput({ title: "x".repeat(200) }, NOW, true)).toThrow("160");
    expect(() => taskPatchInput({ priority: "asap" }, NOW)).toThrow("priority");
  });

  it("leaving a wait drops its field, closing stamps doneAt, and moving on resets wake-ups", () => {
    const waiting = task({ status: "waiting_time", wakeAt: iso(NOW), wakeAttempts: 3 });
    const active = applyTaskPatch(waiting, { status: "active" }, NOW);
    expect(active.wakeAt).toBeUndefined();
    expect(active.wakeAttempts).toBeUndefined();
    const noted = applyTaskPatch(waiting, { lastNote: "still installing" }, NOW);
    expect(noted.wakeAttempts).toBe(3);
    const snoozed = applyTaskPatch(waiting, { wakeAt: iso(NOW + 60_000) }, NOW);
    expect(snoozed.wakeAttempts).toBeUndefined();
    const done = closeTask(waiting, "done", "Renewed", NOW);
    expect(done).toMatchObject({ status: "done", lastNote: "Renewed", doneAt: iso(NOW) });
    expect(done.wakeAt).toBeUndefined();
    expect(applyTaskPatch(done, { status: "active" }, NOW).doneAt).toBeUndefined();
  });

  it("filters open tasks by default", () => {
    const tasks = [task(), task({ id: "d", status: "done" }), task({ id: "f", status: "failed" })];
    expect(filterTasks(tasks).map((entry) => entry.id)).toEqual(["t1"]);
    expect(filterTasks(tasks, "all")).toHaveLength(3);
    expect(filterTasks(tasks, "failed").map((entry) => entry.id)).toEqual(["f"]);
  });
});

describe("storage", () => {
  it("adds and changes tasks over the version read, retrying a conflict", async () => {
    const folder = memoryFolder();
    const added = await addTask("i", taskPatchInput({ title: "Check SSL", wakeAt: "2h" }, NOW, true), NOW, folder.access);
    expect((await loadTasks("i", folder.access))[0].id).toBe(added.id);
    // Another writer saves between this read and write: the change is reapplied.
    let raced = false;
    const racing: TaskFileAccess = {
      read: folder.access.read,
      write: async (...args) => {
        if (!raced) {
          raced = true;
          folder.bump(serializeTasks([...parseTasks(folder.text()), task({ id: "other" })]));
        }
        return folder.access.write(...args);
      },
    };
    await changeTask("i", added.id, (entry) => closeTask(entry, "done", "ok", NOW), racing);
    const saved = await loadTasks("i", folder.access);
    expect(saved.map((entry) => [entry.id, entry.status])).toEqual([
      [added.id, "done"],
      ["other", "active"],
    ]);
    await expect(changeTask("i", "missing", (entry) => entry, folder.access)).rejects.toThrow("No task");
  });

  it("refuses more than the cap of open tasks", async () => {
    const full = serializeTasks(Array.from({ length: TASKS_MAX }, (_, index) => task({ id: `o${index}` })));
    const folder = memoryFolder(full);
    await expect(addTask("i", { title: "One more" }, NOW, folder.access)).rejects.toThrow(`At most ${TASKS_MAX}`);
  });

  it("tells subscribers when the ledger is written", async () => {
    const folder = memoryFolder();
    const onChange = vi.fn();
    const stop = subscribeIrgatTasks(onChange);
    await addTask("i", { title: "Ping" }, NOW, folder.access);
    expect(onChange).toHaveBeenCalledTimes(1);
    stop();
    await addTask("i", { title: "Pong" }, NOW, folder.access);
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});

describe("the turn's open tasks", () => {
  it("is empty with nothing open, and puts the user's decisions and overdue waits first", () => {
    expect(openTasksBlock([task({ status: "done" })], NOW)).toBe("");
    const block = openTasksBlock(
      [
        task({ id: "later", status: "waiting_time", wakeAt: iso(NOW + 3_600_000) }),
        task({ id: "late", status: "waiting_time", wakeAt: iso(NOW - 12 * 60_000) }),
        task({ id: "you", status: "waiting_user", lastNote: "Approve the DNS change" }),
        task({ id: "closed", status: "cancelled" }),
      ],
      NOW,
    );
    const order = [...block.matchAll(/\[(\w+)\]/g)].map((match) => match[1]);
    expect(order).toEqual(["you", "late", "later"]);
    expect(block).toContain("overdue by 12m");
    expect(block).toContain("Approve the DNS change");
    expect(block.startsWith("<open_tasks>")).toBe(true);
  });

  it("stays within its item and byte budget", () => {
    const many = Array.from({ length: 60 }, (_, index) =>
      task({ id: `t${index}`, nextStep: "n".repeat(900), lastNote: "l".repeat(1_500) }),
    );
    const block = openTasksBlock(many, NOW);
    expect(new TextEncoder().encode(block).length).toBeLessThanOrEqual(OPEN_TASKS_PROMPT_BYTES);
    expect(block.split("\n").filter((line) => line.startsWith("- ")).length).toBeLessThanOrEqual(OPEN_TASKS_PROMPT_MAX);
    expect(block).toMatch(/more open tasks; see them with app tasks\.list/);
  });
});

describe("wake-ups", () => {
  const stopped = () => "stopped" as const;

  it("wakes on time and when the awaited session stops, never during the cooldown", () => {
    const tasks = [
      task({ id: "due", status: "waiting_time", wakeAt: iso(NOW - 1) }),
      task({ id: "future", status: "waiting_time", wakeAt: iso(NOW + 60_000) }),
      task({ id: "session", status: "waiting_session", waitingOnSessionId: "s1" }),
      task({ id: "cool", status: "waiting_time", wakeAt: iso(NOW - 1), lastWakeAt: iso(NOW - TASK_WAKE_COOLDOWN_MS + 1_000) }),
      task({ id: "user", status: "waiting_user" }),
    ];
    expect(dueTaskWakes(tasks, NOW, stopped).map((wake) => [wake.task.id, wake.reason])).toEqual([
      ["due", "time"],
      ["session", "session"],
    ]);
    expect(dueTaskWakes(tasks, NOW, () => "running").map((wake) => wake.task.id)).toEqual(["due"]);
    // A session the app has not loaded yet only counts once start-up is over.
    expect(dueTaskWakes(tasks, NOW, () => "unknown", false).map((wake) => wake.task.id)).toEqual(["due"]);
    expect(dueTaskWakes(tasks, NOW, () => "unknown", true).map((wake) => wake.task.id)).toContain("session");
  });

  it("hands a task to the user after the most wake-ups instead of looping", () => {
    let current = task({ status: "waiting_time", wakeAt: iso(NOW - 1), lastNote: "VM still booting" });
    let now = NOW;
    for (let attempt = 1; attempt <= TASK_WAKE_ATTEMPTS_MAX; attempt++) {
      expect(dueTaskWakes([current], now, stopped)).toHaveLength(1);
      const claim = claimTaskWake(current, now);
      expect(claim.escalated).toBe(false);
      expect(claim.task.wakeAttempts).toBe(attempt);
      current = claim.task;
      expect(dueTaskWakes([current], now + 1_000, stopped)).toHaveLength(0);
      now += TASK_WAKE_COOLDOWN_MS;
    }
    const last = claimTaskWake(current, now);
    expect(last.escalated).toBe(true);
    expect(last.task.status).toBe("waiting_user");
    expect(last.task.wakeAt).toBeUndefined();
    expect(last.task.lastNote).toContain("VM still booting");
    expect(dueTaskWakes([last.task], now + 10 * TASK_WAKE_COOLDOWN_MS, stopped)).toHaveLength(0);
  });
});
