import { useEffect, useMemo, useRef, useState } from "react";
import { setsEqual } from "../controllers/sessionController";
import {
  sessionNeedsInput,
  type Session,
} from "../../features/sessions/model/session";
import { sessionInterruption } from "../../features/sessions/model/sessionInterruption";
import { countNeedsYou } from "../../features/fleet/model/fleet";
import { useDecisionDeferrals } from "../../features/notifications/hooks/useDecisionDeferrals";
import { useHabitApprovals } from "../../features/irgats/hooks/useHabitApprovals";

/** Sessions with a running turn, plus the orchestration leads they work for. */
export function busySessionIdsOf(sessions: readonly Session[]): Set<string> {
  const ids = new Set<string>();
  for (const session of sessions) {
    if (session.busy) {
      ids.add(session.id);
      if (session.orchestrationLeadId) ids.add(session.orchestrationLeadId);
    }
  }
  return ids;
}

/** Sessions waiting on the user, plus the orchestration leads they work for. */
export function approvalSessionIdsOf(sessions: readonly Session[]): Set<string> {
  const ids = new Set<string>();
  for (const session of sessions) {
    if (sessionNeedsInput(session)) {
      ids.add(session.id);
      if (session.orchestrationLeadId) ids.add(session.orchestrationLeadId);
    }
  }
  return ids;
}

export function interruptedSessionIdsOf(
  sessions: readonly Session[],
): Set<string> {
  const ids = new Set<string>();
  for (const session of sessions) {
    if (sessionInterruption(session)) ids.add(session.id);
  }
  return ids;
}

/** Keeps the previous set's identity while its members stay the same. */
function useStableSetRef(next: Set<string>) {
  const ref = useRef(next);
  if (!setsEqual(ref.current, next)) {
    ref.current = next;
  }
  return ref;
}

/** Busy, waiting and interrupted session ids, stable across streamed batches. */
export function useSessionStatusSets(sessions: Session[]) {
  const busySessionIds = useStableSetRef(
    useMemo(() => busySessionIdsOf(sessions), [sessions]),
  ).current;
  const approvalSessionIds = useStableSetRef(
    useMemo(() => approvalSessionIdsOf(sessions), [sessions]),
  ).current;
  const interruptedSessionIdsRef = useStableSetRef(
    useMemo(() => interruptedSessionIdsOf(sessions), [sessions]),
  );
  return {
    busySessionIds,
    approvalSessionIds,
    interruptedSessionIds: interruptedSessionIdsRef.current,
    interruptedSessionIdsRef,
  };
}

/** The Fleet badge: requests waiting on the user, minus snoozed ones. */
export function useFleetNeedsYouCount(fleetSessions: readonly Session[]) {
  const habitApprovals = useHabitApprovals();
  // Snoozed requests stay out of the badge until they come back.
  const decisionDeferrals = useDecisionDeferrals();
  const [deferralClock, setDeferralClock] = useState(Date.now);
  useEffect(() => {
    const next = Object.values(decisionDeferrals)
      .map((deferral) => deferral.remindAt)
      .filter((at): at is number => at != null && at > Date.now())
      .sort((a, b) => a - b)[0];
    if (next == null) return;
    const timer = window.setTimeout(
      () => setDeferralClock(Date.now()),
      Math.min(next - Date.now() + 500, 24 * 60 * 60 * 1000),
    );
    return () => window.clearTimeout(timer);
  }, [decisionDeferrals, deferralClock]);
  const fleetNeedsYouCount = useMemo(
    () =>
      countNeedsYou(
        fleetSessions,
        decisionDeferrals,
        // Never behind the wall clock; the timer re-counts once a snooze
        // runs out.
        Math.max(deferralClock, Date.now()),
      ) + habitApprovals.length,
    [fleetSessions, habitApprovals, decisionDeferrals, deferralClock],
  );
  return { habitApprovals, decisionDeferrals, fleetNeedsYouCount };
}
