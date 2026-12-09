// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { newSession } from "../../sessions/model/session";
import { IrgatFileConflict, type AgentFilePath } from "../../irgats/model/irgatFiles";
import { READ_ONLY_APP_ACTIONS } from "../../irgats/model/irgatHabits";
import { parseTasks } from "../../irgats/model/irgatTasks";
import { handleAgentApp, type AgentAppHost } from "./agentApp";

const NOW = new Date(Date.UTC(2026, 11, 9, 12));

function fixture(kind: "irgat" | "habit" | "session" = "irgat") {
  const source = newSession("claude", "/tmp/project", "claude:test");
  source.id = "agent";
  const files = new Map<string, string>();
  let version = 0;
  const write = vi.fn(async (_irgatId: string, path: AgentFilePath, text: string, expected: string) => {
    if (expected !== `v${version}`) throw new IrgatFileConflict();
    files.set(path, text);
    version++;
    return `v${version}`;
  });
  const host = {
    isIrgat: (id: string) => kind === "irgat" && id === "agent",
    isHabitRun: (id: string) => kind === "habit" && id === "agent",
    irgatOf: (id: string) =>
      kind !== "session" && id === "agent" ? { id: "irgat-1", projects: [] } : undefined,
    readAgentFile: async (_irgatId: string, path: AgentFilePath) => ({
      text: files.get(path) ?? null,
      hash: `v${version}`,
    }),
    writeAgentFile: write,
    now: () => NOW,
  } as unknown as AgentAppHost;
  const run = (action: string, input: Record<string, unknown> = {}) =>
    handleAgentApp(source, `req-${Math.random()}`, action, input, host) as Promise<Record<string, any>>;
  return { files, write, run };
}

it("adds, lists, updates and closes tasks in the Irgat's ledger", async () => {
  const { files, run } = fixture();
  const { task } = await run("tasks.add", {
    title: "Verify OVH VM install",
    target: "vm-7",
    nextStep: "ssh in and check cloud-init",
    wakeAt: "20m",
  });
  expect(task).toMatchObject({
    status: "waiting_time",
    wakeAt: new Date(NOW.getTime() + 20 * 60_000).toISOString(),
    wake: "wakes in 20m",
  });
  expect(JSON.parse(files.get("tasks.json") ?? "[]")[0].sourceSessionId).toBe("agent");
  await run("tasks.add", { title: "Pick a DNS provider", status: "waiting_user", priority: "high" });
  const open = await run("tasks.list");
  expect(open.tasks.map((entry: { title: string }) => entry.title)).toEqual([
    "Pick a DNS provider",
    "Verify OVH VM install",
  ]);
  const updated = await run("tasks.update", { id: task.id, lastNote: "cloud-init at 60%", wakeAt: "10m" });
  expect(updated.task).toMatchObject({ lastNote: "cloud-init at 60%", status: "waiting_time" });
  await run("tasks.done", { id: task.id, note: "Installed and reachable" });
  expect((await run("tasks.list")).tasks).toHaveLength(1);
  expect((await run("tasks.list", { status: "done" })).tasks[0]).toMatchObject({
    lastNote: "Installed and reachable",
    status: "done",
  });
  const [, dns] = parseTasks(files.get("tasks.json"));
  await run("tasks.cancel", { id: dns.id, note: "User chose Cloudflare in chat" });
  expect((await run("tasks.list", { status: "all" })).tasks.map((entry: { status: string }) => entry.status)).toEqual([
    "done",
    "cancelled",
  ]);
});

it("explains bad input in words the Irgat can act on", async () => {
  const { run } = fixture();
  await expect(run("tasks.add", {})).rejects.toThrow("title");
  await expect(run("tasks.add", { title: "x", wakeAt: "soonish" })).rejects.toThrow("wakeAt");
  await expect(run("tasks.add", { title: "x", status: "waiting_session" })).rejects.toThrow("waitingOnSessionId");
  await expect(run("tasks.list", { status: "later" })).rejects.toThrow("status must be");
  await expect(run("tasks.update", { id: "missing", lastNote: "x" })).rejects.toThrow("No task");
  await expect(run("tasks.add", { title: "x", owner: "me" })).rejects.toThrow("Unknown tasks.add fields");
});

it("lets habit and wake-up runs keep the ledger, but not other sessions", async () => {
  const habit = fixture("habit");
  const { task } = await habit.run("tasks.add", { title: "Re-check SSL", wakeAt: "2h" });
  await habit.run("tasks.done", { id: task.id });
  await expect(fixture("session").run("tasks.list")).rejects.toThrow("keeps tasks");
  for (const action of ["tasks.list", "tasks.add", "tasks.update", "tasks.done", "tasks.cancel"])
    expect(READ_ONLY_APP_ACTIONS.has(action)).toBe(true);
});

it("redacts secrets before they reach the file", async () => {
  const { files, run } = fixture();
  await run("tasks.add", {
    title: "Rotate key",
    lastNote: "old token ghp_abcdefghijklmnopqrstuvwxyz0123456789 leaked",
  });
  expect(files.get("tasks.json")).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
});
