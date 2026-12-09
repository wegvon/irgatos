// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { waitingUserTasks } from "../../irgats/hooks/useTaskLedger";
import type { IrgatTask } from "../../irgats/model/irgatTasks";
import { filterWaitingTasks, TaskAttentionCard } from "./TaskAttentionCard";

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

const task = (patch: Partial<IrgatTask>): IrgatTask => ({
  id: "t",
  title: "Task",
  status: "waiting_user",
  priority: "normal",
  createdAt: "2026-12-09T10:00:00.000Z",
  updatedAt: "2026-12-09T10:00:00.000Z",
  ...patch,
});

it("asks for attention only for tasks handed to the user, the longest waiting first", () => {
  const entries = waitingUserTasks([
    {
      irgatId: "ops",
      irgatSessionId: "ops-chat",
      irgatName: "Ops",
      color: "#f80",
      tasks: [
        task({ id: "scheduled", status: "waiting_time", wakeAt: "2026-12-09T12:00:00.000Z" }),
        task({ id: "active", status: "active" }),
        task({ id: "late", updatedAt: "2026-12-09T11:00:00.000Z" }),
        task({ id: "early", updatedAt: "2026-12-09T09:00:00.000Z" }),
      ],
    },
  ]);
  expect(entries.map((entry) => entry.task.id)).toEqual(["early", "late"]);
  expect(filterWaitingTasks(entries, "ops")).toHaveLength(2);
  expect(filterWaitingTasks(entries, "nothing")).toHaveLength(0);
});

it("shows the Irgat, the task and what the user must do, with Open chat and Mark done", () => {
  const onOpen = vi.fn();
  const onDone = vi.fn();
  const entry = {
    irgatId: "ops",
    irgatSessionId: "ops-chat",
    irgatName: "Ops",
    color: "#f80",
    task: task({ title: "Approve DNS change", target: "example.com", lastNote: "Say yes to point www at the new VM." }),
  };
  act(() =>
    root.render(
      createElement(TaskAttentionCard, { entry, now: Date.parse("2026-12-09T10:30:00.000Z"), onOpen, onDone }),
    ),
  );
  expect(container.textContent).toContain("Approve DNS change");
  expect(container.textContent).toContain("Ops · task · example.com");
  expect(container.textContent).toContain("Say yes to point www at the new VM.");
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((entry) => entry.textContent === label)!;
  act(() => button("Open chat").click());
  act(() => button("Mark done").click());
  expect(onOpen).toHaveBeenCalledTimes(1);
  expect(onDone).toHaveBeenCalledTimes(1);
});
