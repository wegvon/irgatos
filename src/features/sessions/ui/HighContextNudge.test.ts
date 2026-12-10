// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HighContextNudge } from "./HighContextNudge";
import { resetContextNudgeDismissals } from "../model/contextDiet";
import type { ContextUsage } from "../model/contextUsage";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  resetContextNudgeDismissals();
  vi.restoreAllMocks();
});

function render(usage: ContextUsage | undefined, busy = false, sessionId = "s1") {
  const buildRecap = vi.fn(() => "- did things");
  act(() => {
    root.render(createElement(HighContextNudge, { sessionId, usage, busy, buildRecap }));
  });
  return buildRecap;
}

const nudge = () => container.querySelector("[data-high-context-nudge]");
const button = (label: string) =>
  [...container.querySelectorAll("button")].find(
    (b) => b.textContent === label || b.getAttribute("aria-label") === label,
  )!;

it("renders nothing for a small or busy chat", () => {
  render({ used: 20_000, window: 200_000 });
  expect(nudge()).toBeNull();
  render({ used: 124_000 }, true);
  expect(nudge()).toBeNull();
});

it("shows the warning on an idle long chat", () => {
  render({ used: 124_000 });
  expect(nudge()?.textContent).toContain("Long chat (~124K tokens)");
  expect(button("Start fresh with summary")).toBeTruthy();
});

it("copies a fresh-chat summary on click", async () => {
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const buildRecap = render({ used: 124_000 });
  expect(buildRecap).not.toHaveBeenCalled();
  await act(async () => button("Start fresh with summary").click());
  expect(write).toHaveBeenCalledWith(expect.stringContaining("- did things"));
  expect(nudge()?.textContent).toContain("Summary copied");
});

it("stays dismissed for that chat after a remount", () => {
  render({ used: 124_000 });
  act(() => button("Dismiss").click());
  expect(nudge()).toBeNull();
  act(() => root.unmount());
  root = createRoot(container);
  render({ used: 130_000 });
  expect(nudge()).toBeNull();
  render({ used: 130_000 }, false, "s2");
  expect(nudge()).not.toBeNull();
});

it("says so when the copy fails", async () => {
  vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
  render({ used: 124_000 });
  await act(async () => button("Start fresh with summary").click());
  expect(nudge()?.textContent).toContain("Could not copy the summary");
});

it("says so when the recap itself throws", async () => {
  const buildRecap = () => {
    throw new Error("bad transcript");
  };
  act(() => {
    root.render(
      createElement(HighContextNudge, {
        sessionId: "s1",
        usage: { used: 124_000 },
        busy: false,
        buildRecap,
      }),
    );
  });
  await act(async () => button("Start fresh with summary").click());
  expect(nudge()?.textContent).toContain("Could not copy the summary");
});

it("shows again when a keyed pane swaps to another chat", () => {
  const view = (sessionId: string) =>
    createElement(HighContextNudge, {
      key: sessionId,
      sessionId,
      usage: { used: 124_000 },
      busy: false,
      buildRecap: () => "",
    });
  act(() => root.render(view("s1")));
  act(() => button("Dismiss").click());
  expect(nudge()).toBeNull();
  act(() => root.render(view("s2")));
  expect(nudge()).not.toBeNull();
});
