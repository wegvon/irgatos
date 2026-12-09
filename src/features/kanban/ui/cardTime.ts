import { formatRelativeTime } from "../../inbox/model/githubTasks";

export function formatCardTime(ms: number, now = Date.now()): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  if (Math.abs(now - ms) < 45_000) return "just now";
  return formatRelativeTime(new Date(ms).toISOString(), now);
}

const pad = (value: number) => String(value).padStart(2, "0");

/** The `yyyy-mm-dd` a date field shows for a due time. */
export function dueDateValue(dueAt: number | undefined): string {
  if (!dueAt) return "";
  const date = new Date(dueAt);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Midday local time on the chosen day, so a due date never drifts a day. */
export function dueAtFromDate(value: string): number {
  const [year, month, day] = value.split("-").map(Number);
  if (!year || !month || !day) return 0;
  const date = new Date(year, month - 1, day, 12);
  return Number.isNaN(date.getTime()) ? 0 : date.getTime();
}

const startOfDay = (ms: number) => {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
};

/** A due date is late from the day after it, not the evening of. */
export function isDueOverdue(dueAt: number | undefined, now = Date.now()): boolean {
  return !!dueAt && startOfDay(now) > startOfDay(dueAt);
}

/** Short due label: Today, Tomorrow, or a date; the year when it differs. */
export function formatDueDate(dueAt: number, now = Date.now()): string {
  if (!Number.isFinite(dueAt) || dueAt <= 0) return "";
  const today = startOfDay(now);
  const day = startOfDay(dueAt);
  if (day === today) return "Today";
  if (day === today + 24 * 60 * 60_000) return "Tomorrow";
  if (day === today - 24 * 60 * 60_000) return "Yesterday";
  const date = new Date(dueAt);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}
