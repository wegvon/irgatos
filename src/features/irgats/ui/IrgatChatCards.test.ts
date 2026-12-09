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
const playbook = vi.hoisted(() => ({
  text: null as string | null,
  version: 0,
  /** Another window saves this first, once, so the next save conflicts. */
  racing: undefined as string | undefined,
  saves: 0,
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (command: string, args: { path: string; text: string; expectedHash: string | null }) => {
    if (args.path !== "PLAYBOOK.md") throw new Error(`unexpected ${args.path}`);
    if (command === "irgat_read") return { text: playbook.text, hash: `h${playbook.version}` };
    if (command !== "irgat_save") throw new Error(`unexpected ${command}`);
    if (playbook.racing !== undefined) {
      playbook.text = playbook.racing;
      playbook.version++;
      playbook.racing = undefined;
    }
    if (args.expectedHash !== `h${playbook.version}`) throw "conflict";
    playbook.saves++;
    playbook.text = args.text;
    return `h${++playbook.version}`;
  }),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => {}) }));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  habits.list = [];
  Object.assign(playbook, { text: null, version: 0, racing: undefined, saves: 0 });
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

const ruleCard = parseCard({
  type: "playbook_rule",
  title: "No force push",
  section: "Safety Rules",
  rule: "Never force-push to main.",
  reason: "You corrected this today",
});

const render = async (cards = [ruleCard], turnId = "r") =>
  act(async () => root.render(createElement(IrgatChatCards, { cards, turnId, irgatId: "i" })));

const remount = async () => {
  act(() => root.unmount());
  root = createRoot(container);
  await render();
};

const ruleState = () =>
  container.querySelector("[data-irgat-card=playbook_rule]")?.getAttribute("data-rule-state");

it("shows a proposed playbook rule and saves it in one click", async () => {
  playbook.text = "# Playbook\n\n## Safety Rules\n- Ask before deploys\n\n## Deploys\n1. Build\n";
  await render();
  for (const text of ["Playbook rule", "No force push", "Safety Rules", "Never force-push to main.", "You corrected this today"])
    expect(container.textContent).toContain(text);
  expect(ruleState()).toBe("open");
  await act(async () => button("Save to Playbook").click());
  expect(playbook.text).toBe(
    "# Playbook\n\n## Safety Rules\n- Ask before deploys\n- Never force-push to main.\n\n## Deploys\n1. Build\n",
  );
  expect(container.textContent).toContain("Saved to PLAYBOOK.md");
  expect(button("Save to Playbook")).toBeUndefined();
  // Reloading the chat finds the rule in the file instead of asking again.
  await remount();
  expect(ruleState()).toBe("saved");
  expect(container.textContent).toContain("Saved to PLAYBOOK.md");
});

it("retries over a concurrent save and keeps the other window's rules", async () => {
  playbook.text = "## Safety Rules\n- Ask first\n";
  playbook.racing = "## Safety Rules\n- Ask first\n- Back up the database\n";
  await render();
  await act(async () => button("Save to Playbook").click());
  expect(playbook.text).toBe(
    "## Safety Rules\n- Ask first\n- Back up the database\n- Never force-push to main.\n",
  );
  expect(playbook.saves).toBe(1);
  expect(ruleState()).toBe("saved");
});

it("does not write a rule that is already in PLAYBOOK.md", async () => {
  playbook.text = "## Safety Rules\n- Never force-push to main.\n";
  await render();
  expect(ruleState()).toBe("saved");
  // Saved in another window while this card was open.
  playbook.text = "## Safety Rules\n- Ask first\n";
  await remount();
  expect(ruleState()).toBe("open");
  playbook.racing = "## Safety Rules\n- Ask first\n- Never force-push to main.\n";
  await act(async () => button("Save to Playbook").click());
  expect(playbook.saves).toBe(0);
  expect(playbook.text).toBe("## Safety Rules\n- Ask first\n- Never force-push to main.\n");
  expect(ruleState()).toBe("saved");
});

it("says so when PLAYBOOK.md is full, and leaves it alone", async () => {
  const full = `## Safety Rules\n${"- x\n".repeat(6_200)}`;
  playbook.text = full;
  await render();
  await act(async () => button("Save to Playbook").click());
  expect(container.textContent).toContain("over 24 KB");
  expect(ruleState()).toBe("open");
  expect(playbook.text).toBe(full);
  expect(playbook.saves).toBe(0);
});

it("dismisses a rule without touching PLAYBOOK.md, and remembers it", async () => {
  playbook.text = "## Safety Rules\n- Ask first\n";
  await render();
  act(() => button("Dismiss").click());
  expect(container.textContent).toContain("Not saved");
  expect(button("Save to Playbook")).toBeUndefined();
  await remount();
  expect(ruleState()).toBe("dismissed");
  expect(playbook.saves).toBe(0);
  expect(playbook.text).toBe("## Safety Rules\n- Ask first\n");
});
