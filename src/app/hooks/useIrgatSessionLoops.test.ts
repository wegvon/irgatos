// @vitest-environment happy-dom
import { act, createElement, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { IrgatSessionCompletionBatches } from "../../features/irgats/model/irgatSessionCompletion";
import type { Session } from "../../features/sessions/model/session";

const { reveal } = vi.hoisted(() => ({ reveal: vi.fn((_id: string) => true) }));
vi.mock("../../features/irgats/model/irgatWorkspace", async (original) => ({
  ...(await original<object>()),
  revealArchivedIrgatChildSession: reveal,
}));
vi.mock("../../features/irgats/model/irgat", async (original) => ({
  ...(await original<object>()),
  isIrgatSession: (id: string) => id === "child",
}));

const { useIrgatSessionCompletions } = await import("./useIrgatSessionLoops");

let root: Root;
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

const child = {
  id: "child",
  cwd: "/code/app",
  harness: "claude",
  model: "claude:x",
  blocks: [],
} as unknown as Session;

function mount(ensureOpenSession: (id: string) => Promise<Session | null>) {
  const sessionsRef = { current: [child] };
  const setSessions = vi.fn();
  let batches!: RefObject<IrgatSessionCompletionBatches | null>;
  function Probe() {
    batches = useIrgatSessionCompletions({
      sessions: sessionsRef.current,
      sessionsRef,
      setSessions,
      turnGen: { current: new Map() },
      removingSessionIds: { current: new Set() },
      ensureOpenSession,
    });
    return null;
  }
  act(() => root.render(createElement(Probe)));
  /** One spawned session finishes after the child chat's turn ended. */
  const complete = async () => {
    const settle = batches.current!.watch({ irgatId: "child", turn: 1 }, "req-1", "worker");
    settle({
      sessionId: "worker",
      project: "/code/app",
      title: "Worker",
      status: "completed",
      originalPrompt: "fix it",
      result: "Fixed.",
      truncated: false,
    });
    batches.current!.closeInactive(() => false);
    await vi.waitFor(() => expect(ensureOpenSession).toHaveBeenCalledWith("child"));
    await Promise.resolve();
  };
  return { setSessions, complete };
}

it("brings an archived child chat back to the rail before its completion turn is queued", async () => {
  const ensure = vi.fn(async () => child);
  const { setSessions, complete } = mount(ensure);
  await complete();
  await vi.waitFor(() => expect(setSessions).toHaveBeenCalled());
  expect(reveal).toHaveBeenCalledWith("child");
  expect(reveal.mock.invocationCallOrder[0]).toBeLessThan(
    setSessions.mock.invocationCallOrder[0],
  );
});

it("leaves the archive alone when the chat cannot be opened", async () => {
  const ensure = vi.fn(async () => null);
  const { setSessions, complete } = mount(ensure);
  await complete();
  expect(reveal).not.toHaveBeenCalled();
  expect(setSessions).not.toHaveBeenCalled();
});
