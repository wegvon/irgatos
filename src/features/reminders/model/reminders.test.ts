import { describe, expect, it } from "vitest";
import {
  DOCK_KINDS,
  PANEL_ONLY_KINDS,
} from "../../workspace/model/surfaceDock";
import {
  REMINDER_TABS,
  dueInputValue,
  dueLabel,
  duePreset,
  emptyMessage,
  isOverdue,
  linkLabel,
  parseDueInput,
  setupState,
  syncLabel,
} from "./reminders";

/** Monday 3 March 2025, 15:00 local time. */
const NOW = new Date(2025, 2, 3, 15, 0);

describe("setup state", () => {
  it("asks to connect, points at settings, or explains a rebuild", () => {
    expect(setupState("full_access")).toBe("ready");
    expect(setupState("not_determined")).toBe("connect");
    expect(setupState("write_only")).toBe("connect");
    expect(setupState("denied")).toBe("denied");
    expect(setupState("missing_usage_description")).toBe("rebuild");
    expect(setupState("restricted")).toBe("restricted");
    expect(setupState("unsupported")).toBe("unsupported");
    expect(setupState(undefined)).toBe("unsupported");
  });
});

describe("due presets", () => {
  it("puts Today on the day, Tonight at 20:00 and Tomorrow at 9:00", () => {
    expect(duePreset("today", NOW)).toEqual({
      dueAt: new Date(2025, 2, 3).getTime(),
      allDay: true,
    });
    expect(duePreset("tonight", NOW)).toEqual({
      dueAt: new Date(2025, 2, 3, 20, 0).getTime(),
      allDay: false,
    });
    expect(duePreset("tomorrow", NOW)?.dueAt).toBe(
      new Date(2025, 2, 4, 9, 0).getTime(),
    );
    expect(duePreset("next-week", NOW)?.dueAt).toBe(
      new Date(2025, 2, 10, 9, 0).getTime(),
    );
    expect(duePreset("none", NOW)).toBeNull();
  });

  it("has no Tonight once the evening has passed", () => {
    expect(duePreset("tonight", new Date(2025, 2, 3, 21, 0))).toBeNull();
  });

  it("round-trips the date and time inputs", () => {
    const timed = {
      dueAt: new Date(2025, 2, 4, 9, 5).getTime(),
      allDay: false,
    };
    expect(dueInputValue(timed)).toBe("2025-03-04T09:05");
    expect(parseDueInput("2025-03-04T09:05")).toEqual(timed);
    const day = { dueAt: new Date(2025, 2, 4).getTime(), allDay: true };
    expect(dueInputValue(day)).toBe("2025-03-04");
    expect(parseDueInput("2025-03-04")).toEqual(day);
    expect(parseDueInput("")).toBeNull();
    expect(parseDueInput("soon")).toBeNull();
    expect(dueInputValue(null)).toBe("");
  });
});

describe("labels", () => {
  const at = (date: Date, allDay = false) => ({
    dueAt: date.getTime(),
    allDay,
    completed: false,
  });

  it("marks a timed reminder overdue once its time passes and a day once it ends", () => {
    expect(isOverdue(at(new Date(2025, 2, 3, 9, 0)), NOW.getTime())).toBe(true);
    expect(isOverdue(at(new Date(2025, 2, 3), true), NOW.getTime())).toBe(
      false,
    );
    expect(isOverdue(at(new Date(2025, 2, 2), true), NOW.getTime())).toBe(true);
    expect(
      isOverdue(
        { ...at(new Date(2025, 2, 1)), completed: true },
        NOW.getTime(),
      ),
    ).toBe(false);
    expect(
      isOverdue(
        { dueAt: null, allDay: false, completed: false },
        NOW.getTime(),
      ),
    ).toBe(false);
  });

  it("says when a reminder is due in plain words", () => {
    expect(dueLabel(at(new Date(2025, 2, 3), true), NOW.getTime())).toBe(
      "Today",
    );
    expect(dueLabel(at(new Date(2025, 2, 4, 9, 0)), NOW.getTime())).toBe(
      "Tomorrow 9:00",
    );
    expect(dueLabel({ dueAt: null, allDay: false }, NOW.getTime())).toBe("");
  });

  it("says where a reminder came from in Irgatos", () => {
    const link = { sessionId: null, cardId: null, irgatId: null, taskId: null };
    expect(linkLabel({ ...link, kind: "session", sessionId: "s1" })).toBe(
      "Chat reminder",
    );
    expect(linkLabel({ ...link, kind: "attention" })).toBe("Waiting for you");
    expect(linkLabel({ ...link, kind: "inbox", cardId: "c1" })).toBe(
      "On the Board",
    );
    expect(linkLabel({ ...link, kind: "inbox", taskId: "t1" }, "Ada")).toBe(
      "With Ada",
    );
    expect(
      linkLabel({ ...link, kind: "inbox", taskId: "t1", cardId: "c1" }),
    ).toBe("On the Board · with Asistan");
    expect(linkLabel(null)).toBe("");
  });

  it("keeps the tabs calm and fixed, with plain empty states", () => {
    expect(REMINDER_TABS.map((tab) => tab.label)).toEqual([
      "Today",
      "Overdue",
      "Upcoming",
      "From Irgatos",
      "Completed",
    ]);
    expect(emptyMessage("today")).toBe("Nothing due today.");
    expect(emptyMessage("all", "Work")).toBe("Work is empty.");
  });

  it("tells how long ago the last sync ran", () => {
    expect(syncLabel(null, NOW.getTime())).toBe("Not synced yet");
    expect(syncLabel(NOW.getTime() - 20_000, NOW.getTime())).toBe(
      "Synced just now",
    );
    expect(syncLabel(NOW.getTime() - 5 * 60_000, NOW.getTime())).toBe(
      "Synced 5 min ago",
    );
  });
});

describe("workspace panel", () => {
  it("docks Reminders beside the work, with no full page to expand to", () => {
    expect(DOCK_KINDS).toContain("reminders");
    expect(PANEL_ONLY_KINDS.has("reminders")).toBe(true);
    expect(PANEL_ONLY_KINDS.has("ideas")).toBe(false);
  });
});
