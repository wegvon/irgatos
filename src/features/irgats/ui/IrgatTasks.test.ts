// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { IrgatTask } from "../model/irgatTasks";

const { change, add } = vi.hoisted(() => ({
  change: vi.fn(async () => undefined),
  add: vi.fn(async () => undefined),
}));
vi.mock("../model/irgatTasks", async (original) => {
  const actual = await original<typeof import("../model/irgatTasks")>();
  return {
    ...actual,
    taskActions: () => ({
      add,
      done: (id: string) => change("done", id),
      cancel: (id: string) => change("cancel", id),
      snooze: (id: string) => change("snooze", id),
    }),
  };
});

const { IrgatTasksList } = await import("./IrgatTasks");

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.clearAllMocks();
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

const at = new Date().toISOString();
const task = (patch: Partial<IrgatTask>): IrgatTask => ({
  id: "t",
  title: "Task",
  status: "active",
  priority: "normal",
  createdAt: at,
  updatedAt: at,
  ...patch,
});

function render(tasks: IrgatTask[] | undefined) {
  act(() => root.render(createElement(IrgatTasksList, { irgatId: "i", name: "Ops", tasks })));
}

it("groups open tasks by what they wait on, the user's turn first", () => {
  render([
    task({ id: "a", title: "Deploy fix", status: "active" }),
    task({ id: "s", title: "Check SSL", status: "waiting_time", wakeAt: new Date(Date.now() + 7_200_000).toISOString() }),
    task({ id: "u", title: "Pick DNS", status: "waiting_user", lastNote: "Cloudflare or Route 53?" }),
    task({ id: "w", title: "Review PR", status: "waiting_session", waitingOnSessionId: "x" }),
    task({ id: "d", title: "Old", status: "done", doneAt: at }),
  ]);
  const groups = [...container.querySelectorAll("section")].map((section) => section.getAttribute("aria-label"));
  expect(groups).toEqual(["Waiting on you", "Active", "Scheduled", "Waiting on session", "Recently closed"]);
  expect(container.textContent).toContain("Cloudflare or Route 53?");
  expect(container.textContent).toContain("wakes in 2h");
});

it("marks done, snoozes and cancels inline, and adds a task", async () => {
  render([task({ id: "a", title: "Deploy fix" })]);
  const row = container.querySelector('[data-irgat-task="a"]')!;
  for (const [label, kind] of [
    ["Mark done", "done"],
    ["Snooze for an hour", "snooze"],
    ["Cancel task", "cancel"],
  ]) {
    act(() => row.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
    expect(change).toHaveBeenLastCalledWith(kind, "a");
  }
  const input = container.querySelector<HTMLInputElement>('[aria-label="Add a task"]')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, "Renew domain");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => input.form!.requestSubmit());
  expect(add).toHaveBeenCalledWith("Renew domain");
});

it("shows how tasks work when there are none", () => {
  render([]);
  expect(container.textContent).toContain("Ops keeps its multi-step work");
});

it("opens a task's whole description where it sits", () => {
  const lastNote = "The old key expires Friday; staging uses the same one.\nAsk before removing it.";
  render([
    task({
      id: "a",
      title: "Rotate the deploy key on the bastion",
      target: "bastion 185.98.60.15",
      nextStep: "ssh -J bastion ubuntu@185.98.60.15 'tail -n 20 ~/.ssh/authorized_keys'",
      lastNote,
    }),
  ]);
  const row = container.querySelector('[data-irgat-task="a"]')!;
  expect(row.querySelector("[data-task-detail]")).toBeNull();
  // The title is readable on hover whether the row is open or not.
  expect(row.querySelector('[title="Rotate the deploy key on the bastion"]')).not.toBeNull();

  act(() => row.querySelector<HTMLButtonElement>('[aria-label="Show task detail"]')!.click());
  const detail = row.querySelector("[data-task-detail]")!;
  expect(detail.textContent).toContain("bastion 185.98.60.15");
  expect(detail.textContent).toContain("tail -n 20 ~/.ssh/authorized_keys");
  expect(detail.textContent).toContain(lastNote);

  act(() => row.querySelector<HTMLButtonElement>('[aria-label="Hide task detail"]')!.click());
  expect(row.querySelector("[data-task-detail]")).toBeNull();
});
