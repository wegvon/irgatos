// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Block } from "../../model/session";
import { ApprovalControls } from "./ToolCall";

let root: Root;
let container: HTMLDivElement;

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

const ask = (extra: Partial<Block> = {}): Block => ({
  id: "a",
  role: "approval",
  text: "git push",
  approval: { requestId: 9 },
  ...extra,
});

function render(block: Block) {
  const onApproval = vi.fn();
  act(() =>
    root.render(createElement(ApprovalControls, { block, explain: false, onApproval })),
  );
  const labels = [...container.querySelectorAll("button")].map((b) => b.textContent);
  return { onApproval, labels };
}

it("offers to trust a habit, or one task run, only on their relayed approvals", () => {
  const habit = render(ask({ irgatHabit: { id: "h1", name: "Sabah", at: 0 } }));
  expect(habit.labels).toEqual(["Allow", "Always allow", "Deny"]);
  const always = [...container.querySelectorAll("button")][1];
  expect(always.title).toBe("Allow this habit to run without asking again");
  act(() => always.click());
  expect(habit.onApproval).toHaveBeenCalledWith(9, "allowAll");

  expect(render(ask({ irgatHabit: { id: "task:t1", name: "Task", at: 0 } })).labels).toEqual([
    "Allow",
    "Allow this run",
    "Deny",
  ]);
  // A request from a harness that can switch live can give the chat full access;
  // anywhere else the button would change nothing, so it is not offered.
  expect(render(ask({ approval: { requestId: 9, allowAllChat: true } })).labels).toEqual([
    "Allow",
    "Allow all in this chat",
    "Deny",
  ]);
  expect(render(ask()).labels).toEqual(["Allow", "Deny"]);
});
