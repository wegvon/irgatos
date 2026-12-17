import { useEffect, useMemo, useState } from "react";
import { findIrgat, irgatForSession, irgatLook, listIrgats } from "../../irgats/model/irgat";
import { subscribeIrgatFiles } from "../../irgats/model/irgatFiles";
import { loadHabits, type Habit } from "../../irgats/model/irgatHabits";
import { getCachedRateLimits } from "../../providers/model/rateLimitsCache";
import type { RateLimitProvider } from "../../providers/model/rateLimits";
import { usageShares } from "../../quotas/model/irgatUsageShare";
import { sessionDisplayTitle, type Session } from "../../sessions/model/session";
import { decisionKey } from "../../notifications/model/decisionUrgency";
import { useDecisionDeferrals } from "../../notifications/hooks/useDecisionDeferrals";
import { isFreeChatCwd } from "../../freechat/model/freeChatPath";
import { projectName } from "../../../shared/lib/paths";
import { loadDutyStatus, type DutyStatus } from "../../../platform/tauri/duty";
import { fleetRequests, hiddenFromFleet, snoozedRequests } from "../model/fleet";
import { noteWaiting, type LaneOf } from "../model/shift";
import type { WaitingItem } from "../ui/WaitingCard";

/** Home's shared reads, used by both the Classic and the Abotix layout. */

export const laneOf: LaneOf = (session) => {
  const irgat = irgatForSession(session.id);
  if (irgat) {
    const look = irgatLook(irgat);
    return { key: `irgat:${irgat.id}`, name: look.name, color: look.color };
  }
  return { key: `session:${session.id}`, name: sessionDisplayTitle(session.title, session.harness) };
};

/** When the turn now running in a session began. */
function turnStart(session: Session): number | undefined {
  for (let index = session.blocks.length - 1; index >= 0; index--) {
    const block = session.blocks[index];
    if (block.role === "user" && !block.draft && block.startedAt != null) return block.startedAt;
  }
  return undefined;
}

export function who(session: Session): string {
  const irgat = irgatForSession(session.id);
  return irgat ? irgatLook(irgat).name : sessionDisplayTitle(session.title, session.harness);
}

export function when(at: number, now: number): string {
  const date = new Date(at);
  const today = new Date(now).toDateString() === date.toDateString();
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return today ? time : `${date.toLocaleDateString([], { day: "numeric", month: "short" })} ${time}`;
}

const PROVIDERS: { id: RateLimitProvider; name: string }[] = [
  { id: "claude", name: "Claude" },
  { id: "codex", name: "Codex" },
];

export type PlanShare = ReturnType<typeof planShares>[number];

/** Each provider's weekly use, split between the Irgats behind it (an estimate). */
export function planShares(now: number) {
  return PROVIDERS.flatMap(({ id, name }) => {
    const limits = getCachedRateLimits(id);
    const week = limits.status === "ok" ? limits.weekly : null;
    if (!week || week.resetsAt == null) return [];
    const since = week.resetsAt - week.windowMinutes * 60_000;
    const shares = usageShares(id, "default", since).slice(0, 5);
    return [{ name, used: Math.round(week.usedPercent), shares, resetsAt: week.resetsAt, now }];
  });
}

/** Requests waiting on the user, oldest first, without the snoozed ones. */
export function useWaitingItems(sessions: readonly Session[], now: number) {
  const deferrals = useDecisionDeferrals();
  const waiting = sessions
    .filter((session) => !hiddenFromFleet(session))
    .flatMap((session) => {
      const requests = fleetRequests(session);
      // A snoozed request waits in Fleet › Sessions, not on Home.
      if (snoozedRequests(session.id, requests, deferrals, now)) return [];
      return requests.map((request) => ({ session, request }));
    });
  const items: WaitingItem[] = useMemo(() => {
    const keys = waiting.map(({ session, request }) => decisionKey(session.id, request.kind, request.requestId));
    const seen = noteWaiting(keys, now);
    return waiting.map(({ session, request }, index) => {
      const first = seen[keys[index]];
      const start = turnStart(session);
      const since = first == null ? start : start != null ? Math.max(first, start) : first;
      return {
        key: keys[index],
        session,
        request,
        who: who(session),
        project: isFreeChatCwd(session.cwd) ? "Chat" : projectName(session.cwd),
        ...(since != null ? { since } : {}),
      };
    }).sort((a, b) => (a.since ?? now) - (b.since ?? now));
    // The list is rebuilt when sessions change or the clock ticks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions, now, deferrals]);
  return { count: waiting.length, items };
}

export type IrgatHabit = { irgatId: string; habit: Habit };

/** Every Irgat's habits, read again each minute and whenever a habit file changes. */
export function useIrgatHabits(now: number): IrgatHabit[] {
  const irgats = listIrgats();
  const [habits, setHabits] = useState<IrgatHabit[]>([]);
  useEffect(() => {
    let live = true;
    const load = () => {
      void Promise.all(
        irgats.map(async (irgat) =>
          (await loadHabits(irgat.id).catch(() => [] as Habit[])).map((habit) => ({ irgatId: irgat.id, habit })),
        ),
      ).then((lists) => {
        if (live) setHabits(lists.flat());
      });
    };
    load();
    // Starting, editing or finishing a habit shows here at once, not a minute later.
    const stop = subscribeIrgatFiles(load);
    return () => {
      live = false;
      stop();
    };
    // Habits are read again each minute with the clock.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [now, irgats.length]);
  return habits;
}

/** The next few scheduled (not event-driven) habit runs. */
export function upcomingHabits(habits: readonly IrgatHabit[], now: number, max = 4): IrgatHabit[] {
  return habits
    .filter(({ habit }) => habit.enabled && habit.nextRunAt > now && habit.schedule.scheduleKind !== "event")
    .sort((a, b) => a.habit.nextRunAt - b.habit.nextRunAt)
    .slice(0, max);
}

export function irgatName(irgatId: string): string {
  const irgat = findIrgat(irgatId);
  return irgat ? irgatLook(irgat).name : "Irgat";
}

/** The 24/7 heartbeat's state, read again with the clock; null outside the app. */
export function useDutyStatus(now: number): DutyStatus | null {
  const [status, setStatus] = useState<DutyStatus | null>(null);
  useEffect(() => {
    let live = true;
    void loadDutyStatus().then((next) => {
      if (live) setStatus(next);
    });
    return () => {
      live = false;
    };
  }, [now]);
  return status;
}
