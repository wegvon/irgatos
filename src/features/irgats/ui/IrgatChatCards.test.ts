// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Habit } from "../model/irgatHabits";
import { parseCard, publishCardSessions } from "../model/irgatCards";
import { IrgatChatCards } from "./IrgatChatCards";

const habits = vi.hoisted(() => ({ list: [] as Habit[] }));
vi.mock("../model/irgatHabits", async (original) => ({
  ...(await original<object>()),
  loadHabits: vi.fn(async () => habits.list),
  updateHabits: vi.fn(async (_id: string, change: (list: Habit[]) => { habits: Habit[] }) => {
    habits.list = change(habits.list).habits;
  }),
}));
vi.mock("../model/irgatFiles", () => ({ subscribeIrgatFiles: () => () => {} }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => {}) }));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  habits.list = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const button = (label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (entry) => entry.textContent === label,
  )!;

const habitCard = parseCard({
  type: "habit",
  name: "Morning check",
  instructions: "Look at CI and tell me what broke.",
  schedule: { kind: "weekdays", time: "09:00" },
});

it("sends a tapped reply, and not once the conversation moved on", async () => {
  const onReply = vi.fn();
  const cards = [parseCard({ type: "choices", options: ["Yes, go", "Not now"] })];
  await act(async () =>
    root.render(createElement(IrgatChatCards, { cards, turnId: "t", irgatId: "i", onReply })),
  );
  act(() => button("Yes, go").click());
  expect(onReply).toHaveBeenCalledWith("Yes, go");
  await act(async () =>
    root.render(createElement(IrgatChatCards, { cards, turnId: "t", irgatId: "i" })),
  );
  expect(button("Not now").disabled).toBe(true);
});

it("starts a suggested habit once, remembering it came from this card", async () => {
  await act(async () =>
    root.render(createElement(IrgatChatCards, { cards: [habitCard], turnId: "t", irgatId: "i" })),
  );
  expect(container.textContent).toContain("Morning check");
  expect(container.textContent).toContain("Weekdays");
  await act(async () => button("Start").click());
  expect(habits.list).toHaveLength(1);
  expect(habits.list[0]).toMatchObject({ name: "Morning check", fromCard: "t:0", enabled: true });
  expect(container.textContent).toContain("Started");
  // Drawn again later, it still knows.
  act(() => root.unmount());
  root = createRoot(container);
  await act(async () =>
    root.render(createElement(IrgatChatCards, { cards: [habitCard], turnId: "t", irgatId: "i" })),
  );
  expect(container.textContent).toContain("Started");
  expect(container.textContent).not.toContain("No thanks");
});

it("remembers a declined habit and shows a session's current state", async () => {
  publishCardSessions(
    [{ id: "s1", title: "Fix the build", harness: "codex", busy: true, needsInput: false, lastLine: "Running tests" }],
    vi.fn(),
  );
  const cards = [habitCard, parseCard({ type: "session", sessionId: "s1" })];
  await act(async () =>
    root.render(createElement(IrgatChatCards, { cards, turnId: "u", irgatId: "i" })),
  );
  expect(container.textContent).toContain("Fix the build");
  expect(container.textContent).toContain("Working");
  expect(container.textContent).toContain("Running tests");
  act(() => button("No thanks").click());
  expect(container.textContent).toContain("Not started");
  expect(habits.list).toHaveLength(0);
  act(() =>
    publishCardSessions(
      [{ id: "s1", title: "Fix the build", harness: "codex", busy: false, needsInput: true }],
      vi.fn(),
    ),
  );
  expect(container.textContent).toContain("Waiting for you");
});
