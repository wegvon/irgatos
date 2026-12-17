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
const { applyInterfaceStyle } = await import("../../settings/model/appearance");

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
  applyInterfaceStyle("classic");
  vi.unstubAllGlobals();
});

function sessions(): Session[] {
  const asking: Session = {
    ...newSession("claude", "/p/app"),
    id: "ask",
    title: "Fix login",
    blocks: [
      { id: "t", role: "tool", text: "Run a command", tool: { kind: "execute", status: "pending", title: "npm test" }, approval: { requestId: 1 } },
    ],
  };
  const busy: Session = { ...newSession("claude", "/p/app"), id: "busy", title: "Refactor", busy: true, blocks: [] };
  const done: Session = { ...newSession("claude", "/p/site"), id: "done", title: "Write docs", blocks: [] };
  return [asking, busy, done];
}

async function render(props: Partial<Parameters<typeof HomeView>[0]> = {}) {
  await act(async () => {
    root.render(
      createElement(HomeView, {
        sessions: sessions(),
        unseenFinishedIds: new Set(["done"]),
        now: Date.now(),
        onOpenSession: vi.fn(),
        ...props,
      }),
    );
  });
}

it("keeps the Classic Home in every look but Abotix", async () => {
  for (const look of ["classic", "v2", "studio"] as const) {
    applyInterfaceStyle(look);
    await render();
    expect(container.querySelector("[data-abotix-home]")).toBeNull();
    expect(container.textContent).toContain("1 thing waits on you · 1 agent working");
  }
});

it("draws the Abotix Home from live sessions and answers from it", async () => {
  applyInterfaceStyle("abotix");
  const approve = vi.fn();
  const open = vi.fn();
  await render({ onApproval: approve, onOpenSession: open });
  expect(container.querySelector("[data-abotix-home]")).not.toBeNull();
  const kpi = (label: string) => container.querySelector(`[data-kpi-value="${label}"]`)?.textContent;
  expect(kpi("Waiting on you")).toBe("1");
  expect(kpi("Working now")).toBe("1of 3 chats");
  const text = container.textContent ?? "";
  expect(text).toContain("1 thing waits on you");
  expect(text).toContain("1 finished since you looked");
  expect(text).toContain("System & service health");
  expect(container.querySelector("#abx-finished")?.textContent).toContain("Write docs");

  const decision = container.querySelector('[data-abx-decision="approval"]')!;
  expect(decision.textContent).toContain("Approval");
  const button = (label: string) =>
    [...decision.querySelectorAll("button")].find((item) => item.textContent?.includes(label))!;
  act(() => button("Allow").click());
  expect(approve).toHaveBeenCalledWith("ask", 1, "allow");
  act(() => button("Open").click());
  expect(open).toHaveBeenCalledWith("ask");
});

it("switches layout live when the look changes", async () => {
  applyInterfaceStyle("classic");
  await render();
  expect(container.querySelector("[data-abotix-home]")).toBeNull();
  await act(async () => {
    applyInterfaceStyle("abotix");
  });
  expect(container.querySelector("[data-abotix-home]")).not.toBeNull();
});
