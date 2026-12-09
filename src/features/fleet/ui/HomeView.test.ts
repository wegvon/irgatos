// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newSession, type Session } from "../../sessions/model/session";

const invoke = vi.hoisted(() => vi.fn(async () => null));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke,
}));
vi.mock("../../irgats/model/irgatHabits", async (original) => ({
  ...(await original<typeof import("../../irgats/model/irgatHabits")>()),
  loadHabits: async () => [],
}));

const { HomeView } = await import("./HomeView");
const { saveTeamMemory } = await import("../../irgats/model/teamMemory");
const { recordOutsideActions } = await import("../../irgats/model/outsideActions");

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("shows what waits, what works, what was done outside and what everyone keeps in mind", async () => {
  const now = Date.now();
  const asking: Session = {
    ...newSession("claude", "/p/app"),
    id: "ask",
    title: "Fix login",
    blocks: [
      { id: "t", role: "tool", text: "Run a command", tool: { kind: "execute", status: "pending", title: "npm test" }, approval: { requestId: 1 } },
    ],
  };
  const busy: Session = { ...newSession("claude", "/p/app"), id: "busy", title: "Refactor", busy: true, blocks: [] };
  saveTeamMemory("- 2026-11-12 · Speak Turkish · saved by Asistan\n");
  recordOutsideActions([{ at: now, who: "Penduses", sessionId: "x", what: "gh pr create", targets: ["new PR in penduses"] }]);
  const open = vi.fn();
  await act(async () => {
    root.render(createElement(HomeView, { sessions: [asking, busy], unseenFinishedIds: new Set(), now, onOpenSession: open }));
  });
  const text = container.textContent ?? "";
  expect(text).toContain("1 thing waits on you · 1 agent working");
  expect(text).toContain("Waiting on you");
  expect(text).toContain("Working now");
  expect(text).toContain("new PR in penduses");
  expect(text).toContain("Speak Turkish");
  expect(text).toContain("No widgets yet");
  const briefing = container.querySelector("[data-home-briefing]")!;
  expect(briefing.textContent).toContain("No routine checks ran");
  expect(briefing.textContent).toContain("1 approval or question");
  // Outside the app there is no native heartbeat to vouch for.
  expect(briefing.querySelector("[data-briefing-duty]")).toBeNull();
  const row = [...container.querySelectorAll("button")].find((b) => b.textContent === "Open chat")!;
  act(() => row.click());
  expect(open).toHaveBeenCalledWith("ask");
});

it("answers the waiting card with A, moves with J and lays out each agent's stretch", async () => {
  const now = Date.now();
  const hour = 60 * 60_000;
  const first: Session = {
    ...newSession("claude", "/p/app"),
    id: "one",
    title: "Deploy",
    busy: true,
    blocks: [
      { id: "u", role: "user", text: "ship it", startedAt: now - 3 * hour, turnMetrics: { costUsd: 1.5 } },
      { id: "r", role: "tool", text: "Read package.json", tool: { kind: "read", status: "completed", title: "Read package.json", preview: { kind: "read", path: "/p/app/package.json" } } },
      { id: "m", role: "tool", text: "mcp__Gmail__search_threads", tool: { kind: "other", status: "failed", title: "mcp__Gmail__search_threads" } },
      { id: "t", role: "tool", text: "Run a command", tool: { kind: "execute", status: "pending", title: "npm publish" }, approval: { requestId: 7 } },
    ],
  };
  const second: Session = {
    ...newSession("claude", "/p/site"),
    id: "two",
    title: "Docs",
    blocks: [
      { id: "u2", role: "user", text: "write docs", startedAt: now - 2 * hour, durationMs: 20 * 60_000 },
      { id: "t2", role: "tool", text: "Run a command", tool: { kind: "execute", status: "pending", title: "rm -rf dist" }, approval: { requestId: 9 } },
    ],
  };
  const approve = vi.fn();
  await act(async () => {
    root.render(
      createElement(HomeView, {
        sessions: [first, second],
        unseenFinishedIds: new Set(),
        now,
        onOpenSession: vi.fn(),
        onApproval: approve,
      }),
    );
  });
  const text = container.textContent ?? "";
  expect(text).toContain("What each agent did");
  expect(text).toContain("Waiting on you · 2");
  expect(text).toContain("If you allow:");
  expect(text).toContain("If you deny:");
  expect(text).toContain("What it did");
  expect(text).toContain("$1.50");
  expect(container.querySelector('[data-shift-lane="Deploy"]')).not.toBeNull();
  expect(container.querySelector('[data-shift-tool="Gmail"]')?.textContent).toContain("1 failed");
  const home = container.querySelector<HTMLElement>("[data-fleet-home]")!;
  const press = (key: string) =>
    act(() => {
      home.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    });
  const focused = () => container.querySelector("[data-home-waiting] header strong")?.textContent;
  const start = focused();
  press("j");
  expect(focused()).not.toBe(start);
  press("a");
  const answered = start === "Deploy" ? ["two", 9] : ["one", 7];
  expect(approve).toHaveBeenCalledWith(answered[0], answered[1], "allow");
});

it("ignores A typed into a field on Home", async () => {
  const now = Date.now();
  const asking: Session = {
    ...newSession("claude", "/p/app"),
    id: "ask",
    blocks: [
      { id: "u", role: "user", text: "go", startedAt: now - 60_000 },
      { id: "t", role: "tool", text: "Run a command", tool: { kind: "execute", status: "pending", title: "npm test" }, approval: { requestId: 1 } },
    ],
  };
  const approve = vi.fn();
  await act(async () => {
    root.render(createElement(HomeView, { sessions: [asking], unseenFinishedIds: new Set(), now, onOpenSession: vi.fn(), onApproval: approve }));
  });
  const input = document.createElement("input");
  container.querySelector("[data-fleet-home]")!.append(input);
  act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
  });
  expect(approve).not.toHaveBeenCalled();
});
