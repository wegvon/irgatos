import type { ProviderRateLimits } from "../../providers/model/rateLimits";

/**
 * Work nobody is waiting for (habits) stops once a plan window is this full,
 * so the last few percent stay for what the user asks themselves.
 */
export const HABIT_RESERVE_PERCENT = 95;

/**
 * When the fullest window at or past `percent` resets, if one is and its
 * reset is still ahead (a stale reading past its reset does not count).
 */
export function nearLimitResetAt(
  limits: ProviderRateLimits | undefined,
  percent = HABIT_RESERVE_PERCENT,
  now = Date.now(),
): number | null {
  if (!limits || limits.status !== "ok") return null;
  let latest: number | null = null;
  for (const window of [limits.session, limits.weekly, limits.monthly]) {
    if (!window || window.resetsAt == null || window.resetsAt <= now) continue;
    if (window.usedPercent < percent) continue;
    latest = Math.max(latest ?? 0, window.resetsAt);
  }
  return latest;
}
