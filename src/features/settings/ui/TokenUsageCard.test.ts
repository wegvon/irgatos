// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TokenUsageCard } from "./TokenUsageCard";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
}));

const summary = (id: string, cwd: string) => ({
  id,
  cwd,
  harness: "claude",
  model: "opus",
  runtimeMode: "default",
  title: `Chat ${id}`,
  createdAt: 1,
  updatedAt: 2,
});

let sessions: unknown[];
let stored: Record<string, unknown>;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  sessions = [];
  stored = {};
  invoke.mockReset();
  invoke.mockImplementation(
    async (command: string, args?: { sessionId?: string }) => {
      if (command === "session_list_recent") return sessions;
      if (command === "session_get") {
        const row = stored[args?.sessionId ?? ""];
        if (row instanceof Error) throw row;
        return row ?? null;
      }
      throw new Error(`unexpected ${command}`);
    },
  );
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const render = async () => {
  await act(async () => {
    root.render(createElement(TokenUsageCard, { refreshKey: 1 }));
  });
};
const turn = (turnMetrics: unknown) => ({
  blocks: [{ role: "user", turnMetrics }],
});

it("says there is no token data instead of showing zero", async () => {
  sessions = [summary("a", "/code/alpha")];
  stored = { a: { blocks: [{ role: "user", text: "hi" }] } };
  await render();
  expect(container.textContent).toContain("No token data yet");
  expect(container.querySelector('[data-testid="token-total"]')).toBeNull();
});

it("shows totals, the biggest chats and projects, highest first", async () => {
  sessions = [
    summary("a", "/code/alpha"),
    summary("b", "/code/beta"),
    summary("c", "/code/alpha"),
    summary("d", "/code/beta"),
  ];
  stored = {
    a: turn({ inputTokens: 1_000, cacheReadTokens: 4_000 }),
    b: turn({ outputTokens: 20_000 }),
    c: turn({ inputTokens: 500 }),
    d: new Error("unreadable"),
  };
  await render();
  const text = (id: string) =>
    container.querySelector(`[data-testid="${id}"]`)?.textContent;
  expect(text("token-total")).toBe("26K");
  expect(text("token-split")).toBe(
    "Sent 1.5K · Reused from memory 4K · Saved to memory 0 · Written 20K",
  );
  expect(container.textContent).toContain("1 chat could not be read");
  expect(container.textContent).not.toContain("no token data yet");
  const rows = [...container.querySelectorAll("li")].map(
    (li) => li.textContent,
  );
  expect(rows).toEqual([
    "Chat bbeta · opus20K",
    "Chat aalpha · opus5K",
    "Chat calpha · opus500",
    "beta1 chat20K",
    "alpha2 chats5.5K",
  ]);
});

it("reports a failed read", async () => {
  invoke.mockRejectedValueOnce(new Error("store locked"));
  await render();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Couldn't read token usage: store locked",
  );
});

it("waits for a refresh key before reading", async () => {
  await act(async () => {
    root.render(createElement(TokenUsageCard, { refreshKey: undefined }));
  });
  expect(invoke).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Reading chats…");
});
