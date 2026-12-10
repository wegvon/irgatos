import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  resumeIrgatUsageLimit,
  switchIrgatUsageLimitAccount,
} from "../../features/irgats/model/irgatUsageLimit";
import { isIrgatSession } from "../../features/irgats/model/irgat";
import {
  providerAccountExists,
  supportsProviderAccounts,
} from "../../features/providers/model/providerAccounts";
import { exhaustedWindowResetAt } from "../../features/providers/model/rateLimits";
import {
  getAllRateLimits,
  subscribeRateLimits,
} from "../../features/providers/model/rateLimitsCache";
import {
  fetchClaudeRateLimits,
  fetchCodexRateLimits,
} from "../../features/providers/model/rateLimitsFetch";
import {
  holdAccountId,
  usageLimitRegistry,
} from "../../features/quotas/model/usageLimitStore";
import { CONTINUE_PROMPT } from "../../features/sessions/model/inFlight";
import type { Session, UsageLimit } from "../../features/sessions/model/session";
import {
  dismissSessionInterruption,
  planSessionResume,
} from "../../features/sessions/model/sessionInterruption";
import {
  USAGE_LIMIT_RESUME_GRACE_MS,
  resumeUsageLimitedSession,
  usageLimitResumeDue,
} from "../../features/sessions/model/usageLimit";
import { isLiveHarness } from "../../integrations/harness";
import {
  sessionProviderHold,
  type Submit,
} from "../controllers/sessionController";

type UsageLimitControlsOptions = {
  sessions: Session[];
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  onSubmit: (...args: Parameters<Submit>) => boolean;
};

export function useUsageLimitControls({
  sessions,
  sessionsRef,
  setSessions,
  onSubmit,
}: UsageLimitControlsOptions) {
  const usageResumingRef = useRef(new Set<string>());
  const usageResetLookups = useRef(new WeakSet<UsageLimit>());

  const onUsageLimitDismiss = useCallback((sessionId: string) => {
    setSessions((prev) =>
      prev.map((session) =>
        session.id === sessionId && session.usageLimit
          ? { ...session, usageLimit: undefined }
          : session,
      ),
    );
  }, [setSessions]);

  const onUsageLimitResumeAtReset = useCallback(
    (sessionId: string, enabled: boolean) => {
      setSessions((prev) =>
        prev.map((session) =>
          session.id === sessionId && session.usageLimit
            ? {
                ...session,
                usageLimit: { ...session.usageLimit, resumeAtReset: enabled },
              }
            : session,
        ),
      );
    },
    [setSessions],
  );

  const onUsageLimitResume = useCallback(
    (sessionId: string) => {
      const session = sessionsRef.current.find((entry) => entry.id === sessionId);
      if (!session?.usageLimit || session.busy) return;
      usageLimitRegistry.release(
        session.harness,
        holdAccountId(session.harness, session.providerAccountId, session.cwd),
      );
      if (isIrgatSession(sessionId)) {
        setSessions((prev) =>
          prev.map((entry) =>
            entry.id === sessionId ? resumeIrgatUsageLimit(entry) : entry,
          ),
        );
        return;
      }
      // Held prompts are the work to resume: send them rather than Continue.
      if (session.queuedMessages?.length) {
        setSessions((prev) =>
          prev.map((entry) =>
            entry.id === sessionId ? resumeUsageLimitedSession(entry) : entry,
          ),
        );
        return;
      }
      onUsageLimitDismiss(sessionId);
      onSubmit(sessionId, CONTINUE_PROMPT);
    },
    [onSubmit, onUsageLimitDismiss, sessionsRef, setSessions],
  );

  // Every usage limit a session runs into holds its provider for all of them.
  const heldUsageLimits = useRef(new WeakSet<UsageLimit>());
  useEffect(() => {
    const armed = new Set<string>();
    for (const session of sessions) {
      const limit = session.usageLimit;
      if (!limit || heldUsageLimits.current.has(limit)) continue;
      heldUsageLimits.current.add(limit);
      const hold = usageLimitRegistry.hold({
        harness: session.harness,
        accountId: holdAccountId(
          session.harness,
          session.providerAccountId,
          session.cwd,
        ),
        resetAt: limit.resetsAt,
        source: "session",
        sessionId: session.id,
      });
      // Unattended or queued work fires on its own once the window resets.
      if (
        hold &&
        limit.resumeAtReset == null &&
        !session.ephemeral &&
        (session.automationId || session.queuedMessages?.length)
      )
        armed.add(session.id);
    }
    if (!armed.size) return;
    setSessions((prev) =>
      prev.map((entry) => {
        const limit = entry.usageLimit;
        if (!armed.has(entry.id) || !limit || limit.resumeAtReset != null)
          return entry;
        const resetsAt =
          limit.resetsAt ??
          usageLimitRegistry.get(
            entry.harness,
            holdAccountId(entry.harness, entry.providerAccountId, entry.cwd),
          )?.resetAt;
        return {
          ...entry,
          usageLimit: {
            ...limit,
            resumeAtReset: true,
            ...(resetsAt != null ? { resetsAt } : {}),
          },
        };
      }),
    );
  }, [sessions, setSessions]);

  // An exhausted usage meter holds its provider too, with the exact reset.
  useEffect(() => {
    const sync = () => usageLimitRegistry.syncQuota(getAllRateLimits());
    sync();
    return subscribeRateLimits(sync);
  }, []);

  const onResumeInterrupted = useCallback(
    (sessionId: string) => {
      const session = sessionsRef.current.find((entry) => entry.id === sessionId);
      if (!session || session.busy) return;
      const plan = planSessionResume(session, isLiveHarness(session.harness));
      if (!plan) return;
      if (plan.releaseQueue) {
        // Like Resume queue: the paused follow-ups go once this turn ends.
        setSessions((prev) =>
          prev.map((entry) =>
            entry.id === sessionId
              ? {
                  ...entry,
                  queueStatus: "resuming",
                  queuedMessages: entry.queuedMessages?.map((message) => ({
                    ...message,
                    error: undefined,
                  })),
                }
              : entry,
          ),
        );
      }
      onSubmit(
        sessionId,
        plan.prompt,
        plan.attachments,
        plan.context ? { resumeContext: plan.context } : undefined,
      );
    },
    [onSubmit, sessionsRef, setSessions],
  );

  const onDismissInterrupted = useCallback((sessionId: string) => {
    setSessions((prev) =>
      prev.map((session) =>
        session.id === sessionId ? dismissSessionInterruption(session) : session,
      ),
    );
  }, [setSessions]);

  const onRunQueueAnyway = useCallback((sessionId: string) => {
    setSessions((prev) =>
      prev.map((session) => {
        if (session.id !== sessionId) return session;
        const hold = sessionProviderHold(session);
        return hold ? { ...session, queueHoldOverride: hold.since } : session;
      }),
    );
  }, [setSessions]);

  const onUsageLimitAccountChange = useCallback(
    (sessionId: string, accountId: string) => {
      const session = sessionsRef.current.find((entry) => entry.id === sessionId);
      if (
        !session ||
        !isIrgatSession(sessionId) ||
        !supportsProviderAccounts(session.harness) ||
        !providerAccountExists(session.harness, accountId)
      )
        return;
      setSessions((prev) =>
        prev.map((entry) =>
          entry.id === sessionId
            ? switchIrgatUsageLimitAccount(entry, accountId)
            : entry,
        ),
      );
    },
    [sessionsRef, setSessions],
  );

  const [usageLimitTick, setUsageLimitTick] = useState(0);
  useEffect(() => {
    const now = Date.now();
    const resuming = usageResumingRef.current;
    const timers: number[] = [];
    const scheduled = new Set<string>();
    let nextCheck = Number.POSITIVE_INFINITY;
    for (const session of sessions) {
      const limit = session.usageLimit;
      if (!limit?.resumeAtReset || limit.resetsAt == null) continue;
      if (!usageLimitResumeDue(session, now)) {
        nextCheck = Math.min(
          nextCheck,
          limit.resetsAt + USAGE_LIMIT_RESUME_GRACE_MS - now,
        );
        continue;
      }
      if (resuming.has(session.id)) continue;
      resuming.add(session.id);
      scheduled.add(session.id);
      timers.push(
        window.setTimeout(() => {
          resuming.delete(session.id);
          const latest = sessionsRef.current.find(
            (entry) => entry.id === session.id,
          );
          if (latest && usageLimitResumeDue(latest, Date.now())) {
            onUsageLimitResume(session.id);
          }
        }, 0),
      );
    }
    if (Number.isFinite(nextCheck)) {
      // Re-check every minute at most: timers drift while the machine sleeps.
      timers.push(
        window.setTimeout(
          () => setUsageLimitTick((tick) => tick + 1),
          Math.max(1_000, Math.min(nextCheck, 60_000)),
        ),
      );
    }
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
      for (const id of scheduled) resuming.delete(id);
    };
  }, [onUsageLimitResume, sessions, sessionsRef, usageLimitTick]);

  // The stream does not always say when the limit resets; ask the provider.
  useEffect(() => {
    for (const session of sessions) {
      const limit = session.usageLimit;
      if (!limit || limit.resetsAt != null) continue;
      if (usageResetLookups.current.has(limit)) continue;
      const fetchLimits =
        session.harness === "claude"
          ? fetchClaudeRateLimits
          : session.harness === "codex"
            ? fetchCodexRateLimits
            : undefined;
      if (!fetchLimits) continue;
      usageResetLookups.current.add(limit);
      void fetchLimits(session.providerAccountId).then((limits) => {
        const resetsAt = exhaustedWindowResetAt(limits);
        if (resetsAt == null) return;
        setSessions((prev) =>
          prev.map((entry) =>
            entry.id === session.id && entry.usageLimit === limit
              ? { ...entry, usageLimit: { ...limit, resetsAt } }
              : entry,
          ),
        );
      });
    }
  }, [sessions, setSessions]);

  return {
    onUsageLimitDismiss,
    onUsageLimitResumeAtReset,
    onUsageLimitResume,
    onResumeInterrupted,
    onDismissInterrupted,
    onRunQueueAnyway,
    onUsageLimitAccountChange,
  };
}
