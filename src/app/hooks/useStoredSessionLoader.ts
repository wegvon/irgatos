import {
  useCallback,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { rememberLoadedSession } from "../../features/sessions/data/sessionCache";
import {
  getSession,
  persistFingerprint,
} from "../../features/sessions/data/sessionStore";
import { useSessionSync } from "../../features/sessions/hooks/useSessionSync";
import type { Session } from "../../features/sessions/model/session";
import type { SessionPersistence } from "../controllers/sessionController";
import { bindResumedSessions } from "../model/appLifecycle";
import type { useHistorySync } from "./useHistorySync";

type StoredSessionLoaderOptions = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  persistence: RefObject<SessionPersistence>;
  removingSessionIds: RefObject<Set<string>>;
  openingSessionIds: RefObject<Set<string>>;
  loadedSessionCache: RefObject<Map<string, Session>>;
  sessionLoads: RefObject<Map<string, Promise<Session | null>>>;
  sessionLoadEpochs: RefObject<Map<string, number>>;
  activeSessionPrefetch: RefObject<Promise<Session | null> | null>;
  refreshHistory: ReturnType<typeof useHistorySync>["refreshHistory"];
  sidebarCwd: string;
};

/**
 * Brings a closed chat back from disk: one load per chat at a time, a cache
 * for chats prefetched on hover, and an epoch so a chat deleted meanwhile
 * never comes back. Also merges what another window saved.
 */
export function useStoredSessionLoader({
  sessionsRef,
  setSessions,
  persistence,
  removingSessionIds,
  openingSessionIds,
  loadedSessionCache,
  sessionLoads,
  sessionLoadEpochs,
  activeSessionPrefetch,
  refreshHistory,
  sidebarCwd,
}: StoredSessionLoaderOptions) {
  const invalidateLoadedSession = useCallback(
    (sessionId: string) => {
      openingSessionIds.current.delete(sessionId);
      loadedSessionCache.current.delete(sessionId);
      sessionLoads.current.delete(sessionId);
      sessionLoadEpochs.current.set(
        sessionId,
        (sessionLoadEpochs.current.get(sessionId) ?? 0) + 1,
      );
    },
    [loadedSessionCache, openingSessionIds, sessionLoadEpochs, sessionLoads],
  );
  // A chat open in two windows: merge what the other window saved.
  const forgetCachedSession = useCallback(
    (sessionId: string, clean?: Session) => {
      loadedSessionCache.current.delete(sessionId);
      // Adopting the stored copy is not a change to save back.
      if (clean)
        persistence.current.lastPersisted.set(
          sessionId,
          persistFingerprint(clean),
        );
    },
    [loadedSessionCache, persistence],
  );
  useSessionSync(sessionsRef, setSessions, forgetCachedSession);

  const loadStoredSession = useCallback(
    (sessionId: string): Promise<Session | null> => {
      const cached = loadedSessionCache.current.get(sessionId);
      if (cached) {
        // The cache owns closed sessions only. Transfer this reference into
        // live state instead of retaining a stale duplicate while it changes.
        loadedSessionCache.current.delete(sessionId);
        return Promise.resolve(cached);
      }

      const pending = sessionLoads.current.get(sessionId);
      if (pending) return pending;

      const epoch = sessionLoadEpochs.current.get(sessionId) ?? 0;
      const loading = getSession(sessionId)
        .then((loaded) => {
          if (
            !loaded ||
            removingSessionIds.current.has(sessionId) ||
            (sessionLoadEpochs.current.get(sessionId) ?? 0) !== epoch
          ) {
            return null;
          }
          return loaded;
        })
        .catch(() => null);
      sessionLoads.current.set(sessionId, loading);
      void loading.then(() => {
        if (sessionLoads.current.get(sessionId) === loading) {
          sessionLoads.current.delete(sessionId);
        }
      });
      return loading;
    },
    [loadedSessionCache, removingSessionIds, sessionLoadEpochs, sessionLoads],
  );

  const ensureOpenSession = useCallback(
    async (sessionId: string): Promise<Session | null> => {
      const open = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      if (open) return open;

      openingSessionIds.current.add(sessionId);
      const restored = await loadStoredSession(sessionId);
      if (!restored || removingSessionIds.current.has(sessionId)) {
        openingSessionIds.current.delete(sessionId);
        void refreshHistory(sidebarCwd);
        return null;
      }
      loadedSessionCache.current.delete(sessionId);
      const appeared = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      if (appeared) return appeared;
      bindResumedSessions([restored]);
      persistence.current.lastPersisted.set(
        restored.id,
        persistFingerprint(restored),
      );
      if (!sessionsRef.current.some((session) => session.id === restored.id)) {
        const next = [...sessionsRef.current, restored];
        sessionsRef.current = next;
        setSessions(next);
      }
      return restored;
    },
    [
      loadStoredSession,
      loadedSessionCache,
      openingSessionIds,
      persistence,
      refreshHistory,
      removingSessionIds,
      sessionsRef,
      setSessions,
      sidebarCwd,
    ],
  );

  const onPrefetchHistorySession = useCallback(
    (sessionId: string) => {
      if (
        removingSessionIds.current.has(sessionId) ||
        sessionsRef.current.some((session) => session.id === sessionId) ||
        loadedSessionCache.current.has(sessionId) ||
        sessionLoads.current.has(sessionId) ||
        activeSessionPrefetch.current
      ) {
        return;
      }
      const loading = loadStoredSession(sessionId);
      activeSessionPrefetch.current = loading;
      void loading.then((loaded) => {
        if (
          loaded &&
          !removingSessionIds.current.has(sessionId) &&
          !sessionsRef.current.some((session) => session.id === sessionId)
        ) {
          rememberLoadedSession(loadedSessionCache.current, loaded);
        }
        if (activeSessionPrefetch.current === loading) {
          activeSessionPrefetch.current = null;
        }
      });
    },
    [
      activeSessionPrefetch,
      loadStoredSession,
      loadedSessionCache,
      removingSessionIds,
      sessionLoads,
      sessionsRef,
    ],
  );

  return {
    invalidateLoadedSession,
    ensureOpenSession,
    onPrefetchHistorySession,
  };
}
