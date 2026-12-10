import {
  useCallback,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { rememberRemoteSession } from "../../features/connections/model/connections";
import { findRemoteSessionTab } from "../../features/connections/model/remoteSessionTabs";
import {
  inboxComposerCard,
  type InboxItem,
} from "../../features/inbox/model/githubTasks";
import { inboxTrackerDescription } from "../../features/inbox/model/inboxContext";
import type { NoteComposerCard } from "../../features/notes";
import { looksLikeProject } from "../../features/projects/model/recents";
import {
  newDefaultSession,
  type RuntimeMode,
  type Session,
} from "../../features/sessions/model/session";
import { linkedWorkItemFromInboxItem } from "../../features/sessions/model/sessionWorkItem";
import {
  newTab,
  type WorkspaceTab,
} from "../../features/workspace/model/layout";

type Setter<T> = Dispatch<SetStateAction<T>>;

type Options = {
  tabsRef: RefObject<WorkspaceTab[]>;
  sessionsRef: RefObject<Session[]>;
  setSessions: Setter<Session[]>;
  irgatViewIdRef: RefObject<string | null>;
  /** The cwd of the session in front, then of the window's first session. */
  activeCwd: string | undefined;
  defaultCwd: string | undefined;
  runtimeMode: RuntimeMode | undefined;
  projectCwd: string;
  closeIrgatView: () => void;
  activateTab: (tabId: string, paneId?: string) => void;
  appendTab: (tab: WorkspaceTab, cwd?: string) => void;
  setActiveTabId: (id: string) => void;
  setSidebarTab: (tab: "sessions", project?: string) => void;
  setComposerFocused: Setter<boolean>;
  setFleetViewOpen: (open: boolean) => void;
  setSearchViewOpen: Setter<boolean>;
  setInboxViewOpen: Setter<boolean>;
  setNotesViewOpen: Setter<boolean>;
  setAutomationsViewOpen: Setter<boolean>;
  setKanbanViewOpen: Setter<boolean>;
};

/** New sessions started from a remote session, an Inbox item or a note. */
export function useSessionStarters({
  tabsRef,
  sessionsRef,
  setSessions,
  irgatViewIdRef,
  activeCwd,
  defaultCwd,
  runtimeMode,
  projectCwd,
  closeIrgatView,
  activateTab,
  appendTab,
  setActiveTabId,
  setSidebarTab,
  setComposerFocused,
  setFleetViewOpen,
  setSearchViewOpen,
  setInboxViewOpen,
  setNotesViewOpen,
  setAutomationsViewOpen,
  setKanbanViewOpen,
}: Options) {
  const onSelectRemoteSession = useCallback(
    (project: string, remoteSessionId: string) => {
      setSearchViewOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setKanbanViewOpen(false);
      setFleetViewOpen(false);
      const existing = findRemoteSessionTab(
        tabsRef.current,
        sessionsRef.current,
        project,
        remoteSessionId,
      );
      if (existing) {
        activateTab(existing.tab.id, existing.shellId);
        return;
      }
      // Reserve a dedicated tab immediately. An apparently blank remote tab
      // may hold composer text or a create/upload that the host has not accepted.
      const session = newDefaultSession(project, runtimeMode);
      const tab = newTab(session.id);
      rememberRemoteSession(session.id, remoteSessionId);
      setSessions((prev) => [...prev, session]);
      appendTab(tab, project);
      setActiveTabId(tab.id);
    },
    [
      activateTab,
      appendTab,
      runtimeMode,
      sessionsRef,
      setActiveTabId,
      setAutomationsViewOpen,
      setFleetViewOpen,
      setInboxViewOpen,
      setKanbanViewOpen,
      setNotesViewOpen,
      setSearchViewOpen,
      setSessions,
      tabsRef,
    ],
  );

  const onStartInboxItem = useCallback(
    async (item: InboxItem, body?: string) => {
      const start = (description?: string) => {
        setInboxViewOpen(false);
        setNotesViewOpen(false);
        setAutomationsViewOpen(false);
        setKanbanViewOpen(false);
        setFleetViewOpen(false);
        const cwd = item.projectPath || activeCwd || defaultCwd || projectCwd;
        setSidebarTab("sessions", cwd);
        const ref =
          item.provider === "linear" || item.provider === "jira"
            ? item.identifier?.trim() || `#${item.number}`
            : `#${item.number}`;
        const linkedWorkItem = linkedWorkItemFromInboxItem(item);
        const session = {
          ...newDefaultSession(cwd, runtimeMode),
          title: `${ref} ${item.title}`,
          inboxCard: inboxComposerCard(item, description),
          ...(linkedWorkItem ? { linkedWorkItem } : {}),
        };
        const tab = newTab(session.id);
        setSessions((prev) => [...prev, session]);
        appendTab(tab, cwd);
        setActiveTabId(tab.id);
        setComposerFocused(true);
      };

      start(await inboxTrackerDescription(item, body));
    },
    [
      setInboxViewOpen,
      setNotesViewOpen,
      setAutomationsViewOpen,
      setKanbanViewOpen,
      setFleetViewOpen,
      activeCwd,
      defaultCwd,
      projectCwd,
      setSidebarTab,
      runtimeMode,
      setSessions,
      appendTab,
      setActiveTabId,
      setComposerFocused,
    ],
  );

  const onAddNoteToChat = useCallback(
    (card: NoteComposerCard) => {
      if (!card.id) return;
      setSearchViewOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setKanbanViewOpen(false);
      setFleetViewOpen(false);
      if (irgatViewIdRef.current) closeIrgatView();
      const cwd =
        (card.sourceCwd && looksLikeProject(card.sourceCwd)
          ? card.sourceCwd
          : undefined) ||
        activeCwd ||
        defaultCwd ||
        projectCwd;
      setSidebarTab("sessions", cwd);
      const title = card.title.trim();
      const session = {
        ...newDefaultSession(cwd, runtimeMode),
        ...(title ? { title } : {}),
        noteCard: card,
      };
      const tab = newTab(session.id);
      setSessions((prev) => [...prev, session]);
      appendTab(tab, cwd);
      setActiveTabId(tab.id);
      setComposerFocused(true);
    },
    [
      setSearchViewOpen,
      setInboxViewOpen,
      setNotesViewOpen,
      setAutomationsViewOpen,
      setKanbanViewOpen,
      setFleetViewOpen,
      irgatViewIdRef,
      closeIrgatView,
      activeCwd,
      defaultCwd,
      projectCwd,
      setSidebarTab,
      runtimeMode,
      setSessions,
      appendTab,
      setActiveTabId,
      setComposerFocused,
    ],
  );
  return { onSelectRemoteSession, onStartInboxItem, onAddNoteToChat };
}
