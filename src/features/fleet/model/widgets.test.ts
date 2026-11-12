// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const habits = new Map<string, unknown[]>();
vi.mock("../../irgats/model/irgatHabits", async (original) => {
  const real = await original<typeof import("../../irgats/model/irgatHabits")>();
  return {
    ...real,
    loadHabits: async (id: string) => habits.get(id) ?? [],
    updateHabits: async (id: string, change: (list: unknown[]) => { habits: unknown[]; result: unknown }) => {
      const next = change(habits.get(id) ?? []);
      habits.set(id, next.habits);
      return next.result;
    },
  };
});

const { addWidget, applyWidgetUpdate, listWidgets, removeWidget, updateWidget, widgetHabitInstructions } =
  await import("./widgets");

beforeEach(() => {
  localStorage.clear();
  habits.clear();
});

describe("Home widgets", () => {
  it("are added with a habit on their Irgat that keeps them current", async () => {
    const widget = await addWidget({
      title: "Open PRs",
      instructions: "open pull requests in penduses",
      irgatId: "p",
      kind: "kpi",
      alert: "more than 5",
      schedule: { kind: "hourly", minute: 5 },
    });
    const [habit] = habits.get("p") as { id: string; instructions: string; runRequested?: boolean }[];
    expect(widget.habitId).toBe(habit.id);
    expect(habit.runRequested).toBe(true);
    expect(habit.instructions).toContain(`app widgets.update {"id":"${widget.id}","value"`);
    expect(habit.instructions).toContain("only when this holds: more than 5");
    await expect(
      addWidget({ title: "open prs", instructions: "x", irgatId: "p", kind: "kpi", schedule: { kind: "hourly", minute: 1 } }),
    ).rejects.toThrow("already exists");
    await removeWidget(widget.id);
    expect(listWidgets()).toEqual([]);
    expect(habits.get("p")).toEqual([]);
  });

  it("take only checked, clipped data from their Irgat", async () => {
    const widget = await addWidget({
      title: "Servers",
      instructions: "server health",
      irgatId: "n",
      kind: "list",
      schedule: { kind: "hourly", minute: 30 },
    });
    expect(() => updateWidget(widget.id, { items: [] }, "other")).toThrow("another Irgat");
    const next = updateWidget(
      "servers",
      {
        items: [{ label: "hawk", value: "up", status: "ok" }, { label: "" }, { label: "boss", status: "down" }],
        points: [1, "2", "x", 3],
        note: "a".repeat(300),
      },
      "n",
    );
    expect(next.items).toEqual([{ label: "hawk", value: "up", status: "ok" }, { label: "boss" }]);
    expect(next.points).toEqual([1, 2, 3]);
    expect(next.note).toHaveLength(140);
    expect(applyWidgetUpdate(next, { kind: "nope", value: undefined }).kind).toBe("list");
    expect(widgetHabitInstructions({ ...widget, alert: undefined })).toContain("Never post to the chat");
  });
});
