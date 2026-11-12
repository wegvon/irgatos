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
  const row = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Fix login"))!;
  act(() => row.click());
  expect(open).toHaveBeenCalledWith("ask");
});
