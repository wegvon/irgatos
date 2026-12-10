import { message } from "@tauri-apps/plugin-dialog";
import { useCallback, type RefObject } from "react";
import type {
  LinkSessionWorkItemContext,
  RemoveHistorySessionContext,
  RemoveSessionWorktreeContext,
} from "../controllers/sessionController";
import {
  linkSessionWorkItem,
  removeHistorySession,
  removeSessionWorktree,
} from "../controllers/sessionController";
import { filesInWorkspaceTabs } from "../controllers/workspaceLayoutController";
import {
  irgatForSession,
  unarchiveIrgatChildSession,
} from "../../features/irgats/model/irgat";
import { rememberIrgatStoredTitle } from "../../features/irgats/model/irgatStoredTitles";
import { rememberLoadedSession } from "../../features/sessions/data/sessionCache";
import {
  mergeProjectHistorySummary,
  summaryFromSession,
} from "../../features/sessions/data/sessionHistory";
import {
  getSession,
  persistFingerprint,
  setSessionArchived,
  setSessionPinned,
  shouldPersistSession,
  upsertSession,
} from "../../features/sessions/data/sessionStore";
import {
  formatSessionTitle,
  type LinkedWorkItem,
  type Session,
} from "../../features/sessions/model/session";
import {
  assertWorktreeFilesClosed,
  checkWorktreeRemoval,
} from "../../features/source-control/model/worktrees";
import type { FilePaneTab } from "../../features/workspace/model/layout";

type Options = Omit<RemoveHistorySessionContext, "onRemoveWorktree"> &
  Omit<
    RemoveSessionWorktreeContext,
    "onCheckWorktreeRemoval" | "checkOpenWorktreeFiles"
  > &
  LinkSessionWorkItemContext & {
    persistSession: (session: Session | undefined) => void;
    projectTerminalsRef: RefObject<{ pane: { files: FilePaneTab[] } }[]>;
  };

/** Renaming, pinning, archiving, deleting and linking history sessions. */
export function useHistorySessionActions(options: Options) {
  const {
    removingSessionIds,
    switchingWorktrees,
    deleteConfirmationPending,
    removingWorktreePaths,
    sessionsRef,
    history,
    setSessionDeleteDialog,
    invalidateLoadedSession,
    persistence,
    tabCloseScope,
    sidebarCwd,
    tabsRef,
    activeTabIdRef,
    dirtyFilesRef,
    setSessions,
    loadedSessionCache,
    sessionLoads,
    setHistory,
    setStoredLinkedSessions,
    setLinkedWorkItemPanels,
    setDirtyFiles,
    setTabs,
    activateTab,
    setComposerFocused,
    refreshHistory,
    stopSessionForRemoval,
    projectCwdRef,
    setProjectCwd,
    setRecents,
    persistSession,
    projectTerminalsRef,
  } = options;
  const onRenameHistorySession = useCallback(
    async (sessionId: string, displayTitle: string) => {
      const trimmed = displayTitle.trim();
      if (!trimmed) return;
      invalidateLoadedSession(sessionId);

      const open = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      if (open) {
        const title = formatSessionTitle(open.harness, trimmed);
        const updated = { ...open, title };
        setSessions((prev) =>
          prev.map((session) => (session.id === sessionId ? updated : session)),
        );
        loadedSessionCache.current.delete(sessionId);
        persistSession(updated);
      } else {
        const restored = await getSession(sessionId).catch(() => null);
        if (!restored) {
          void refreshHistory(sidebarCwd);
          return;
        }
        const updated = {
          ...restored,
          title: formatSessionTitle(restored.harness, trimmed),
        };
        const saved = await upsertSession(updated).catch(() => null);
        if (saved) {
          rememberLoadedSession(loadedSessionCache.current, updated);
          persistence.current.lastPersisted.set(
            sessionId,
            persistFingerprint(updated),
          );
        }
      }
      if (irgatForSession(sessionId)) {
        rememberIrgatStoredTitle(sessionId, trimmed, Date.now());
      }
      void refreshHistory(sidebarCwd);
    },
    [
      invalidateLoadedSession,
      loadedSessionCache,
      persistSession,
      persistence,
      refreshHistory,
      sessionsRef,
      setSessions,
      sidebarCwd,
    ],
  );

  const checkOpenWorktreeFiles = useCallback(
    (path: string) => {
      assertWorktreeFilesClosed(path, [
        ...filesInWorkspaceTabs(tabsRef.current),
        ...projectTerminalsRef.current.flatMap((dock) => dock.pane.files),
      ]);
    },
    [projectTerminalsRef, tabsRef],
  );

  const onCheckWorktreeRemoval = useCallback(
    async (cwd: string, path: string, force: boolean) => {
      checkOpenWorktreeFiles(path);
      await checkWorktreeRemoval(cwd, path, force);
      // Re-read UI state after the native check, before deleting sessions.
      checkOpenWorktreeFiles(path);
    },
    [checkOpenWorktreeFiles],
  );

  const onRemoveWorktree = useCallback(
    (cwd: string, path: string, force: boolean, keepSessions = false) =>
      removeSessionWorktree(
        {
          removingWorktreePaths,
          switchingWorktrees,
          onCheckWorktreeRemoval,
          sessionsRef,
          removingSessionIds,
          persistence,
          invalidateLoadedSession,
          stopSessionForRemoval,
          setSessions,
          checkOpenWorktreeFiles,
          projectCwdRef,
          setProjectCwd,
          setRecents,
          setHistory,
          setStoredLinkedSessions,
        },
        cwd,
        path,
        force,
        keepSessions,
      ),
    [
      checkOpenWorktreeFiles,
      invalidateLoadedSession,
      onCheckWorktreeRemoval,
      persistence,
      projectCwdRef,
      removingSessionIds,
      removingWorktreePaths,
      sessionsRef,
      setHistory,
      setProjectCwd,
      setRecents,
      setSessions,
      setStoredLinkedSessions,
      stopSessionForRemoval,
      switchingWorktrees,
    ],
  );

  const onRemoveHistorySession = useCallback(
    (
      sessionId: string,
      mode: "archive" | "delete",
      skipDeleteConfirm = false,
      origin: "ui" | "cli" = "ui",
    ): Promise<boolean> =>
      removeHistorySession(
        {
          removingSessionIds,
          switchingWorktrees,
          deleteConfirmationPending,
          sessionsRef,
          history,
          setSessionDeleteDialog,
          invalidateLoadedSession,
          persistence,
          tabCloseScope,
          sidebarCwd,
          tabsRef,
          activeTabIdRef,
          dirtyFilesRef,
          setSessions,
          loadedSessionCache,
          sessionLoads,
          setHistory,
          setStoredLinkedSessions,
          setDirtyFiles,
          setTabs,
          activateTab,
          setComposerFocused,
          refreshHistory,
          stopSessionForRemoval,
          onRemoveWorktree,
        },
        sessionId,
        mode,
        skipDeleteConfirm,
        origin,
      ),
    [
      removingSessionIds,
      switchingWorktrees,
      deleteConfirmationPending,
      sessionsRef,
      history,
      setSessionDeleteDialog,
      invalidateLoadedSession,
      persistence,
      tabCloseScope,
      sidebarCwd,
      tabsRef,
      activeTabIdRef,
      dirtyFilesRef,
      setSessions,
      loadedSessionCache,
      sessionLoads,
      setHistory,
      setStoredLinkedSessions,
      setDirtyFiles,
      setTabs,
      activateTab,
      setComposerFocused,
      refreshHistory,
      stopSessionForRemoval,
      onRemoveWorktree,
    ],
  );

  const onArchiveHistorySession = useCallback(
    async (sessionId: string, archived: boolean) => {
      if (archived) return onRemoveHistorySession(sessionId, "archive");
      if (removingSessionIds.current.has(sessionId)) return false;
      try {
        await setSessionArchived(sessionId, false);
        // An archived Irgat chat goes back on its rail list.
        const owner = irgatForSession(sessionId);
        if (owner) unarchiveIrgatChildSession(owner.id, sessionId);
        setHistory((current) =>
          current.map((entry) =>
            entry.id === sessionId ? { ...entry, archived: false } : entry,
          ),
        );
        return true;
      } catch (error) {
        void message(
          `Could not unarchive this conversation.\n\n${String(error)}`,
          {
            title: "Irgatos",
            kind: "error",
          },
        );
        return false;
      }
    },
    [onRemoveHistorySession, removingSessionIds, setHistory],
  );

  const onPinHistorySession = useCallback(
    async (sessionId: string, pinned: boolean) => {
      const open = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      if (open && shouldPersistSession(open)) {
        await upsertSession(open).catch(() => undefined);
      }
      await setSessionPinned(sessionId, pinned).catch(() => undefined);
      setHistory((current) => {
        const existing = current.find((entry) => entry.id === sessionId);
        if (existing) {
          return mergeProjectHistorySummary(current, { ...existing, pinned });
        }
        if (!open) return current;
        return mergeProjectHistorySummary(current, {
          ...summaryFromSession(open),
          pinned,
        });
      });
    },
    [sessionsRef, setHistory],
  );

  const onSetHistorySessionLinkedWorkItem = useCallback(
    (sessionId: string, linkedWorkItem: LinkedWorkItem | undefined) =>
      linkSessionWorkItem(
        {
          sessionsRef,
          history,
          invalidateLoadedSession,
          loadedSessionCache,
          setSessions,
          setHistory,
          setStoredLinkedSessions,
          setLinkedWorkItemPanels,
          refreshHistory,
          sidebarCwd,
        },
        sessionId,
        linkedWorkItem,
      ),
    [
      history,
      invalidateLoadedSession,
      loadedSessionCache,
      refreshHistory,
      sessionsRef,
      setHistory,
      setLinkedWorkItemPanels,
      setSessions,
      setStoredLinkedSessions,
      sidebarCwd,
    ],
  );

  const onArchiveHistorySessions = useCallback(
    async (sessionIds: readonly string[], archived: boolean) => {
      for (const sessionId of sessionIds) {
        if (!(await onArchiveHistorySession(sessionId, archived))) break;
      }
    },
    [onArchiveHistorySession],
  );

  const onPinHistorySessions = useCallback(
    async (sessionIds: readonly string[], pinned: boolean) => {
      await Promise.all(
        sessionIds.map((sessionId) => onPinHistorySession(sessionId, pinned)),
      );
    },
    [onPinHistorySession],
  );

  const onDeleteWorktreeSessions = useCallback(
    async (sessionIds: readonly string[]): Promise<boolean> => {
      for (const sessionId of sessionIds) {
        if (!(await onRemoveHistorySession(sessionId, "delete", true))) {
          return false;
        }
      }
      return true;
    },
    [onRemoveHistorySession],
  );

  const onDeleteHistorySession = useCallback(
    (sessionId: string) => onRemoveHistorySession(sessionId, "delete"),
    [onRemoveHistorySession],
  );
  return {
    onRenameHistorySession,
    checkOpenWorktreeFiles,
    onCheckWorktreeRemoval,
    onRemoveWorktree,
    onRemoveHistorySession,
    onArchiveHistorySession,
    onPinHistorySession,
    onSetHistorySessionLinkedWorkItem,
    onArchiveHistorySessions,
    onPinHistorySessions,
    onDeleteWorktreeSessions,
    onDeleteHistorySession,
  };
}
