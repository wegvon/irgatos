import {
  useCallback,
  useLayoutEffect,
  useMemo,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { isFreeChatSession } from "../../features/freechat/model/freeChat";
import { type Session } from "../../features/sessions/model/session";
import {
  chatDockItem,
  dockedChatId,
  dockedIrgatId,
  dockedProjectPath,
  getDockLayout,
  isDocked as isSurfaceDocked,
  openInDock,
  revealDockedSurface,
  undockSurfaceNow,
  type DockItem,
  type DockKind,
} from "../../features/workspace/model/surfaceDock";
import { type useSurfacePageNavigation } from "./useSurfacePageNavigation";

type SetFlag = Dispatch<SetStateAction<boolean>>;

type Options = {
  dockedSurfaces: ReadonlySet<DockItem>;
  surfacePages: ReturnType<typeof useSurfacePageNavigation>;
  onOpenChat: () => void;
  openFreeChat: (id?: string) => void;
  searchViewOpen: boolean;
  inboxViewOpen: boolean;
  notesViewOpen: boolean;
  automationsViewOpen: boolean;
  kanbanViewOpen: boolean;
  fleetViewOpen: boolean;
  mailViewOpen: boolean;
  ideasViewOpen: boolean;
  feedViewOpen: boolean;
  chatViewOpen: boolean;
  setSearchViewOpen: SetFlag;
  setInboxViewOpen: SetFlag;
  setNotesViewOpen: SetFlag;
  setAutomationsViewOpen: SetFlag;
  setKanbanViewOpen: SetFlag;
  setFleetViewOpenState: SetFlag;
  setMailViewOpen: SetFlag;
  setIdeasViewOpen: SetFlag;
  setFeedViewOpen: SetFlag;
  setChatViewOpen: SetFlag;
  sessionsRef: RefObject<Session[]>;
  onSelectHistorySession: (sessionId: string) => unknown;
  onOpenIrgat: (irgatId: string) => unknown;
  onSelectProject: (projectPath: string) => void;
};

/**
 * Views docked beside the workspace versus their full pages: what opening a
 * view does when it is docked, and expanding a docked view back to its page.
 */
export function useDockedSurfaceRouting({
  dockedSurfaces,
  surfacePages: {
    onOpenSearch,
    onOpenInbox,
    onOpenNotes,
    onOpenAutomations,
    onOpenKanban,
    onOpenFleet,
    onOpenMail,
    onOpenIdeas,
    onOpenFeed,
  },
  onOpenChat,
  openFreeChat,
  searchViewOpen,
  inboxViewOpen,
  notesViewOpen,
  automationsViewOpen,
  kanbanViewOpen,
  fleetViewOpen,
  mailViewOpen,
  ideasViewOpen,
  feedViewOpen,
  chatViewOpen,
  setSearchViewOpen,
  setInboxViewOpen,
  setNotesViewOpen,
  setAutomationsViewOpen,
  setKanbanViewOpen,
  setFleetViewOpenState,
  setMailViewOpen,
  setIdeasViewOpen,
  setFeedViewOpen,
  setChatViewOpen,
  sessionsRef,
  onSelectHistorySession,
  onOpenIrgat,
  onSelectProject,
}: Options) {
  // Views docked beside the workspace (dragged there from the sidebar).
  // A docked view never also opens as a page: its sidebar icon highlights
  // the docked copy, and anything that opens the page lands in the dock.
  useLayoutEffect(() => {
    if (dockedSurfaces.size === 0) return;
    if (dockedSurfaces.has("search")) setSearchViewOpen(false);
    if (dockedSurfaces.has("inbox")) setInboxViewOpen(false);
    if (dockedSurfaces.has("notes")) setNotesViewOpen(false);
    if (dockedSurfaces.has("automations")) setAutomationsViewOpen(false);
    if (dockedSurfaces.has("kanban")) setKanbanViewOpen(false);
    if (dockedSurfaces.has("fleet")) setFleetViewOpenState(false);
    if (dockedSurfaces.has("mail")) setMailViewOpen(false);
    if (dockedSurfaces.has("ideas")) setIdeasViewOpen(false);
    if (dockedSurfaces.has("feed")) setFeedViewOpen(false);
    if (dockedSurfaces.has("chat")) setChatViewOpen(false);
  }, [
    dockedSurfaces,
    searchViewOpen,
    inboxViewOpen,
    notesViewOpen,
    automationsViewOpen,
    kanbanViewOpen,
    fleetViewOpen,
    mailViewOpen,
    ideasViewOpen,
    feedViewOpen,
    chatViewOpen,
    setSearchViewOpen,
    setInboxViewOpen,
    setNotesViewOpen,
    setAutomationsViewOpen,
    setKanbanViewOpen,
    setFleetViewOpenState,
    setMailViewOpen,
    setIdeasViewOpen,
    setFeedViewOpen,
    setChatViewOpen,
  ]);
  const openSurfacePage = useMemo<Record<DockKind, () => void>>(
    () => ({
      search: onOpenSearch,
      inbox: onOpenInbox,
      notes: onOpenNotes,
      automations: onOpenAutomations,
      kanban: onOpenKanban,
      fleet: onOpenFleet,
      mail: onOpenMail,
      ideas: onOpenIdeas,
      feed: onOpenFeed,
      reminders: () => openInDock("reminders"),
      chat: () => openFreeChat(),
    }),
    [
      onOpenSearch,
      onOpenInbox,
      onOpenNotes,
      onOpenAutomations,
      onOpenKanban,
      onOpenFleet,
      onOpenMail,
      onOpenIdeas,
      onOpenFeed,
      openFreeChat,
    ],
  );
  const openSurface = useMemo(() => {
    const wrap = (kind: DockKind, open: () => void) => () => {
      if (isSurfaceDocked(getDockLayout(), kind)) revealDockedSurface(kind);
      else open();
    };
    return {
      search: wrap("search", onOpenSearch),
      inbox: wrap("inbox", onOpenInbox),
      notes: wrap("notes", onOpenNotes),
      automations: wrap("automations", onOpenAutomations),
      kanban: wrap("kanban", onOpenKanban),
      fleet: wrap("fleet", onOpenFleet),
      mail: wrap("mail", onOpenMail),
      ideas: wrap("ideas", onOpenIdeas),
      feed: wrap("feed", onOpenFeed),
      reminders: wrap("reminders", () => openInDock("reminders")),
      chat: wrap("chat", onOpenChat),
    };
  }, [
    onOpenSearch,
    onOpenInbox,
    onOpenNotes,
    onOpenAutomations,
    onOpenKanban,
    onOpenFleet,
    onOpenMail,
    onOpenIdeas,
    onOpenFeed,
    onOpenChat,
  ]);
  const onExpandDockedSurface = useCallback(
    (item: DockItem) => {
      undockSurfaceNow(item);
      const chatId = dockedChatId(item);
      const irgatId = dockedIrgatId(item);
      const projectPath = dockedProjectPath(item);
      if (chatId) {
        if (isFreeChatSession(sessionsRef.current.find((s) => s.id === chatId)))
          openFreeChat(chatId);
        else void onSelectHistorySession(chatId);
      } else if (irgatId) void onOpenIrgat(irgatId);
      else if (projectPath) onSelectProject(projectPath);
      else openSurfacePage[item as DockKind]();
    },
    [
      onOpenIrgat,
      onSelectProject,
      openSurfacePage,
      sessionsRef,
      openFreeChat,
      onSelectHistorySession,
    ],
  );
  const onOpenChatInPanel = useCallback((id: string) => {
    openInDock(chatDockItem(id));
  }, []);

  return { openSurface, onExpandDockedSurface, onOpenChatInPanel };
}
