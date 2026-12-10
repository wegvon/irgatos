// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { createIrgat, updateIrgat } from "../../irgats/model/irgat";
import { newSession } from "../../sessions/model/session";
import { handleAgentApp, type AgentAppHost } from "./agentApp";

vi.mock("../../../integrations/harness/core/availability", () => ({
  isHarnessAvailable: () => true,
}));

const NO_MAIN = /Open this Irgat's main chat once/;

beforeEach(() => localStorage.clear());

/**
 * A group seat whose Irgat lists a child chat first. `owner` overrides what
 * irgatOf reports; the roster record, when seeded, is the live truth.
 */
function seat(owner: Record<string, unknown>) {
  const source = newSession("claude", "/code/app", "claude:test");
  source.id = "seat-1";
  const work = { ...newSession("claude", "/code/app", "claude:test"), id: "work" };
  const host = {
    isIrgat: () => false,
    isHabitRun: () => false,
    isGroupSeat: (id: string) => id === "seat-1",
    irgatOf: () => ({ projects: ["/code/app"], ...owner }),
    projects: () => [{ path: "/code/app", name: "app" }],
    sessions: vi.fn(async () => [{ id: "work" }]),
    session: vi.fn(async (id: string) => (id === "work" ? work : null)),
    start: vi.fn(async () => {}),
    send: vi.fn(async () => ({ alreadySubmitted: false })),
    messageIrgat: vi.fn(async () => ({ alreadySubmitted: false })),
    irgats: () => [{ id: "irgat-2", name: "Server Hop", busy: false }],
  } as unknown as AgentAppHost;
  const run = (action: string, input: Record<string, unknown>) =>
    handleAgentApp(source, "req1", action, input, host);
  return { run, host };
}

const calls = {
  start: () => ["sessions.start", { project: "/code/app", prompt: "fix it" }] as const,
  send: () => ["sessions.send", { project: "/code/app", sessionId: "work", prompt: "go", notifyOnComplete: true }] as const,
  irgat: () => ["irgats.send", { irgat: "Server Hop", message: "disk?" }] as const,
};

function reportedTo(host: AgentAppHost, which: keyof typeof calls): unknown {
  const mock = (which === "start" ? host.start : which === "send" ? host.send : host.messageIrgat) as
    ReturnType<typeof vi.fn>;
  return mock.mock.calls[0][3];
}

it.each(Object.keys(calls) as (keyof typeof calls)[])(
  "%s from a group seat reports to the roster's main chat, not the first child",
  async (which) => {
    const irgat = createIrgat(["/code/app"]);
    updateIrgat(irgat.id, (record) => ({ ...record, sessionId: "main", childSessionIds: ["child"] }));
    const { run, host } = seat({ id: irgat.id, sessionIds: ["child", "main"] });
    await run(...calls[which]());
    expect(reportedTo(host, which)).toBe("main");
  },
);

it.each(Object.keys(calls) as (keyof typeof calls)[])(
  "%s from a group seat refuses an asked-for report when the Irgat has no main chat yet",
  async (which) => {
    const irgat = createIrgat(["/code/app"]);
    updateIrgat(irgat.id, (record) => ({ ...record, childSessionIds: ["child"] }));
    const { run } = seat({ id: irgat.id, sessionIds: ["child", "seat-1"] });
    const [action, input] = calls[which]();
    await expect(run(action, { ...input, ...(which === "start" ? { notifyOnComplete: true } : {}) }))
      .rejects.toThrow(NO_MAIN);
  },
);

it("never reports to the seat itself when irgatOf lists nothing else", async () => {
  const { run, host } = seat({ id: "irgat-x", sessionIds: ["seat-1"] });
  await run(...calls.start());
  expect((host.start as ReturnType<typeof vi.fn>).mock.calls[0][3]).toBeUndefined();
  await expect(run(...calls.send())).rejects.toThrow(NO_MAIN);
  await expect(run(...calls.irgat())).rejects.toThrow(NO_MAIN);
});

it("still starts a session with no report from a seat without a main chat", async () => {
  const irgat = createIrgat(["/code/app"]);
  const { run, host } = seat({ id: irgat.id, sessionIds: [] });
  await run("sessions.start", { project: "/code/app", prompt: "a", notifyOnComplete: false });
  await run("sessions.start", { project: "/code/app", prompt: "b", draft: true });
  // The report was only defaulted, so the start goes ahead without one.
  await run("sessions.start", { project: "/code/app", prompt: "c" });
  expect(host.start).toHaveBeenCalledTimes(3);
  for (const args of (host.start as ReturnType<typeof vi.fn>).mock.calls)
    expect(args[3]).toBeUndefined();
});
