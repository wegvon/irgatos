import {
  filesInWorkspaceTabs,
  confirmDiscardUnsaved,
} from "../workspaceLayoutController";
import { message } from "@tauri-apps/plugin-dialog";
import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  type WorkspaceTab,
  isFilesystemTab,
  newTab,
} from "../../../features/workspace/model/layout";
import { orchestrator } from "../../../features/orchestration/model/orchestration";
import { pathKey } from "../../../shared/lib/paths";
import {
  sessionDisplayTitle,
  type Session,
} from "../../../features/sessions/model/session";
import {
  shouldPersistSession,
  type SessionSummary,
} from "../../../features/sessions/data/sessionStore";
import {
  listWorktrees,
  worktreeSessionIds,
} from "../../../features/source-control/model/worktrees";
import {
  looksLikeProject,
  normalizeProjectPath,
} from "../../../features/projects/model/recents";
import { irgatForSession } from "../../../features/irgats/model/irgat";
import { isFreeChatSession } from "../../../features/freechat/model/freeChat";
import { releaseOrchestrationWorker } from "../../../features/orchestration/model/orchestrationWorkspace";
import type { SessionDeleteChoice } from "../../../features/sessions/ui/DeleteSessionDialog";
import { confirmCloseTerminals } from "../../../features/terminal/model/terminalClose";
import { createSessionRemover } from "../../../features/sessions/model/sessionRemoval";
import { rememberLoadedSession } from "../../../features/sessions/data/sessionCache";
import {
  mergeHistorySummary,
  summaryFromSession,
} from "../../../features/sessions/data/sessionHistory";
import { forgetConversations } from "../../../features/projects/model/lastConversation";
import { syncIrgatChildRemoval } from "../../../features/irgats/model/irgatWorkspace";
import type { LinkedSessionUpdate } from "../../../features/inbox/model/linkedSessionUpdates";
import { SessionPersistence } from "./sessionPersistence";

export type RemoveHistorySessionContext = {
  removingSessionIds: RefObject<Set<string>>;
  switchingWorktrees: RefObject<Map<string, string>>;
  deleteConfirmationPending: RefObject<boolean>;
  sessionsRef: RefObject<Session[]>;
  history: SessionSummary[];
  setSessionDeleteDialog: Dispatch<
    SetStateAction<
      | {
          title: string;
          unusedWorktree?: string;
          resolve: (choice: SessionDeleteChoice) => void;
        }
      | undefined
    >
  >;
  invalidateLoadedSession: (sessionId: string) => void;
  persistence: RefObject<SessionPersistence>;
  tabCloseScope: "project";
  sidebarCwd: string;
  tabsRef: RefObject<WorkspaceTab[]>;
  activeTabIdRef: RefObject<string>;
  dirtyFilesRef: RefObject<Set<string>>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  loadedSessionCache: RefObject<Map<string, Session>>;
  sessionLoads: RefObject<Map<string, Promise<Session | null>>>;
  setHistory: Dispatch<SetStateAction<SessionSummary[]>>;
  setStoredLinkedSessions: Dispatch<SetStateAction<SessionSummary[]>>;
  setDirtyFiles: Dispatch<SetStateAction<Set<string>>>;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
  activateTab: (
    id: string,
    paneId?: string,
    reason?: "session" | "workspace",
  ) => void;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
  refreshHistory: (cwd: string) => Promise<void>;
  stopSessionForRemoval: (sessionId: string) => Promise<Session | undefined>;
  onRemoveWorktree: (
    cwd: string,
    path: string,
    force: boolean,
    keepSessions?: boolean,
  ) => Promise<void>;
};

export async function removeHistorySession(
  ctx: RemoveHistorySessionContext,
  sessionId: string,
  mode: "archive" | "delete",
  skipDeleteConfirm = false,
  origin: "ui" | "cli" = "ui",
): Promise<boolean> {
  const {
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
  } = ctx;
  if (
    removingSessionIds.current.has(sessionId) ||
    switchingWorktrees.current.has(sessionId) ||
    deleteConfirmationPending.current
  )
    return false;
  const open = sessionsRef.current.find((session) => session.id === sessionId);
  const summary = history.find((entry) => entry.id === sessionId);
  const seed = open ?? summary;
  const label = seed
    ? sessionDisplayTitle(seed.title, seed.harness)
    : "this session";
  removingSessionIds.current.add(sessionId);
  let deleteWorktreePath: string | undefined;
  if (mode === "delete" && !skipDeleteConfirm) {
    deleteConfirmationPending.current = true;
    let unusedWorktree: string | undefined;
    if (seed?.worktreeCwd) {
      try {
        const { worktrees } = await listWorktrees(seed.cwd);
        const tree = worktrees.find(
          (entry) => pathKey(entry.path) === pathKey(seed.worktreeCwd!),
        );
        if (
          tree &&
          !tree.isMain &&
          !tree.locked &&
          tree.branch &&
          worktreeSessionIds(tree, sessionsRef.current).every(
            (id) => id === sessionId,
          )
        )
          unusedWorktree = tree.path;
      } catch {
        // A failed lookup must never offer filesystem cleanup.
      }
    }
    // Deleting can't be undone, so it always asks, like chats and Irgats.
    const choice = await new Promise<SessionDeleteChoice>((resolve) => {
      setSessionDeleteDialog({ title: label, unusedWorktree, resolve });
    });
    deleteConfirmationPending.current = false;
    if (!choice.confirmed) {
      removingSessionIds.current.delete(sessionId);
      return false;
    }
    if (choice.deleteWorktree) deleteWorktreePath = unusedWorktree;
  }
  invalidateLoadedSession(sessionId);
  persistence.current.pending.delete(sessionId);
  try {
    const remover = createSessionRemover({
      mode,
      preserveOpenFiles: origin === "cli",
      scope: tabCloseScope,
      replacement: {
        harness: seed?.harness ?? "cursor",
        cwd: seed?.cwd ?? sidebarCwd,
        model: seed?.model,
        runtimeMode: seed?.runtimeMode,
        modelSettings: open?.modelSettings,
      },
      workspace: {
        snapshot: () => ({
          tabs: tabsRef.current,
          sessions: sessionsRef.current,
          activeTabId: activeTabIdRef.current,
          dirtyFiles: dirtyFilesRef.current,
        }),
        apply: (change) => {
          if (change.type === "stopped") {
            const next = sessionsRef.current.map((session) =>
              session.id === sessionId ? change.session : session,
            );
            sessionsRef.current = next;
            setSessions(next);
            return;
          }

          if (change.type === "orchestrationReleased") {
            const released = sessionsRef.current.map((session) =>
              releaseOrchestrationWorker(session, change.leadId),
            );
            sessionsRef.current = released;
            setSessions(released);
            for (const [id, cached] of loadedSessionCache.current) {
              if (releaseOrchestrationWorker(cached, change.leadId) !== cached)
                invalidateLoadedSession(id);
            }
            // Pending reads may still carry the deleted lead's ownership.
            for (const id of sessionLoads.current.keys()) {
              invalidateLoadedSession(id);
            }
            for (const [id, pending] of persistence.current.pending) {
              persistence.current.pending.set(
                id,
                releaseOrchestrationWorker(pending, change.leadId),
              );
            }
            const releaseSummary = (entry: SessionSummary) =>
              entry.orchestrationLeadId === change.leadId
                ? { ...entry, orchestrationLeadId: undefined }
                : entry;
            setHistory((current) => current.map(releaseSummary));
            setStoredLinkedSessions((current) => current.map(releaseSummary));
            return;
          }

          const { removal } = change;
          persistence.current.lastPersisted.delete(sessionId);
          persistence.current.pending.delete(sessionId);
          const closingFiles = filesInWorkspaceTabs(removal.closedTabs);
          setDirtyFiles((current) => {
            const next = new Set(current);
            for (const file of closingFiles) next.delete(file.id);
            return next;
          });
          sessionsRef.current = removal.sessions;
          tabsRef.current = removal.tabs;
          setSessions(removal.sessions);
          setTabs(removal.tabs);
          if (removal.activeTabId !== activeTabIdRef.current) {
            activateTab(removal.activeTabId);
          }
          const activeTab = removal.tabs.find(
            (tab) => tab.id === removal.activeTabId,
          );
          setComposerFocused(
            removal.sessions.some(
              (session) => session.id === activeTab?.focusedId,
            ),
          );
          if (change.mode === "archive") {
            if (change.session && shouldPersistSession(change.session)) {
              rememberLoadedSession(loadedSessionCache.current, change.session);
            }
            const archived =
              change.savedSummary ??
              summary ??
              (change.session && summaryFromSession(change.session));
            if (archived) {
              setHistory((current) =>
                mergeHistorySummary(current, {
                  ...archived,
                  archived: true,
                }),
              );
            }
          } else {
            setHistory((current) =>
              current.filter((entry) => entry.id !== sessionId),
            );
            void refreshHistory(sidebarCwd);
          }
        },
      },
      confirm: async (closedTabs, removalMode) => {
        if (origin === "cli") return true;
        const files = filesInWorkspaceTabs(closedTabs);
        const unsaved = files.some(
          (file) => isFilesystemTab(file) && dirtyFilesRef.current.has(file.id),
        );
        if (
          unsaved &&
          !(await confirmDiscardUnsaved(
            `${removalMode === "archive" ? "Archive" : "Delete"} this conversation with unsaved files?`,
          ))
        )
          return false;
        const terminals = files.filter((file) => file.terminal);
        return (
          terminals.length === 0 || (await confirmCloseTerminals(terminals))
        );
      },
      stop: stopSessionForRemoval,
    });
    const removed = await remover.remove(sessionId);
    if (removed) forgetConversations([sessionId]);
    // An Irgat's child chat leaves (or moves within) its rail list too.
    if (removed) syncIrgatChildRemoval(sessionId, mode);
    if (removed && deleteWorktreePath && seed) {
      try {
        await onRemoveWorktree(seed.cwd, deleteWorktreePath, false);
      } catch (error) {
        void message(
          `The session was deleted. Its worktree was kept.\n\n${String(error)}\n\nYou can manage it in Settings → Worktrees.`,
          { title: "Irgatos", kind: "warning" },
        );
      }
    }
    return removed;
  } catch (error) {
    if (origin === "cli") throw error;
    const detail = error instanceof Error ? error.message : String(error);
    void message(`Could not ${mode} this conversation.\n\n${detail}`, {
      title: "Irgatos",
      kind: "error",
    });
    return false;
  } finally {
    removingSessionIds.current.delete(sessionId);
  }
}

export type SelectHistorySessionContext = {
  workspaceNavigation: { cancel: () => void };
  ensureOpenSession: (sessionId: string) => Promise<Session | null>;
  onOpenIrgat: (irgatId: string, childId?: string) => Promise<void>;
  openFreeChat: (id?: string) => void;
  setInspectedWorkerId: Dispatch<SetStateAction<string | null>>;
  setProjectCwd: Dispatch<SetStateAction<string>>;
  linkedSessionUpdatesRef: RefObject<ReadonlyMap<string, LinkedSessionUpdate>>;
  focusOpenSession: (sessionId: string) => boolean;
  revealLinkedSessionUpdate: (
    sessionId: string,
    update: LinkedSessionUpdate,
  ) => void;
  replaceBlankPaneWithSession: (session: Session) => boolean;
  appendTab: (tab: WorkspaceTab, cwd?: string) => void;
  setActiveTabId: (id: string) => void;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
};

export async function selectHistorySession(
  ctx: SelectHistorySessionContext,
  sessionId: string,
) {
  const {
    workspaceNavigation,
    ensureOpenSession,
    onOpenIrgat,
    openFreeChat,
    setInspectedWorkerId,
    setProjectCwd,
    linkedSessionUpdatesRef,
    focusOpenSession,
    revealLinkedSessionUpdate,
    replaceBlankPaneWithSession,
    appendTab,
    setActiveTabId,
    setComposerFocused,
  } = ctx;
  workspaceNavigation.cancel();
  let session = await ensureOpenSession(sessionId);
  if (!session || session.inboxAsk) return;
  const irgat = irgatForSession(session.id);
  if (irgat) {
    await onOpenIrgat(irgat.id, session.id);
    return;
  }
  if (isFreeChatSession(session)) {
    openFreeChat(session.id);
    return;
  }
  const parentId =
    session.orchestrationLeadId ?? orchestrator.forSession(sessionId)?.leadId;
  if (parentId && parentId !== sessionId) {
    setInspectedWorkerId(sessionId);
    session = await ensureOpenSession(parentId);
    if (!session) return;
  }
  if (looksLikeProject(session.cwd))
    setProjectCwd(normalizeProjectPath(session.cwd));
  const linkedUpdate = linkedSessionUpdatesRef.current.get(session.id);
  if (focusOpenSession(session.id)) {
    if (linkedUpdate) revealLinkedSessionUpdate(session.id, linkedUpdate);
    return;
  }
  if (replaceBlankPaneWithSession(session)) {
    if (linkedUpdate) revealLinkedSessionUpdate(session.id, linkedUpdate);
    return;
  }
  const tab = newTab(session.id);
  appendTab(tab, session.cwd);
  setActiveTabId(tab.id);
  setComposerFocused(true);
  if (linkedUpdate) revealLinkedSessionUpdate(session.id, linkedUpdate);
}
