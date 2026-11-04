import {
  clearDecisionDeferral,
  deferDecision,
  reminderChoices,
} from "../../notifications/model/decisionDeferrals";
import { retireDecisionNotification } from "../../notifications/model/notifications";
import { requestKeys, type FleetEntry } from "./fleet";

export type SnoozeChoice = { id: string; label: string; remindAt: number | null };

const MORNING_HOUR = 9;

function tomorrowMorning(now: number): number {
  const date = new Date(now);
  date.setDate(date.getDate() + 1);
  date.setHours(MORNING_HOUR, 0, 0, 0);
  return date.getTime();
}

/** The earliest harness deadline among the entry's questions, if any. */
export function entryDeadline(entry: Pick<FleetEntry, "requests">): number | undefined {
  let deadline: number | undefined;
  for (const request of entry.requests) {
    const at = request.kind === "question" ? request.prompt.autoResolveAt : undefined;
    if (at != null) deadline = deadline == null ? at : Math.min(deadline, at);
  }
  return deadline;
}

/**
 * Times a session's requests can be put off until. A timed question goes on
 * without an answer at its deadline, so later reminders are not offered.
 */
export function snoozeChoices(
  entry: Pick<FleetEntry, "requests">,
  now = Date.now(),
): SnoozeChoice[] {
  const deadline = entryDeadline(entry);
  const choices: SnoozeChoice[] = reminderChoices(deadline, now).map((choice, index) => ({
    id: `remind-${index}`,
    label: choice.label.replace(/^Remind me in /, "For "),
    remindAt: choice.remindAt,
  }));
  const morning = tomorrowMorning(now);
  if (deadline == null || morning < deadline)
    choices.push({ id: "tomorrow", label: "Until tomorrow morning", remindAt: morning });
  choices.push({ id: "manual", label: "Until I bring it back", remindAt: null });
  return choices;
}

/**
 * Puts every request of the session off. Nothing is answered: the agent keeps
 * waiting, and the session comes back at the reminder or with a new request.
 */
export function snoozeEntry(
  entry: Pick<FleetEntry, "sessionId" | "requests">,
  remindAt: number | null,
  now = Date.now(),
) {
  for (const key of requestKeys(entry.sessionId, entry.requests)) {
    retireDecisionNotification(key);
    deferDecision(key, remindAt, now);
  }
}

export function unsnoozeEntry(entry: Pick<FleetEntry, "sessionId" | "requests">) {
  for (const key of requestKeys(entry.sessionId, entry.requests)) clearDecisionDeferral(key);
}

export function snoozeUntilText(until: number | null, now = Date.now()): string {
  if (until == null) return "Until you bring it back";
  const date = new Date(until);
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const today = new Date(now);
  if (date.toDateString() === today.toDateString()) return `Back at ${time}`;
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (date.toDateString() === tomorrow.toDateString()) return `Back tomorrow at ${time}`;
  return `Back ${date.toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}`;
}
