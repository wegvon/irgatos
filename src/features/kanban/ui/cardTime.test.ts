import { describe, expect, it } from "vitest";
import {
  dueAtFromDate,
  dueDateValue,
  formatDueDate,
  isDueOverdue,
} from "./cardTime";

const day = (year: number, month: number, date: number, hour = 12) =>
  new Date(year, month - 1, date, hour).getTime();

describe("due dates", () => {
  it("round-trips through the date field", () => {
    const due = dueAtFromDate("2026-03-09");
    expect(dueDateValue(due)).toBe("2026-03-09");
    expect(new Date(due).getHours()).toBe(12);
    expect(dueDateValue(undefined)).toBe("");
    expect(dueAtFromDate("")).toBe(0);
  });

  it("reads overdue from the next day on", () => {
    const due = day(2026, 3, 9);
    expect(isDueOverdue(due, day(2026, 3, 9, 23))).toBe(false);
    expect(isDueOverdue(due, day(2026, 3, 10, 1))).toBe(true);
    expect(isDueOverdue(undefined)).toBe(false);
  });

  it("names the near days and dates the rest", () => {
    const now = day(2026, 3, 9, 9);
    expect(formatDueDate(day(2026, 3, 9), now)).toBe("Today");
    expect(formatDueDate(day(2026, 3, 10), now)).toBe("Tomorrow");
    expect(formatDueDate(day(2026, 3, 8), now)).toBe("Yesterday");
    expect(formatDueDate(day(2026, 4, 2), now)).toMatch(/2/);
    expect(formatDueDate(0, now)).toBe("");
  });
});
