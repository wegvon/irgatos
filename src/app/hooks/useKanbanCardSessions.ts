import {
  startTransition,
  useCallback,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  isFreeChatCwd,
  newFreeChatSession,
} from "../../features/freechat/model/freeChat";
import { liveSessionStatus } from "../../features/kanban/model/cardSession";
import {
  ensureGeneralBoard,
  GENERAL_BOARD,
} from "../../features/kanban/model/generalBoard";
import {
  cardTitleFromText,
  createKanbanCard,
  createKanbanColumn,
  DEFAULT_KANBAN_COLUMNS,
  kanbanProject,
  linkKanbanSession,
  loadKanbanBoard,
  syncKanbanSessions,
  type KanbanCard,
} from "../../features/kanban/model/kanban";
import type { KanbanSessions } from "../../features/kanban/hooks/useKanbanSessions";
import type { KanbanFocusRequest } from "../../features/kanban/ui/KanbanView";
import { revealDockedSurface } from "../../features/workspace/model/surfaceDock";
import {
  looksLikeProject,
  rememberProject,
  type RecentProject,
} from "../../features/projects/model/recents";
import type { SessionSummary } from "../../features/sessions/data/sessionStore";
import {
  newDefaultSession,
  sessionDisplayTitle,
  type RuntimeMode,
  type Session,
} from "../../features/sessions/model/session";
import {
  newTab,
  type WorkspaceTab,
} from "../../features/workspace/model/layout";

type Setter<T> = Dispatch<SetStateAction<T>>;

type Options = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Setter<Session[]>;
  sidebarHistory: readonly SessionSummary[];
  kanbanLinksRef: RefObject<KanbanSessions["links"]>;
  dockedSurfaces: ReadonlySet<string>;
  runtimeMode: RuntimeMode | undefined;
  irgatViewIdRef: RefObject<string | null>;
  closeIrgatView: () => void;
  cancelWorkspaceNavigation: () => void;
  openFreeChat: (id?: string) => void;
  appendTab: (tab: WorkspaceTab, cwd?: string) => void;
  setActiveTabId: (id: string) => void;
  setSidebarTab: (tab: "sessions", project?: string) => void;
  setProjectCwd: Setter<string>;
  setRecents: Setter<RecentProject[]>;
  setComposerFocused: Setter<boolean>;
  setKanbanFocus: Setter<KanbanFocusRequest | null>;
  setFleetViewOpen: (open: boolean) => void;
  setSearchViewOpen: Setter<boolean>;
  setInboxViewOpen: Setter<boolean>;
  setNotesViewOpen: Setter<boolean>;
  setAutomationsViewOpen: Setter<boolean>;
  setKanbanViewOpen: Setter<boolean>;
  setSettingsOpen: Setter<boolean>;
  setFilePickerOpen: Setter<boolean>;
};

/** A board card's session: starting one from a card, and a session's card. */
export function useKanbanCardSessions({
  sessionsRef,
  setSessions,
  sidebarHistory,
  kanbanLinksRef,
  dockedSurfaces,
  runtimeMode,
  irgatViewIdRef,
  closeIrgatView,
  cancelWorkspaceNavigation,
  openFreeChat,
  appendTab,
  setActiveTabId,
  setSidebarTab,
  setProjectCwd,
  setRecents,
  setComposerFocused,
  setKanbanFocus,
  setFleetViewOpen,
  setSearchViewOpen,
  setInboxViewOpen,
  setNotesViewOpen,
  setAutomationsViewOpen,
  setKanbanViewOpen,
  setSettingsOpen,
  setFilePickerOpen,
}: Options) {
  const onStartCardSession = useCallback(
    (card: KanbanCard, project: string) => {
      // The card's session opens in the workspace, never hidden behind a chat.
      if (irgatViewIdRef.current) closeIrgatView();
      setSearchViewOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setKanbanViewOpen(false);
      setFleetViewOpen(false);
      setSettingsOpen(false);
      setFilePickerOpen(false);
      const notes = card.notes.trim();
      const composerSeed = notes ? `${card.title}\n\n${notes}` : card.title;
      if (isFreeChatCwd(project)) {
        const chat = {
          ...newFreeChatSession(project, runtimeMode),
          title: card.title,
          composerSeed,
        };
        const next = [...sessionsRef.current, chat];
        sessionsRef.current = next;
        setSessions(next);
        openFreeChat(chat.id);
        linkKanbanSession(card.id, chat.id).catch(console.error);
        return;
      }
      const session = {
        ...newDefaultSession(project, runtimeMode),
        title: card.title,
        composerSeed,
      };
      const tab = newTab(session.id);
      setSidebarTab("sessions", project);
      setProjectCwd(project);
      setRecents(rememberProject(project));
      setSessions((prev) => [...prev, session]);
      appendTab(tab, project);
      setActiveTabId(tab.id);
      setComposerFocused(true);
      linkKanbanSession(card.id, session.id).catch(console.error);
    },
    [
      appendTab,
      closeIrgatView,
      irgatViewIdRef,
      openFreeChat,
      runtimeMode,
      sessionsRef,
      setActiveTabId,
      setAutomationsViewOpen,
      setComposerFocused,
      setFilePickerOpen,
      setFleetViewOpen,
      setInboxViewOpen,
      setKanbanViewOpen,
      setNotesViewOpen,
      setProjectCwd,
      setRecents,
      setSearchViewOpen,
      setSessions,
      setSettingsOpen,
      setSidebarTab,
    ],
  );

  const onSessionBoard = useCallback(
    async (sessionId: string) => {
      const showCard = (project: string, cardId: string) => {
        cancelWorkspaceNavigation();
        startTransition(() => {
          setFilePickerOpen(false);
          setSettingsOpen(false);
          setSearchViewOpen(false);
          setInboxViewOpen(false);
          setNotesViewOpen(false);
          setAutomationsViewOpen(false);
          setFleetViewOpen(false);
          setKanbanFocus({ project, cardId, token: Date.now() });
          // Docked beside the workspace, the page would open behind the dock.
          if (dockedSurfaces.has("kanban")) revealDockedSurface("kanban");
          else setKanbanViewOpen(true);
        });
      };
      const [link] = kanbanLinksRef.current.get(sessionId) ?? [];
      if (link) {
        showCard(link.project, link.cardId);
        return;
      }
      const session =
        sessionsRef.current.find((item) => item.id === sessionId) ??
        sidebarHistory.find((item) => item.id === sessionId);
      if (!session) return;
      // An Irgat chat's cwd is home, which is no project and has no board.
      const project = looksLikeProject(session.cwd)
        ? kanbanProject(session.cwd)
        : ((await ensureGeneralBoard().catch(() => null))?.project ??
          GENERAL_BOARD);
      const title =
        cardTitleFromText(
          sessionDisplayTitle(session.title, session.harness),
        ) || "Untitled session";
      const loaded = sessionsRef.current.find((item) => item.id === sessionId);
      try {
        await syncKanbanSessions(project, [
          {
            sessionId,
            title,
            status: loaded ? liveSessionStatus(loaded) : null,
            force: true,
          },
        ]);
        const board = await loadKanbanBoard(project);
        const filed = board.columns
          .flatMap((column) => column.cards)
          .find((card) => card.session?.id === sessionId);
        if (filed) {
          showCard(project, filed.id);
          return;
        }
        // Never saved, so there was no transcript to file it from.
        const column =
          board.columns[0] ??
          (await createKanbanColumn(
            board.id,
            crypto.randomUUID(),
            DEFAULT_KANBAN_COLUMNS[0],
          ));
        const card = await createKanbanCard(column.id, {
          id: crypto.randomUUID(),
          title,
          notes: "",
          labels: [],
        });
        await linkKanbanSession(card.id, sessionId);
        // The board view opens from the cached copy, which must hold the new card.
        await loadKanbanBoard(project);
        showCard(project, card.id);
      } catch (error) {
        console.error(error);
        showCard(project, "");
      }
    },
    [
      cancelWorkspaceNavigation,
      dockedSurfaces,
      kanbanLinksRef,
      sessionsRef,
      setAutomationsViewOpen,
      setFilePickerOpen,
      setFleetViewOpen,
      setInboxViewOpen,
      setKanbanFocus,
      setKanbanViewOpen,
      setNotesViewOpen,
      setSearchViewOpen,
      setSettingsOpen,
      sidebarHistory,
    ],
  );

  return { onStartCardSession, onSessionBoard };
}
