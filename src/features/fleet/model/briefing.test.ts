import { expect, it } from "vitest";
import type { Habit, HabitRun } from "../../irgats/model/irgatHabits";
import type { IrgatTask } from "../../irgats/model/irgatTasks";
import { attentionLine, buildMorningBriefing, type BriefingInput } from "./briefing";

const NOW = Date.parse("2026-12-09T08:00:00.000Z");
const FROM = NOW - 12 * 60 * 60_000;
const ago = (minutes: number) => NOW - minutes * 60_000;
const iso = (at: number) => new Date(at).toISOString();

const habit = (patch: Partial<Habit>): Habit => ({
  id: "h",
  name: "Nightly Health Check",
  instructions: "Look at the servers.",
  schedule: { scheduleKind: "daily", time: "03:00", minute: 0, dayOfWeek: 1 },
  enabled: true,
  createdAt: 0,
  nextRunAt: NOW + 19 * 60 * 60_000,
  ...patch,
});
const run = (minutesAgo: number, outcome: HabitRun["outcome"], extra: Partial<HabitRun> = {}): HabitRun => ({
  at: ago(minutesAgo),
  durationMs: 1_000,
  outcome,
  ...extra,
});
const task = (patch: Partial<IrgatTask>): IrgatTask => ({
  id: "t",
  title: "Check SSL renewal",
  status: "active",
  priority: "normal",
  createdAt: iso(ago(600)),
  updatedAt: iso(ago(600)),
  ...patch,
});
const input = (patch: Partial<BriefingInput>): BriefingInput => ({
  habits: [],
  tasks: [],
  pendingRequests: 0,
  from: FROM,
  now: NOW,
  ...patch,
});
const infra = { irgatId: "infra", irgatName: "Infra", irgatSessionId: "infra-chat" };

it("says all quiet when nothing ran and nothing waits", () => {
  const briefing = buildMorningBriefing(input({}));
  expect(briefing.summary).toBe("All quiet overnight");
  expect(briefing.attention).toBe(0);
  expect(briefing.next).toBeUndefined();
  expect(attentionLine(briefing)).toBe("");
});

it("counts quiet runs, posted reports and tasks done inside the window only", () => {
  const briefing = buildMorningBriefing(
    input({
      habits: [
        {
          ...infra,
          habit: habit({
            runs: [
              run(60, "quiet"),
              run(120, "posted", { report: "Disk at 91% on web-1." }),
              run(180, "quiet"),
              run(240, "skipped"),
              // Before the window: yesterday's runs are not this briefing's.
              run(13 * 60, "quiet"),
            ],
          }),
        },
        { irgatId: "ci", irgatName: "CI", habit: habit({ id: "c", name: "CI watch", runs: [run(30, "quiet")] }) },
      ],
      tasks: [
        {
          ...infra,
          tasks: [
            task({ id: "a", status: "done", doneAt: iso(ago(90)) }),
            task({ id: "b", status: "done", doneAt: iso(ago(14 * 60)) }),
            task({ id: "c", status: "failed", doneAt: iso(ago(90)) }),
          ],
        },
      ],
    }),
  );
  expect(briefing.summary).toBe("3 routine checks quiet · 1 report posted · 1 task done");
  expect(briefing.quiet.map((entry) => entry.habitName)).toEqual([
    "CI watch",
    "Nightly Health Check",
    "Nightly Health Check",
  ]);
  expect(briefing.posted[0]).toMatchObject({ irgatName: "Infra", detail: "Disk at 91% on web-1." });
  expect(briefing.attention).toBe(0);
});

it("falls back to the last outcome for habits saved before run history", () => {
  const briefing = buildMorningBriefing(
    input({ habits: [{ ...infra, habit: habit({ lastRunAt: ago(10), lastOutcome: "quiet" }) }] }),
  );
  expect(briefing.summary).toBe("1 routine check quiet");
});

it("asks for attention for waiting tasks, requests and checks still failing, not ones that recovered", () => {
  const briefing = buildMorningBriefing(
    input({
      pendingRequests: 2,
      habits: [
        {
          ...infra,
          habit: habit({ id: "still", runs: [run(20, "failed", { error: "ssh timed out" }), run(80, "quiet")] }),
        },
        { ...infra, habit: habit({ id: "recovered", runs: [run(20, "quiet"), run(80, "failed")] }) },
        // A skipped run after a failure leaves it failed.
        { ...infra, habit: habit({ id: "skipped", runs: [run(5, "skipped"), run(50, "failed")] }) },
      ],
      tasks: [{ ...infra, tasks: [task({ status: "waiting_user" }), task({ id: "x", status: "waiting_time" })] }],
    }),
  );
  expect(briefing.failed.map((entry) => entry.habitId)).toEqual(["still", "skipped"]);
  expect(briefing.failed[0]).toMatchObject({ irgatSessionId: "infra-chat", detail: "ssh timed out" });
  expect(briefing.waitingUser).toBe(1);
  expect(briefing.attention).toBe(5);
  expect(attentionLine(briefing)).toBe("1 task waits on you · 2 approvals or questions · 2 checks failed");
});

it("does not call it all quiet when nothing ran but something needs the user", () => {
  const briefing = buildMorningBriefing(input({ pendingRequests: 1 }));
  expect(briefing.summary).toBe("No routine checks ran");
  expect(attentionLine(briefing)).toBe("1 approval or question");
});

it("picks whichever enabled habit or timed task wakes soonest", () => {
  const at3 = Date.parse("2026-12-10T03:00:00.000Z");
  const base = input({
    habits: [
      { ...infra, habit: habit({ nextRunAt: at3 }) },
      { ...infra, habit: habit({ id: "off", name: "Disabled", enabled: false, nextRunAt: NOW + 60_000 }) },
      {
        ...infra,
        habit: habit({ id: "ev", name: "On push", nextRunAt: NOW + 60_000, schedule: { scheduleKind: "event" } as Habit["schedule"] }),
      },
      { irgatId: "p", irgatName: "Paused", paused: true, habit: habit({ id: "p", nextRunAt: NOW + 60_000 }) },
      { ...infra, habit: habit({ id: "once", finishedAt: ago(5), nextRunAt: NOW + 60_000 }) },
    ],
  });
  expect(buildMorningBriefing(base).next).toEqual({
    kind: "habit",
    irgatName: "Infra",
    title: "Nightly Health Check",
    at: at3,
  });
  const withTask = buildMorningBriefing({
    ...base,
    tasks: [
      {
        irgatId: "web",
        irgatName: "Web",
        tasks: [
          task({ status: "waiting_time", wakeAt: iso(NOW + 30 * 60_000), title: "Recheck deploy" }),
          task({ id: "past", status: "waiting_time", wakeAt: iso(ago(1)) }),
          task({ id: "user", status: "waiting_user", wakeAt: iso(NOW + 60_000) }),
        ],
      },
    ],
  });
  expect(withTask.next).toEqual({ kind: "task", irgatName: "Web", title: "Recheck deploy", at: NOW + 30 * 60_000 });
});
