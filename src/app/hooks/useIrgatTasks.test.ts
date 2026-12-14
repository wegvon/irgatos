// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { IrgatTask } from "../../features/irgats/model/irgatTasks";
import type { Session } from "../../features/sessions/model/session";

let stored: IrgatTask[] = [];
let fileVersion = 0;
const IRGAT: { id: string; sessionId: string; mascot: string; color: string; projects: string[]; paused?: boolean } = {
  id: "irgat-1",
  sessionId: "irgat",
  mascot: "skull",
  color: "#fff",
  projects: ["/code/app"],
};

vi.mock("../../features/irgats/model/irgat", async (original) => ({
  ...(await original<object>()),
  listIrgats: () => [IRGAT],
  findIrgat: (id: string) => (id === IRGAT.id ? IRGAT : undefined),
  irgatLook: () => ({ name: "Skull", mascot: "skull", color: "#fff", projects: [] }),
}));
vi.mock("../../features/irgats/model/irgatFiles", async (original) => {
  const actual = await original<typeof import("../../features/irgats/model/irgatFiles")>();
  return {
    ...actual,
    loadIrgatFiles: vi.fn(async () => ({
      id: "a",
      dir: "/data/irgats/a",
      soul: "Be brief.",
      soulHash: "s",
      memory: "",
      memoryHash: "m",
      memoryPath: "/data/irgats/a/MEMORY.md",
      state: "",
      stateHash: "",
      playbook: "",
      playbookHash: "",
      topics: [],
    })),
    readAgentFile: vi.fn(async () => ({ text: JSON.stringify(stored), hash: String(fileVersion) })),
    writeAgentFile: vi.fn(async (_irgatId, _path, text, expectedHash) => {
      if (expectedHash !== String(fileVersion)) throw new actual.IrgatFileConflict();
      stored = JSON.parse(text) as IrgatTask[];
      return String(++fileVersion);
    }),
  };
});
const { ingest, recall } = vi.hoisted(() => ({
  ingest: vi.fn(async () => {}),
  recall: vi.fn(
    async (_args: { query: string }): Promise<string | null> => null,
  ),
}));
vi.mock("../../features/irgats/model/memoryBear", async (original) => ({
  ...(await original<object>()),
  ingestIrgatTurn: ingest,
  recallForIrgatTurn: recall,
}));

const { reveal } = vi.hoisted(() => ({ reveal: vi.fn((_id: string) => true) }));
vi.mock("../../features/irgats/model/irgatWorkspace", async (original) => ({
  ...(await original<object>()),
  revealArchivedIrgatChildSession: reveal,
}));

const { dutyListeners } = vi.hoisted(() => ({
  dutyListeners: new Map<string, Set<(event: { payload: unknown }) => void>>(),
}));
vi.mock("@tauri-apps/api/event", async (original) => ({
  ...(await original<object>()),
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
    const handlers = dutyListeners.get(name) ?? new Set();
    handlers.add(handler);
    dutyListeners.set(name, handlers);
    return () => handlers.delete(handler);
  }),
}));
function fireDutyTick() {
  for (const handler of dutyListeners.get("irgat:duty-tick") ?? []) handler({ payload: Date.now() });
}

const { useIrgatTasks } = await import("./useIrgatTasks");
const { TASK_WAKE_ATTEMPTS_MAX } = await import("../../features/irgats/model/irgatTasks");

let root: Root;
beforeEach(() => {
  fileVersion = 0;
  IRGAT.paused = false;
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

const at = (offset: number) => new Date(Date.now() + offset).toISOString();
const task = (patch: Partial<IrgatTask>): IrgatTask => ({
  id: "t1",
  title: "Check SSL renewal",
  status: "waiting_time",
  priority: "normal",
  wakeAt: at(-1_000),
  target: "web-1",
  nextStep: "openssl s_client and read the expiry",
  createdAt: at(-3_600_000),
  updatedAt: at(-3_600_000),
  ...patch,
});

function makeHost(reply: string, extra: Session[] = []) {
  const irgat = { id: "irgat", cwd: "/code/app", harness: "claude", model: "claude:x", blocks: [] } as unknown as Session;
  const sessions: Session[] = [irgat, ...extra];
  return {
    sessions: () => sessions,
    open: vi.fn(async (id: string) => sessions.find((session) => session.id === id) ?? irgat),
    add: vi.fn((session: Session) => sessions.push(session)),
    run: vi.fn(async (id: string, prompt: string) => {
      const run = sessions.find((session) => session.id === id)!;
      run.blocks = [
        { id: "u", role: "user", text: prompt },
        { id: "a", role: "assistant", text: reply },
      ];
      return { status: "completed" as const, text: reply };
    }),
    remove: vi.fn(async () => {}),
    post: vi.fn(),
    askApproval: vi.fn(),
    endApprovals: vi.fn(),
    respond: vi.fn(),
  };
}

function mount(host: ReturnType<typeof makeHost>) {
  function Probe() {
    useIrgatTasks(host);
    return null;
  }
  act(() => root.render(createElement(Probe)));
}

it("wakes a scheduled task in a hidden run, says which task, and posts what it found", async () => {
  stored = [task({})];
  recall.mockResolvedValueOnce(
    "<memory_recall>\nYour memory:\nweb-1 uses certbot\n</memory_recall>",
  );
  const host = makeHost(
    "The SSL certificate on web-1 renewed; it is good until March.",
  );
  mount(host);
  await vi.waitFor(() => expect(host.post).toHaveBeenCalled());
  const prompt = host.run.mock.calls[0][1] as string;
  expect(prompt.startsWith("/operator ")).toBe(true);
  expect(prompt).toContain("<task_wake>");
  expect(prompt).toContain("Task t1: Check SSL renewal");
  expect(prompt).toContain("Target: web-1");
  expect(prompt).toContain("Next step: openssl");
  expect(prompt).toContain("web-1 uses certbot");
  expect(recall).toHaveBeenCalledWith(
    expect.objectContaining({
      irgatId: "irgat-1",
      query: "Check SSL renewal web-1",
    }),
  );
  expect(host.add.mock.calls[0][0].ephemeral).toBe(true);
  const [irgatSessionId, source, text] = host.post.mock.calls[0];
  expect([irgatSessionId, source.id, text]).toEqual([
    "irgat",
    "task:t1",
    "The SSL certificate on web-1 renewed; it is good until March.",
  ]);
  expect(ingest).toHaveBeenCalledWith(
    expect.objectContaining({ irgatId: "irgat-1", sessionId: "task:t1" }),
  );
  expect(stored[0]).toMatchObject({ wakeAttempts: 1 });
  expect(stored[0].lastWakeAt).toBeDefined();
  expect(host.remove).toHaveBeenCalled();
});

it("stays quiet when the run has nothing to report, and does not wake again in the cooldown", async () => {
  stored = [task({})];
  const host = makeHost("NOTHING_TO_REPORT");
  mount(host);
  await vi.waitFor(() => expect(host.run).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(host.remove).toHaveBeenCalled());
  window.dispatchEvent(new Event("focus"));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(host.run).toHaveBeenCalledTimes(1);
  expect(host.post).not.toHaveBeenCalled();
  expect(ingest).not.toHaveBeenCalled();
  // A quiet check leaves an archived chat where it is.
  expect(reveal).not.toHaveBeenCalled();
});

it("never wakes a paused Irgat or one mid-turn", async () => {
  stored = [task({})];
  IRGAT.paused = true;
  const paused = makeHost("hi");
  mount(paused);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(paused.run).not.toHaveBeenCalled();
  act(() => root.unmount());
  root = createRoot(document.createElement("div"));
  IRGAT.paused = false;
  const busy = makeHost("hi");
  busy.sessions()[0].busy = true;
  mount(busy);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(busy.run).not.toHaveBeenCalled();
});

it("wakes a task waiting on a session once that session stops", async () => {
  const child = { id: "child", cwd: "/code/app", harness: "claude", model: "claude:x", blocks: [], busy: true } as unknown as Session;
  stored = [task({ status: "waiting_session", wakeAt: undefined, waitingOnSessionId: "child" })];
  const host = makeHost("The review session finished: two issues to fix.", [child]);
  mount(host);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(host.run).not.toHaveBeenCalled();
  child.busy = false;
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expect(host.run).toHaveBeenCalled());
  expect(host.run.mock.calls[0][1]).toContain('app sessions.read {"sessionId":"child"}');
});

it("hands a task that keeps waking without progress to the user instead of looping", async () => {
  stored = [task({ wakeAttempts: TASK_WAKE_ATTEMPTS_MAX, lastNote: "VM still booting" })];
  const host = makeHost("hi");
  mount(host);
  await vi.waitFor(() => expect(stored[0].status).toBe("waiting_user"));
  expect(host.run).not.toHaveBeenCalled();
  expect(stored[0].lastNote).toContain("VM still booting");
  expect(host.post.mock.calls[0][2]).toContain("waiting on you");
  expect(reveal).toHaveBeenCalledWith("irgat");
  expect(reveal.mock.invocationCallOrder[0]).toBeLessThan(
    host.post.mock.invocationCallOrder[0],
  );
});

it("checks for due wake-ups on every native duty tick, even when timers are throttled", async () => {
  stored = [task({ wakeAt: at(3_600_000) })];
  const host = makeHost("The SSL certificate renewed.");
  mount(host);
  await vi.waitFor(() => expect(dutyListeners.get("irgat:duty-tick")?.size).toBe(1));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(host.run).not.toHaveBeenCalled();
  // The wake-up time passes while the window sits hidden: no focus, no file change.
  stored = [task({ wakeAt: at(-1_000) })];
  fileVersion++;
  fireDutyTick();
  await vi.waitFor(() => expect(host.run).toHaveBeenCalledTimes(1));
  act(() => root.unmount());
  expect(dutyListeners.get("irgat:duty-tick")?.size ?? 0).toBe(0);
  root = createRoot(document.createElement("div"));
});

it("relays wake-up approvals and posts reports to sourceSessionId, never the Irgat record id", async () => {
  const childChat = {
    id: "child-chat",
    cwd: "/code/app",
    harness: "claude",
    model: "claude:x",
    blocks: [],
    busy: false,
  } as unknown as Session;
  stored = [task({ sourceSessionId: "child-chat" })];
  const host = makeHost("Checked MemoryBear: 53% disk, all 12 healthy.", [childChat]);
  let resolveRun!: () => void;
  const runDone = new Promise<void>((resolve) => {
    resolveRun = resolve;
  });
  host.askApproval.mockImplementation(() => resolveRun());
  host.run.mockImplementation(async (runId: string) => {
    const run = host.sessions().find((session) => session.id === runId)!;
    run.blocks.push({
      id: "apr-1",
      role: "approval",
      text: "ssh prod reboot",
      tool: { kind: "execute", title: "ssh prod reboot" },
      approval: { requestId: 42 },
    } as never);
    await runDone;
    run.blocks[0].approval!.decided = "allow";
    return { status: "completed" as const, text: "Checked MemoryBear: 53% disk, all 12 healthy." };
  });
  mount(host);
  await vi.waitFor(() => expect(host.askApproval).toHaveBeenCalled(), { timeout: 5_000 });
  expect(host.askApproval.mock.calls[0][0]).toBe("child-chat");
  await vi.waitFor(() => expect(host.post).toHaveBeenCalled(), { timeout: 5_000 });
  expect(host.post.mock.calls[0][0]).toBe("child-chat");
  // An archived source chat comes back on the rail before the approval and the report.
  expect(reveal.mock.calls.map(([id]) => id)).toEqual(["child-chat", "child-chat"]);
  expect(reveal.mock.invocationCallOrder[0]).toBeLessThan(
    host.askApproval.mock.invocationCallOrder[0],
  );
  expect(reveal.mock.invocationCallOrder[1]).toBeLessThan(
    host.post.mock.invocationCallOrder[0],
  );
  // Posted to the chat, but remembered in the task's own conversation.
  expect(ingest).toHaveBeenCalledWith(
    expect.objectContaining({ sessionId: "task:t1" }),
  );
});

it("wakes a task while an unrelated chat of the Irgat is busy", async () => {
  const other = { id: "chat-2", cwd: "/code/app", harness: "claude", model: "claude:x", blocks: [], busy: true } as unknown as Session;
  stored = [task({})];
  const withChild = IRGAT as typeof IRGAT & { childSessionIds?: string[] };
  withChild.childSessionIds = ["chat-2"];
  try {
    const host = makeHost("Checked: all good.", [other]);
    mount(host);
    await vi.waitFor(() => expect(host.run).toHaveBeenCalled());
  } finally {
    delete withChild.childSessionIds;
  }
});

it("holds a wake-up only for its own chat or another run of the Irgat", async () => {
  const { taskWakeBlocked } = await import("./useIrgatTasks");
  const { markHabitRun, clearHabitRun } = await import("../../features/irgats/model/irgatHabits");
  const irgat = { id: "irgat-1", sessionId: "main" };
  const busy = (id: string) => ({ id, busy: true }) as unknown as Session;
  expect(taskWakeBlocked(irgat, {}, [busy("child")])).toBe(false);
  expect(taskWakeBlocked(irgat, {}, [busy("main")])).toBe(true);
  expect(taskWakeBlocked(irgat, { sourceSessionId: "child" }, [busy("main")])).toBe(false);
  expect(taskWakeBlocked(irgat, { sourceSessionId: "child" }, [busy("child")])).toBe(true);
  markHabitRun("run-1", "irgat-1");
  try {
    expect(taskWakeBlocked(irgat, { sourceSessionId: "child" }, [busy("run-1")])).toBe(true);
  } finally {
    clearHabitRun("run-1");
  }
});

it("wakes tasks and runs habits in the same mode for the same Permissions", async () => {
  const { hiddenRunMode } = await import("../../features/irgats/model/irgatHabits");
  for (const [runtimeMode, expected] of [
    ["full-access", "full-access"],
    ["auto", "auto"],
    ["auto-accept-edits", "auto-accept-edits"],
    ["supervised", "auto-accept-edits"],
    [undefined, "auto-accept-edits"],
  ] as const) {
    const choice = { harness: "claude", runtimeMode };
    // A task wake-up, and a habit, see the same mode.
    expect(hiddenRunMode(choice)).toBe(expected);
    expect(hiddenRunMode(choice, { readOnly: false, freeHand: false })).toBe(expected);
  }
  expect(hiddenRunMode({ harness: "claude", runtimeMode: "full-access" }, { readOnly: true })).toBe(
    "supervised",
  );
  expect(hiddenRunMode({ harness: "claude", runtimeMode: "supervised" }, { freeHand: true })).toBe(
    "full-access",
  );
  expect(hiddenRunMode({ harness: "fx", runtimeMode: "supervised" })).toBe("full-access");
});
