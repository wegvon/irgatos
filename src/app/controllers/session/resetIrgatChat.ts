import type { Dispatch, RefObject, SetStateAction } from "react";
import { orchestrator } from "../../../features/orchestration/model/orchestration";
import { forgetHarnessSession, stopStreaming } from "../../../integrations/harness";
import { sessionChildHarnesses } from "../../../features/sessions/model/handoff";
import { flushSessionCheckpoint } from "../../../features/sessions/model/checkpoint";
import { type Session } from "../../../features/sessions/model/session";
import { type SessionSummary, deleteSession } from "../../../features/sessions/data/sessionStore";
import { isIrgatSession } from "../../../features/irgats/model/irgat";
import { resetIrgatSession } from "../../../features/irgats/model/irgatWorkspace";
import { SessionPersistence } from "./sessionPersistence";

export type ResetIrgatChatContext = {
  sessionsRef: RefObject<Session[]>;
  removingSessionIds: RefObject<Set<string>>;
  persistence: RefObject<SessionPersistence>;
  invalidateLoadedSession: (sessionId: string) => void;
  stopSessionForRemoval: (sessionId: string) => Promise<Session | undefined>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  setHistory: Dispatch<SetStateAction<SessionSummary[]>>;
  setStoredLinkedSessions: Dispatch<SetStateAction<SessionSummary[]>>;
  irgatViewIdRef: RefObject<string | null>;
  irgatViewRequest: RefObject<number>;
  setIrgatViewId: Dispatch<SetStateAction<string | null>>;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
  setComposerFocusToken: Dispatch<SetStateAction<number>>;
};

export async function resetIrgatChat(
  ctx: ResetIrgatChatContext,
  sessionId: string,
): Promise<void> {
  const {
    sessionsRef,
    removingSessionIds,
    persistence,
    invalidateLoadedSession,
    stopSessionForRemoval,
    setSessions,
    setHistory,
    setStoredLinkedSessions,
    irgatViewIdRef,
    irgatViewRequest,
    setIrgatViewId,
    setComposerFocused,
    setComposerFocusToken,
  } = ctx;
  const current = sessionsRef.current.find(
    (session) => session.id === sessionId,
  );
  if (!current || !isIrgatSession(sessionId))
    throw new Error("This Irgat's conversation is no longer available.");
  if (removingSessionIds.current.has(sessionId))
    throw new Error("This conversation is already being reset.");

  removingSessionIds.current.add(sessionId);
  persistence.current.pending.delete(sessionId);
  invalidateLoadedSession(sessionId);
  try {
    await resetIrgatSession(current, {
      stop: async (id) => {
        const latest = (await stopSessionForRemoval(id)) ?? current;
        const stopped = {
          ...stopStreaming(latest),
          queueStatus: "paused" as const,
        };
        sessionsRef.current = sessionsRef.current.map((session) =>
          session.id === id ? stopped : session,
        );
        setSessions(sessionsRef.current);
        return stopped;
      },
      remove: async (stopped) => {
        await Promise.all(
          sessionChildHarnesses(stopped).map((harness) =>
            forgetHarnessSession(harness, sessionId),
          ),
        );
        await flushSessionCheckpoint(sessionId);
        const imagePaths = stopped.blocks.flatMap((block) =>
          block.role === "image" && block.image ? [block.image.path] : [],
        );
        await orchestrator.deleteSession(sessionId, () =>
          deleteSession(sessionId, imagePaths),
        );
      },
      replace: (fresh) => {
        persistence.current.pending.delete(sessionId);
        persistence.current.lastPersisted.delete(sessionId);
        persistence.current.lastPersistedUserBlock.delete(sessionId);
        persistence.current.lastBoundProvider.delete(sessionId);
        invalidateLoadedSession(sessionId);
        sessionsRef.current = sessionsRef.current.map((session) =>
          session.id === sessionId ? fresh : session,
        );
        setSessions(sessionsRef.current);
        setHistory((history) =>
          history.filter((entry) => entry.id !== sessionId),
        );
        setStoredLinkedSessions((history) =>
          history.filter((entry) => entry.id !== sessionId),
        );
        if (irgatViewIdRef.current === sessionId) {
          irgatViewRequest.current += 1;
          irgatViewIdRef.current = fresh.id;
          setIrgatViewId(fresh.id);
          setComposerFocused(true);
          setComposerFocusToken((token) => token + 1);
        }
      },
    });
  } finally {
    removingSessionIds.current.delete(sessionId);
  }
}
