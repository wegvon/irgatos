import {
  useEffect,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { listIrgats } from "../../features/irgats/model/irgat";
import { getSession } from "../../features/sessions/data/sessionStore";
import {
  mergeModelSettings,
  resolveModel,
} from "../../features/sessions/model/models";
import {
  sessionWorkCwd,
  type Session,
} from "../../features/sessions/model/session";
import {
  isLiveHarness,
  migrateIrgatxSession,
  probeHarnessAvailability,
  refreshHarnessCatalogs,
} from "../../integrations/harness";
import { sameSettings } from "../controllers/sessionController";

/** The Codex threads a session holds: its own and its side questions'. */
export function codexThreadIds(session: Session): Set<string> {
  const threadIds = new Set<string>();
  if (session.harness === "codex" && session.providerSessionId)
    threadIds.add(session.providerSessionId);
  for (const block of session.blocks) {
    for (const thread of block.btwThreads ?? []) {
      if (
        (thread.harness ?? session.harness) === "codex" &&
        thread.providerThreadId
      )
        threadIds.add(thread.providerThreadId);
    }
  }
  return threadIds;
}

/**
 * Moves saved Irgat Codex context into its own store whenever the roster
 * changes, and probes the harnesses this window uses once at boot.
 */
export function useHarnessBootstrap({
  sessionsRef,
  setSessions,
  irgatsSnap,
}: {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  /** The Irgat roster; a new snapshot reruns the migration. */
  irgatsSnap: unknown;
}) {
  useEffect(() => {
    let cancelled = false;
    // Retain known existing Irgat threads before hiding their original entries.
    // Sending a turn uses the same migration lock, so it can safely overlap.
    void (async () => {
      for (const irgat of listIrgats()) {
        if (cancelled) return;
        if (!irgat.sessionId) continue;
        try {
          const session =
            sessionsRef.current.find((s) => s.id === irgat.sessionId) ??
            (await getSession(irgat.sessionId));
          if (
            !session ||
            cancelled ||
            sessionsRef.current.find((s) => s.id === session.id)?.busy
          )
            continue;
          const cwd = sessionWorkCwd(session);
          if (!cwd || cwd === "~") continue;
          for (const threadId of codexThreadIds(session)) {
            if (cancelled) return;
            await migrateIrgatxSession({
              sessionId: session.id,
              threadId,
              cwd,
              providerAccountId: session.providerAccountId,
            });
          }
        } catch (error) {
          // Keep the original context intact; the next native operation retries.
          console.warn("Could not migrate saved Irgat Codex context", error);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [irgatsSnap, sessionsRef]);

  useEffect(() => {
    void probeHarnessAvailability();
    // Only the harnesses already in this window. Probing every installed CLI
    // at boot left unused agents (especially Pi) running in the background.
    const harnesses = [
      ...new Set(sessionsRef.current.map((session) => session.harness)),
    ];
    void refreshHarnessCatalogs(harnesses).then(() => {
      setSessions((prev) =>
        prev.map((session) => {
          if (!isLiveHarness(session.harness)) return session;
          const resolved = resolveModel(session.harness, session.model);
          const modelSettings = mergeModelSettings(
            resolved,
            session.modelSettings,
          );
          if (
            resolved.id === session.model &&
            sameSettings(modelSettings, session.modelSettings)
          ) {
            return session;
          }
          return { ...session, model: resolved.id, modelSettings };
        }),
      );
    });
  }, [sessionsRef, setSessions]);
}
