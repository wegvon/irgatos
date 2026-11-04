// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newSession, type Block, type Session } from "../../sessions/model/session";
import { CardTrace } from "./CardTrace";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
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

function session(id: string, blocks: Block[]): Session {
  return { ...newSession("claude", "/repo"), id, title: id, blocks };
}

const turn = (text: string, patch: Partial<Block> = {}): Block => ({
  id: `u-${text}`,
  role: "user",
  text,
  startedAt: 1_000,
  durationMs: 90_000,
  ...patch,
});

it("shows the card's story and opens a step's chat", async () => {
  const onOpen = vi.fn();
  const lead = session("lead", [
    turn("Plan the release", {
      irgatSpawnedSessions: [
        { sessionId: "card", cwd: "/repo", title: "card", harness: "claude", model: "m" },
      ],
    }),
  ]);
  const card = session("card", [turn("Write the notes", { turnMetrics: { costUsd: 0.25 } })]);
  await act(async () =>
    root.render(createElement(CardTrace, { sessionId: "card", sessions: [lead, card], onOpen })),
  );
  const text = container.textContent ?? "";
  expect(text).toContain("How it went");
  expect(text).toContain("Plan the release");
  expect(text).toContain("Write the notes");
  expect(text).toContain("this card");
  expect(text).toContain("$0.25");
  expect(text).toContain("3m");
  const steps = container.querySelectorAll<HTMLButtonElement>("[data-trace-step] button");
  expect(steps).toHaveLength(2);
  // The card's own step is the dialog itself; the one above it opens.
  expect(steps[1].disabled).toBe(true);
  await act(async () => steps[0].click());
  expect(onOpen).toHaveBeenCalledWith("lead");
});

it("stays out of the way for a card with one step", async () => {
  await act(async () =>
    root.render(
      createElement(CardTrace, { sessionId: "solo", sessions: [session("solo", [turn("Alone")])] }),
    ),
  );
  expect(container.querySelector("[data-card-trace]")).toBeNull();
});
