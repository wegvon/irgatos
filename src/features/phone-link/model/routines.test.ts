import { describe, expect, it } from "vitest";
import type { Habit } from "../../irgats/model/irgatHabits";
import {
  draftOf,
  habitTriggers,
  PhoneRoutines,
  schedulePreview,
  scheduleOfDraft,
  type HabitStore,
} from "./routines";
import { usageOf } from "./usage";

const daily: Habit = {
  id: "h-1",
  name: "Morning mail",
  instructions: "Read my mail",
  schedule: { scheduleKind: "daily", time: "08:30", minute: 0, dayOfWeek: 1 },
  enabled: true,
  createdAt: 1,
  nextRunAt: 100,
  runs: [{ at: 50, durationMs: 10, outcome: "posted", report: "3 new" }],
};

function fakeStore(habits: Habit[]) {
  const commands: string[][] = [];
  const store: HabitStore = {
    load: async () => habits,
    update: async (_irgat, change) => {
      const { habits: next, result } = change(habits);
      habits.splice(0, habits.length, ...next);
      return result;
    },
    add: async (_irgat, draft) => {
      const habit = { ...daily, id: "h-new", ...draft, runs: [] };
      habits.push(habit);
      return habit;
    },
    command: async (irgat, habit, command) => void commands.push([irgat, habit, command]),
    runningSince: () => undefined,
  };
  return { store, commands, habits };
}

describe("habits as routines", () => {
  it("writes each schedule kind as the app's triggers", () => {
    const at = (kind: string, extra = {}) =>
      habitTriggers({ scheduleKind: kind as never, time: "08:30", minute: 15, dayOfWeek: 3, ...extra }, "Europe/Istanbul");
    expect(at("hourly")).toEqual([{ type: "cron", expression: "15 * * * *", timeZone: "Europe/Istanbul" }]);
    expect(at("daily")[0].expression).toBe("30 8 * * *");
    expect(at("weekdays")[0].expression).toBe("30 8 * * 1-5");
    expect(at("weekly")[0].expression).toBe("30 8 * * 3");
    expect(at("once", { date: "2026-12-01" })[0]).toMatchObject({ type: "once" });
    expect(at("event", { events: ["card_done"] })).toEqual([{ type: "event", source: "irgatos", event: "card_done" }]);
  });

  it("reads the app's form back into a habit schedule", () => {
    expect(scheduleOfDraft({ kind: "cron", calendarStyle: "weekly", weekday: 5, hour: 7, minute: 5 }))
      .toMatchObject({ scheduleKind: "weekly", time: "07:05", dayOfWeek: 5 });
    expect(scheduleOfDraft({ kind: "cron", calendarStyle: "hourly", minute: 45 })).toMatchObject({ scheduleKind: "hourly", minute: 45 });
    expect(scheduleOfDraft({ kind: "cron", calendarStyle: "custom", expression: "0 9 * * 1-5" })).toMatchObject({ scheduleKind: "weekdays", time: "09:00" });
    expect(() => scheduleOfDraft({ kind: "cron", calendarStyle: "custom", expression: "*/5 * * * *" })).toThrow("can't use this schedule");
    expect(scheduleOfDraft({ kind: "keep" }, daily.schedule)).toBe(daily.schedule);
    const once = scheduleOfDraft({ kind: "once", at: new Date(2026, 11, 1, 14, 20).getTime() });
    expect(once).toMatchObject({ scheduleKind: "once", date: "2026-12-01", time: "14:20" });
  });

  it("round-trips a schedule through the form and describes it", () => {
    const draft = draftOf(daily.schedule, "UTC", 0);
    expect(draft).toMatchObject({ kind: "cron", calendarStyle: "daily", hour: 8, minute: 30 });
    expect(scheduleOfDraft(draft)).toMatchObject({ scheduleKind: "daily", time: "08:30" });
    const preview = schedulePreview({ draft }, 0);
    expect(preview.triggers[0].type).toBe("cron");
    expect(preview.summary).toBeTruthy();
    expect(preview.nextRunAt).toBeGreaterThan(0);
    expect(schedulePreview({ triggers: preview.triggers }, 0).draft.calendarStyle).toBe("daily");
  });

  it("lists, saves, edits and controls an Irgat's habits", async () => {
    const { store, commands, habits } = fakeStore([{ ...daily }]);
    const routines = new PhoneRoutines(store);
    const listed = await routines.list("ada", "i-ada");
    expect(listed.routines[0]).toMatchObject({ id: "h-1", botId: "i-ada", name: "Morning mail", instruction: "Read my mail", enabled: true, nextRunAt: 100 });
    expect(listed.runs[0]).toMatchObject({ id: "h-1-50", routineId: "h-1", status: "completed", detail: "3 new" });
    const made = await routines.save("ada", "i-ada", { name: "Standup", instruction: "Sum up", schedule: { kind: "cron", calendarStyle: "weekdays", hour: 9, minute: 0 } });
    expect(made.routine).toMatchObject({ id: "h-new", name: "Standup", triggerDescriptions: [expect.any(String)] });
    await routines.save("ada", "i-ada", { id: "h-1", name: "Mail", instruction: "Read it", schedule: { kind: "keep" } });
    expect(habits[0]).toMatchObject({ name: "Mail", instructions: "Read it", schedule: daily.schedule, nextRunAt: 100 });
    await routines.setEnabled("ada", "h-1", false);
    await routines.run("ada", "h-1");
    expect(commands).toEqual([["ada", "h-1", "pause"], ["ada", "h-1", "run"]]);
    await routines.remove("ada", "h-new");
    expect(habits.map((h) => h.id)).toEqual(["h-1"]);
    await expect(routines.save("ada", "i-ada", { name: "", instruction: "x" })).rejects.toThrow("Give it a name");
  });
});

describe("usage", () => {
  it("groups accounts by provider, the first one's windows first", () => {
    const usage = usageOf({
      at: 9,
      showRemaining: false,
      accounts: [
        { provider: "claude", title: "Claude", account: "work", tone: "ok", status: "OK", windows: [{ title: "5 hours", usedPercent: 42, resetsAt: 1000 }] },
        { provider: "claude", title: "Claude", account: "home", tone: "ok", status: "OK", windows: [{ title: "5 hours", usedPercent: 7, resetsAt: null }] },
        { provider: "devin", title: "Devin", tone: "ok", status: "OK", windows: [], extra: 4.2 },
      ] as never,
    });
    expect(usage.providers).toEqual([
      {
        id: "claude", name: "Claude", source: "irgatos", updatedAt: 9, defaultLoginProfile: "work",
        windows: [{ id: "5 hours", label: "5 hours", percent: 42, resetsAt: 1000 }],
        loginProfiles: [{ id: "claude-1", name: "home", updatedAt: 9, windows: [{ id: "5 hours", label: "5 hours", percent: 7 }] }],
      },
      { id: "devin", name: "Devin", source: "irgatos", updatedAt: 9, windows: [{ id: "extra", label: "Extra usage", percent: 0, text: "$4.20" }], loginProfiles: [] },
    ]);
    expect(usage.services.map((s) => s.id)).toEqual(["claude", "devin"]);
  });
});
