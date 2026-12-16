import { describe, expect, it } from "vitest";
import { habitSchedule } from "../../../irgats/model/irgatHabits";
import { habitScheduleInput } from "./IrgatExtras";

describe("habitScheduleInput", () => {
  it("builds schedules the Mac accepts", () => {
    expect(habitSchedule(habitScheduleInput("weekdays", "09:30", 1, ""))).toMatchObject({
      scheduleKind: "weekdays",
      time: "09:30",
    });
    expect(habitSchedule(habitScheduleInput("weekly", "18:00", 5, ""))).toMatchObject({
      scheduleKind: "weekly",
      dayOfWeek: 5,
    });
    expect(habitSchedule(habitScheduleInput("hourly", "00:15", 1, ""))).toMatchObject({
      scheduleKind: "hourly",
      minute: 15,
    });
    expect(habitSchedule(habitScheduleInput("once", "07:00", 1, "2027-01-02"))).toMatchObject({
      scheduleKind: "once",
      date: "2027-01-02",
    });
  });
});
