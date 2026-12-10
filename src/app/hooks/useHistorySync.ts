import {
  useCallback,
  useEffect,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  autoReviewSweepDone,
  idleAutoReviewIds,
  isSilentAutoReview,
  markAutoReviewSweepDone,
} from "../../features/code-pipeline/model/silentAutoReview";
import { prefetchProjectFiles } from "../../features/files/model/fileIndex";
import { normalizeProjectPath } from "../../features/projects/model/recents";
import {
  mergeProjectHistorySummary,
  replaceProjectHistory,
} from "../../features/sessions/data/sessionHistory";
import {
  listLinkedSessions,
  listSessionsByProject,
  setSessionArchived,
  shouldPersistSession,
  type SessionSummary,
} from "../../features/sessions/data/sessionStore";
import type { Session } from "../../features/sessions/model/session";
import type { WorkspaceTab } from "../../features/workspace/model/layout";
import type { SessionPersistence } from "../controllers/sessionController";
import { openSessionIds } from "../controllers/workspaceLayoutController";

type Setter<T> = Dispatch<SetStateAction<T>>;

type Options = {
  sessions: Session[];
  sessionsRef: RefObject<Session[]>;
  tabsRef: RefObject<WorkspaceTab[]>;
  sidebarCwd: string;
  sidebarCwdRef: RefObject<string>;
  gitCwd: string;
  inboxViewOpen: boolean;
  persistence: RefObject<SessionPersistence>;
  removingSessionIds: RefObject<Set<string>>;
  switchingWorktrees: RefObject<Map<string, string>>;
  turnGen: RefObject<Map<string, number>>;
  loadedProjectsRef: RefObject<ReadonlySet<string>>;
  setLoadedProjects: Setter<ReadonlySet<string>>;
  setHistory: Setter<SessionSummary[]>;
  setHistoryErrorCwd: Setter<string | null>;
  setStoredLinkedSessions: Setter<SessionSummary[]>;
};

/**
 * Keeps the sidebar's history rows in step with the store: loading a
 * project's rows, linked sessions for the Inbox, and saving changed sessions.
 */
export function useHistorySync({
  sessions,
  sessionsRef,
  tabsRef,
  sidebarCwd,
  sidebarCwdRef,
  gitCwd,
  inboxViewOpen,
  persistence,
  removingSessionIds,
  switchingWorktrees,
  turnGen,
  loadedProjectsRef,
  setLoadedProjects,
  setHistory,
  setHistoryErrorCwd,
  setStoredLinkedSessions,
}: Options) {
  const refreshHistory = useCallback(
    async (cwd: string) => {
      if (!cwd || cwd === "~") return;
      // `history` holds every visited project's rows and the sidebar filters it
      // by cwd, so a project loaded once paints from cache on the way back and
      // revalidates quietly underneath the cards already on screen. Whether the
      // first load is still pending is derived from `loadedProjects`, not
      // tracked here — a status set from this effect lands a render too late to
      // suppress the empty state.
      const key = normalizeProjectPath(cwd);
      setHistoryErrorCwd((prev) => (prev === key ? null : prev));
      try {
        let rows = await listSessionsByProject(cwd);
        // Reviewer chats older builds left in the sidebar move to Archived,
        // once per project, so a chat the user unarchives later stays put.
        const staleReviews = new Set(
          !autoReviewSweepDone(key)
            ? idleAutoReviewIds(rows, (id) =>
                sessionsRef.current.some((session) => session.id === id),
              )
            : [],
        );
        const archived = new Set<string>();
        if (staleReviews.size > 0) {
          await Promise.all(
            [...staleReviews].map((id) =>
              setSessionArchived(id, true).then(
                () => archived.add(id),
                () => undefined,
              ),
            ),
          );
          rows = rows.map((row) =>
            archived.has(row.id) ? { ...row, archived: true } : row,
          );
        }
        // A failed row is retried on the next load.
        if (archived.size === staleReviews.size) markAutoReviewSweepDone(key);
        if (cwd !== sidebarCwdRef.current) return;
        setHistory((current) => replaceProjectHistory(current, cwd, rows));
        setLoadedProjects((prev) =>
          prev.has(key) ? prev : new Set(prev).add(key),
        );
      } catch {
        if (cwd !== sidebarCwdRef.current) return;
        // A failed revalidate keeps the cached cards rather than replacing a
        // good list with an error.
        if (!loadedProjectsRef.current.has(key)) setHistoryErrorCwd(key);
      }
    },
    [
      loadedProjectsRef,
      sessionsRef,
      setHistory,
      setHistoryErrorCwd,
      setLoadedProjects,
      sidebarCwdRef,
    ],
  );

  useEffect(() => {
    void refreshHistory(sidebarCwd);
  }, [sidebarCwd, refreshHistory]);

  useEffect(() => {
    if (!inboxViewOpen) return;
    let cancelled = false;
    void listLinkedSessions()
      .then((rows) => {
        if (!cancelled) setStoredLinkedSessions(rows);
      })
      .catch(() => {
        // Already-loaded and live sessions still provide a useful fallback.
      });
    return () => {
      cancelled = true;
    };
  }, [inboxViewOpen, setStoredLinkedSessions]);

  useEffect(() => {
    prefetchProjectFiles(gitCwd);
  }, [gitCwd]);

  const persistSession = useCallback(
    (session: Session | undefined) => {
      if (
        !session ||
        !shouldPersistSession(session) ||
        isSilentAutoReview(session.id) ||
        removingSessionIds.current.has(session.id) ||
        switchingWorktrees.current.has(session.id)
      )
        return;
      void persistence.current.save(session, (summary) => {
        if (summary.cwd === sidebarCwdRef.current) {
          setHistory((current) => mergeProjectHistorySummary(current, summary));
        }
      });
    },
    [
      persistence,
      removingSessionIds,
      setHistory,
      sidebarCwdRef,
      switchingWorktrees,
    ],
  );

  useEffect(() => {
    // A running Auto Review is saved once, when it is archived.
    const skip = (sessionId: string) =>
      isSilentAutoReview(sessionId) ||
      removingSessionIds.current.has(sessionId) ||
      switchingWorktrees.current.has(sessionId);
    const delay = persistence.current.observe(sessions, {
      visibleIds: openSessionIds(tabsRef.current),
      now: Date.now(),
      skip,
      persist: persistSession,
      // A turn still running elsewhere keeps its generation to settle with.
      removed: (last) => {
        if (!last.busy) turnGen.current.delete(last.id);
      },
    });
    if (delay === undefined) return;

    const timer = window.setTimeout(() => {
      const dirty = persistence.current.takePending();
      void Promise.all(
        dirty.map(async (session) => {
          if (skip(session.id)) return;
          await persistence.current.save(session, (summary) => {
            if (summary.cwd === sidebarCwdRef.current) {
              setHistory((current) =>
                mergeProjectHistorySummary(current, summary),
              );
            }
          });
        }),
      );
    }, delay);
    return () => window.clearTimeout(timer);
  }, [
    persistSession,
    persistence,
    removingSessionIds,
    sessions,
    setHistory,
    sidebarCwdRef,
    switchingWorktrees,
    tabsRef,
    turnGen,
  ]);
  return { refreshHistory, persistSession };
}
