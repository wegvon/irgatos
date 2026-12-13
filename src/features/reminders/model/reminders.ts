import type {
  AppleReminder,
  AppleRemindersAuth,
  ReminderFilter,
  ReminderLink,
  ReminderPriority,
} from "../../../platform/tauri/appleReminders";
import { formatDueDate } from "../../kanban/ui/cardTime";
import { reminderTime } from "../../sessions/model/sessionReminders";

/** The calm, fixed set of views; a picked list adds "All" for that list. */
export const REMINDER_TABS: readonly { id: ReminderFilter; label: string }[] = [
  { id: "today", label: "Today" },
  { id: "overdue", label: "Overdue" },
  { id: "upcoming", label: "Upcoming" },
  { id: "irgatos", label: "From Irgatos" },
  { id: "completed", label: "Completed" },
];

export const PRIORITY_LABEL: Record<ReminderPriority, string> = {
  none: "No priority",
  low: "Low",
  medium: "Medium",
  high: "High",
};

/** What the Reminders view shows instead of the list. */
export type SetupState =
  "ready" | "connect" | "denied" | "rebuild" | "restricted" | "unsupported";

export function setupState(status: AppleRemindersAuth | undefined): SetupState {
  switch (status) {
    case "full_access":
      return "ready";
    case "not_determined":
    case "write_only":
      return "connect";
    case "denied":
      return "denied";
    case "missing_usage_description":
      return "rebuild";
    case "restricted":
      return "restricted";
    default:
      return "unsupported";
  }
}

export type DuePresetId =
  "none" | "today" | "tonight" | "tomorrow" | "next-week";

export const DUE_PRESETS: readonly { id: DuePresetId; label: string }[] = [
  { id: "none", label: "No date" },
  { id: "today", label: "Today" },
  { id: "tonight", label: "Tonight" },
  { id: "tomorrow", label: "Tomorrow" },
  { id: "next-week", label: "Next week" },
];

export type Due = { dueAt: number; allDay: boolean };

function startOfDay(date: Date): Date {
  const day = new Date(date);
  day.setHours(0, 0, 0, 0);
  return day;
}

/**
 * A preset's due time: Today is the day itself, Tonight 20:00, Tomorrow and
 * Next week 9:00 like chat reminders. Null when it has passed or is "none".
 */
export function duePreset(id: DuePresetId, now = new Date()): Due | null {
  switch (id) {
    case "today":
      return { dueAt: startOfDay(now).getTime(), allDay: true };
    case "tonight": {
      const tonight = new Date(now);
      tonight.setHours(20, 0, 0, 0);
      return tonight.getTime() > now.getTime()
        ? { dueAt: tonight.getTime(), allDay: false }
        : null;
    }
    case "tomorrow":
    case "next-week": {
      const at = reminderTime(`reminder:${id}`, now);
      return at === null ? null : { dueAt: at, allDay: false };
    }
    default:
      return null;
  }
}

const pad = (value: number) => String(value).padStart(2, "0");

/** `YYYY-MM-DDTHH:MM` for a datetime-local input, or `YYYY-MM-DD` for a day. */
export function dueInputValue(due: Due | null): string {
  if (!due) return "";
  const date = new Date(due.dueAt);
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return due.allDay
    ? day
    : `${day}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The inverse of `dueInputValue`: a day alone is due that whole day. */
export function parseDueInput(value: string): Due | null {
  const trimmed = value.trim();
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (day) {
    const date = new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]));
    return Number.isFinite(date.getTime())
      ? { dueAt: date.getTime(), allDay: true }
      : null;
  }
  const time = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(trimmed);
  if (!time) return null;
  const date = new Date(
    Number(time[1]),
    Number(time[2]) - 1,
    Number(time[3]),
    Number(time[4]),
    Number(time[5]),
  );
  return Number.isFinite(date.getTime())
    ? { dueAt: date.getTime(), allDay: false }
    : null;
}

/** Past due, as Rust decides it: before now, or before today for a day. */
export function isOverdue(
  reminder: Pick<AppleReminder, "dueAt" | "allDay" | "completed">,
  now = Date.now(),
): boolean {
  if (reminder.completed || reminder.dueAt === null) return false;
  return reminder.allDay
    ? reminder.dueAt < startOfDay(new Date(now)).getTime()
    : reminder.dueAt < now;
}

/** "Today", "Tomorrow 9:00", "Mar 4 14:30"; "" without a date. */
export function dueLabel(
  reminder: Pick<AppleReminder, "dueAt" | "allDay">,
  now = Date.now(),
): string {
  if (reminder.dueAt === null) return "";
  const day = formatDueDate(reminder.dueAt, now);
  if (reminder.allDay) return day;
  const date = new Date(reminder.dueAt);
  return `${day} ${date.getHours()}:${pad(date.getMinutes())}`;
}

/** A short note on where a reminder came from in Irgatos, if anywhere. */
export function linkLabel(
  link: ReminderLink | null | undefined,
  irgatName?: string,
): string {
  if (!link) return "";
  if (link.kind === "session") return "Chat reminder";
  if (link.kind === "attention") return "Waiting for you";
  if (link.taskId && link.cardId)
    return `On the Board · with ${irgatName ?? "Asistan"}`;
  if (link.taskId) return `With ${irgatName ?? "Asistan"}`;
  return "On the Board";
}

export function emptyMessage(
  filter: ReminderFilter,
  listName?: string,
): string {
  switch (filter) {
    case "today":
      return "Nothing due today.";
    case "overdue":
      return "Nothing overdue.";
    case "upcoming":
      return "Nothing scheduled later.";
    case "irgatos":
      return "No chat reminders or items waiting for you.";
    case "completed":
      return "Nothing completed in the last 30 days.";
    default:
      return listName ? `${listName} is empty.` : "No open reminders.";
  }
}

/** "Synced 2 min ago", or why it has not. */
export function syncLabel(lastSyncAt: number | null, now = Date.now()): string {
  if (!lastSyncAt) return "Not synced yet";
  const minutes = Math.max(0, Math.round((now - lastSyncAt) / 60_000));
  if (minutes < 1) return "Synced just now";
  if (minutes < 60) return `Synced ${minutes} min ago`;
  return `Synced at ${new Date(lastSyncAt).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  })}`;
}
