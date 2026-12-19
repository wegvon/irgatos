// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  loadNotificationModeState,
  recordFocusSuppressed,
} from "../model/notificationMode";
import { NotificationFocusChip } from "./NotificationFocusChip";

const { main, emit } = vi.hoisted(() => ({
  main: { id: undefined as string | undefined },
  emit: vi.fn(async () => {}),
}));
vi.mock("@tauri-apps/api/event", () => ({ emit }));
vi.mock("../../irgats/model/mainIrgat", () => ({ mainIrgatId: () => main.id }));

let container: HTMLDivElement;
let root: Root;
const NOW = 1_800_000_000_000;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  localStorage.clear();
  main.id = undefined;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (item) =>
      item.textContent === label || item.getAttribute("aria-label") === label,
  );

function click(label: string) {
  const target = button(label);
  expect(target, `Button ${label}`).toBeDefined();
  act(() => target!.click());
}

function render(onOpenFleet?: () => void) {
  act(() => root.render(createElement(NotificationFocusChip, { onOpenFleet })));
}

it("picks a mode and starts a one-hour focus from the bell", () => {
  render();
  click("Notifications");
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  click("Irgats");
  expect(loadNotificationModeState().mode).toBe("irgats_only");
  click("1h");
  expect(loadNotificationModeState().focus?.until).toBe(NOW + 3_600_000);
  expect(button("Focus · 1h")).toBeDefined();
  expect(button("End focus")).toBeDefined();
  click("End focus");
  expect(loadNotificationModeState().focus).toBeNull();
});

it("offers Asistan approvals only when a main Irgat exists", () => {
  render();
  click("Notifications");
  expect(document.body.textContent).not.toContain("Allow Asistan approvals");
  act(() => root.unmount());
  main.id = "boss";
  root = createRoot(container);
  render();
  click("Notifications");
  const box = document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  act(() => box.click());
  click("Until off");
  expect(loadNotificationModeState().focus).toMatchObject({
    until: null,
    allowMainIrgat: true,
  });
});

it("shows the catch-up line, opens Fleet and dismisses it", () => {
  recordFocusSuppressed({ sessionId: "a", title: "A", kind: "finished", at: 1 });
  recordFocusSuppressed({ sessionId: "b", title: "B", kind: "input", at: 2 });
  const onOpenFleet = vi.fn();
  render(onOpenFleet);
  click("Notifications");
  expect(document.body.textContent).toContain("1 finished · 1 waiting on you");
  click("Open Fleet");
  expect(onOpenFleet).toHaveBeenCalled();
  expect(document.body.textContent).toContain("B");
  click("Dismiss");
  expect(loadNotificationModeState().suppressed).toBeNull();
});

it("closes on Escape", () => {
  render();
  click("Notifications");
  act(() => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("opens a held chat like a banner click and closes the popover", () => {
  recordFocusSuppressed({ sessionId: "s1", title: "Fix login", kind: "input", at: 1 });
  render();
  click("Notifications");
  const row = [...document.querySelectorAll("button")].find((item) =>
    item.textContent?.startsWith("Fix login"),
  );
  act(() => row!.click());
  expect(emit).toHaveBeenCalledWith("irgat:notification-click", "s1");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
