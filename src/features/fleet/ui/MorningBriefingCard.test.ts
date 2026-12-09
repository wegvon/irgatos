// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BriefingRun, MorningBriefing } from "../model/briefing";
import { MorningBriefingCard } from "./MorningBriefingCard";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const NOW = Date.parse("2026-12-09T08:00:00.000Z");
const run = (patch: Partial<BriefingRun>): BriefingRun => ({
  irgatId: "infra",
  irgatName: "Infra",
  irgatSessionId: "infra-chat",
  habitId: "h",
  habitName: "Nightly Health Check",
  at: NOW - 60 * 60_000,
  outcome: "quiet",
  ...patch,
});
const calm: MorningBriefing = {
  quiet: [run({}), run({ habitId: "ci", habitName: "CI watch", at: NOW - 30 * 60_000 })],
  posted: [run({ habitId: "disk", habitName: "Disk check", outcome: "posted", detail: "Disk at 91% on web-1." })],
  failed: [],
  tasksDone: 1,
  waitingUser: 0,
  pendingRequests: 0,
  attention: 0,
  next: { kind: "habit", irgatName: "Infra", title: "Nightly Health Check", at: NOW + 60 * 60_000 },
  summary: "2 routine checks quiet · 1 report posted · 1 task done",
};

function render(props: Partial<Parameters<typeof MorningBriefingCard>[0]> = {}) {
  const onOpenSession = vi.fn();
  const onJump = vi.fn();
  act(() =>
    root.render(
      createElement(MorningBriefingCard, { briefing: calm, now: NOW, onOpenSession, onJump, ...props }),
    ),
  );
  return { onOpenSession, onJump };
}
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent === label);

it("shows one calm line and what wakes next, with no attention row when nothing needs the user", () => {
  render();
  const text = container.textContent ?? "";
  expect(text).toContain("Briefing");
  expect(text).toContain("2 routine checks quiet · 1 report posted · 1 task done");
  expect(container.querySelector("[data-briefing-calm]")?.className).toContain("bg-emerald-400");
  expect(container.querySelector("[data-briefing-attention]")).toBeNull();
  expect(container.querySelector("[data-briefing-next]")?.textContent).toMatch(
    /^Next check: Infra · Nightly Health Check · \d{2}:\d{2}/,
  );
  // The pill only shows where the native heartbeat answered.
  expect(container.querySelector("[data-briefing-duty]")).toBeNull();
});

it("opens the list of checks that ran only when asked", () => {
  render();
  expect(container.querySelector("[data-briefing-runs]")).toBeNull();
  act(() => button("Which ran")!.click());
  const rows = [...container.querySelectorAll("[data-briefing-runs] li")].map((li) => li.textContent);
  expect(rows).toHaveLength(3);
  expect(rows[0]).toContain("CI watch");
  expect(rows.join("\n")).toContain("Disk at 91% on web-1.");
  expect(button("Hide")!.getAttribute("aria-expanded")).toBe("true");
  act(() => button("Hide")!.click());
  expect(container.querySelector("[data-briefing-runs]")).toBeNull();
});

it("shows the duty pill when the heartbeat is active", () => {
  render({ dutyActive: true });
  expect(container.querySelector("[data-briefing-duty]")?.textContent).toBe("24/7 Duty active");
});

it("summarises what needs the user and jumps to it in one click", () => {
  const { onOpenSession, onJump } = render({
    briefing: {
      ...calm,
      failed: [run({ habitId: "ssh", habitName: "SSH check", outcome: "failed", detail: "ssh timed out" })],
      waitingUser: 1,
      pendingRequests: 2,
      attention: 4,
      next: { kind: "task", irgatName: "Web", title: "Recheck deploy", at: NOW + 30 * 60_000 },
    },
  });
  const attention = container.querySelector("[data-briefing-attention]")!;
  expect(attention.textContent).toContain("1 task waits on you · 2 approvals or questions · 1 check failed");
  expect(container.querySelector("[data-briefing-calm]")?.className).not.toContain("bg-emerald-400");
  expect(container.querySelector('[data-briefing-failed="ssh"]')?.textContent).toContain("ssh timed out");
  act(() => button("Show tasks")!.click());
  act(() => button("Show requests")!.click());
  expect(onJump.mock.calls).toEqual([["tasks"], ["requests"]]);
  act(() => button("Open chat")!.click());
  expect(onOpenSession).toHaveBeenCalledWith("infra-chat");
  expect(container.querySelector("[data-briefing-next]")?.textContent).toContain("Next wake-up: Web · Recheck deploy");
});

it("has nothing to expand when nothing ran", () => {
  render({ briefing: { ...calm, quiet: [], posted: [], tasksDone: 0, summary: "All quiet overnight", next: undefined } });
  expect(container.textContent).toContain("All quiet overnight");
  expect(button("Which ran")).toBeUndefined();
  expect(container.querySelector("[data-briefing-next]")).toBeNull();
});
