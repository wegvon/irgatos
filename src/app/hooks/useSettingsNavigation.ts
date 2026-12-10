import {
  startTransition,
  useCallback,
  useEffect,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  OPEN_CONNECTIONS_EVENT,
  OPEN_REMOTE_PROJECT_EVENT,
} from "../../features/connections/model/connections";
import { type ConnectableInboxSource } from "../../features/inbox/model/inboxFilters";
import {
  loadNotesEnabled,
  saveSettingsSection,
  type SettingsSectionId,
} from "../../features/settings/model/settings";
import { type SettingsAnchor } from "../../features/settings/ui/SettingsView";
import {
  railBack,
  type RailBackContext,
} from "../controllers/workspaceLayoutController";

type SetFlag = Dispatch<SetStateAction<boolean>>;

/** The views open when Settings opened, so closing it can bring them back. */
export type SettingsReturnView = Record<
  | "search"
  | "inbox"
  | "notes"
  | "automations"
  | "kanban"
  | "fleet"
  | "chat"
  | "mail"
  | "ideas"
  | "feed",
  boolean
>;

type Options = Omit<RailBackContext, "onCloseSettings"> & {
  cancelWorkspaceNavigation: () => void;
  settingsOpenRef: RefObject<boolean>;
  settingsReturnViewRef: RefObject<SettingsReturnView>;
  searchViewOpenRef: RefObject<boolean>;
  inboxViewOpenRef: RefObject<boolean>;
  notesViewOpenRef: RefObject<boolean>;
  automationsViewOpenRef: RefObject<boolean>;
  kanbanViewOpenRef: RefObject<boolean>;
  fleetViewOpenRef: RefObject<boolean>;
  chatViewOpenRef: RefObject<boolean>;
  mailViewOpenRef: RefObject<boolean>;
  ideasViewOpenRef: RefObject<boolean>;
  feedViewOpenRef: RefObject<boolean>;
  setFilePickerOpen: SetFlag;
  setSettingsOpen: SetFlag;
  setSettingsSection: Dispatch<SetStateAction<SettingsSectionId>>;
  setSettingsAnchor: Dispatch<SetStateAction<SettingsAnchor | null>>;
  setNotificationProjectPath: Dispatch<SetStateAction<string | null>>;
  setNotificationSettingsRequest: Dispatch<SetStateAction<number>>;
  onSelectHistorySession: (sessionId: string) => unknown;
  onVisitForward: () => void;
};

/**
 * Opening Settings over whatever view is open and closing it back onto that
 * view, plus the title bar's Back and Forward across the full-page views.
 */
export function useSettingsNavigation({
  cancelWorkspaceNavigation,
  settingsOpen,
  settingsOpenRef,
  settingsReturnViewRef,
  searchViewOpen,
  searchViewOpenRef,
  setSearchViewOpen,
  inboxViewOpen,
  inboxViewOpenRef,
  setInboxViewOpen,
  notesViewOpen,
  notesViewOpenRef,
  setNotesViewOpen,
  automationsViewOpen,
  automationsViewOpenRef,
  setAutomationsViewOpen,
  kanbanViewOpen,
  kanbanViewOpenRef,
  setKanbanViewOpen,
  fleetViewOpen,
  fleetViewOpenRef,
  setFleetViewOpen,
  chatViewOpen,
  chatViewOpenRef,
  setChatViewOpen,
  mailViewOpen,
  mailViewOpenRef,
  setMailViewOpen,
  ideasViewOpen,
  ideasViewOpenRef,
  setIdeasViewOpen,
  feedViewOpen,
  feedViewOpenRef,
  setFeedViewOpen,
  setFilePickerOpen,
  setSettingsOpen,
  setSettingsSection,
  setSettingsAnchor,
  setNotificationProjectPath,
  setNotificationSettingsRequest,
  onSelectHistorySession,
  irgatViewIdRef,
  closeIrgatView,
  setComposerFocused,
  onVisitBack,
  onVisitForward,
}: Options) {
  const openSettings = useCallback(
    (section?: SettingsSectionId, anchor?: SettingsAnchor) => {
      cancelWorkspaceNavigation();
      if (!settingsOpenRef.current) {
        settingsReturnViewRef.current = {
          search: searchViewOpenRef.current,
          inbox: inboxViewOpenRef.current,
          notes: notesViewOpenRef.current,
          automations: automationsViewOpenRef.current,
          kanban: kanbanViewOpenRef.current,
          fleet: fleetViewOpenRef.current,
          chat: chatViewOpenRef.current,
          mail: mailViewOpenRef.current,
          ideas: ideasViewOpenRef.current,
          feed: feedViewOpenRef.current,
        };
      }
      startTransition(() => {
        setFilePickerOpen(false);
        setSearchViewOpen(false);
        setInboxViewOpen(false);
        setNotesViewOpen(false);
        setAutomationsViewOpen(false);
        setKanbanViewOpen(false);
        setFleetViewOpen(false);
        if (section) {
          setSettingsSection(section);
          saveSettingsSection(section);
        }
        setSettingsAnchor(anchor ?? null);
        setNotificationProjectPath(null);
        setSettingsOpen(true);
      });
    },
    [
      automationsViewOpenRef,
      cancelWorkspaceNavigation,
      chatViewOpenRef,
      feedViewOpenRef,
      fleetViewOpenRef,
      ideasViewOpenRef,
      inboxViewOpenRef,
      kanbanViewOpenRef,
      mailViewOpenRef,
      notesViewOpenRef,
      searchViewOpenRef,
      setAutomationsViewOpen,
      setFilePickerOpen,
      setFleetViewOpen,
      setInboxViewOpen,
      setKanbanViewOpen,
      setNotesViewOpen,
      setNotificationProjectPath,
      setSearchViewOpen,
      setSettingsAnchor,
      setSettingsOpen,
      setSettingsSection,
      settingsOpenRef,
      settingsReturnViewRef,
    ],
  );

  const onOpenSettings = useCallback(() => openSettings(), [openSettings]);
  useEffect(() => {
    const openConnections = () => openSettings("connections");
    window.addEventListener(OPEN_CONNECTIONS_EVENT, openConnections);
    return () =>
      window.removeEventListener(OPEN_CONNECTIONS_EVENT, openConnections);
  }, [openSettings]);
  const [remoteProjectDialogOpen, setRemoteProjectDialogOpen] = useState(false);
  useEffect(() => {
    const open = () => setRemoteProjectDialogOpen(true);
    window.addEventListener(OPEN_REMOTE_PROJECT_EVENT, open);
    return () => window.removeEventListener(OPEN_REMOTE_PROJECT_EVENT, open);
  }, []);

  useEffect(() => {
    const onOpenMcp = () => openSettings("mcp");
    window.addEventListener("irgat:open-mcp-settings", onOpenMcp);
    return () =>
      window.removeEventListener("irgat:open-mcp-settings", onOpenMcp);
  }, [openSettings]);

  const onOpenNotificationSettings = useCallback(
    (path?: string) => {
      openSettings("inbox", "project-notifications");
      setNotificationProjectPath(path ?? null);
      setNotificationSettingsRequest((request) => request + 1);
    },
    [openSettings, setNotificationProjectPath, setNotificationSettingsRequest],
  );

  const onOpenInboxIntegrations = useCallback(
    (source: ConnectableInboxSource) => openSettings("inbox", source),
    [openSettings],
  );

  const onCloseSettings = useCallback(() => {
    const returnView = settingsReturnViewRef.current;
    setSearchViewOpen(returnView.search);
    setInboxViewOpen(returnView.inbox);
    setNotesViewOpen(returnView.notes && loadNotesEnabled());
    setAutomationsViewOpen(returnView.automations);
    setKanbanViewOpen(returnView.kanban);
    setFleetViewOpen(returnView.fleet);
    setChatViewOpen(!!returnView.chat);
    setMailViewOpen(!!returnView.mail);
    setIdeasViewOpen(!!returnView.ideas);
    setFeedViewOpen(!!returnView.feed);
    setSettingsOpen(false);
  }, [
    setAutomationsViewOpen,
    setChatViewOpen,
    setFeedViewOpen,
    setFleetViewOpen,
    setIdeasViewOpen,
    setInboxViewOpen,
    setKanbanViewOpen,
    setMailViewOpen,
    setNotesViewOpen,
    setSearchViewOpen,
    setSettingsOpen,
    settingsReturnViewRef,
  ]);

  const onSelectSettingsSection = useCallback(
    (section: SettingsSectionId) => {
      setSettingsSection(section);
      saveSettingsSection(section);
    },
    [setSettingsSection],
  );

  const onOpenArchivedSession = useCallback(
    (sessionId: string) => {
      setSettingsOpen(false);
      void onSelectHistorySession(sessionId);
    },
    [onSelectHistorySession, setSettingsOpen],
  );

  const onRailBack = useCallback(
    () =>
      railBack({
        settingsOpen,
        onCloseSettings,
        searchViewOpen,
        setSearchViewOpen,
        inboxViewOpen,
        setInboxViewOpen,
        notesViewOpen,
        setNotesViewOpen,
        automationsViewOpen,
        setAutomationsViewOpen,
        kanbanViewOpen,
        setKanbanViewOpen,
        fleetViewOpen,
        setFleetViewOpen,
        chatViewOpen,
        setChatViewOpen,
        mailViewOpen,
        setMailViewOpen,
        ideasViewOpen,
        setIdeasViewOpen,
        feedViewOpen,
        setFeedViewOpen,
        irgatViewIdRef,
        closeIrgatView,
        setComposerFocused,
        onVisitBack,
      }),
    [
      settingsOpen,
      onCloseSettings,
      searchViewOpen,
      setSearchViewOpen,
      inboxViewOpen,
      setInboxViewOpen,
      notesViewOpen,
      setNotesViewOpen,
      automationsViewOpen,
      setAutomationsViewOpen,
      kanbanViewOpen,
      setKanbanViewOpen,
      fleetViewOpen,
      setFleetViewOpen,
      chatViewOpen,
      setChatViewOpen,
      mailViewOpen,
      setMailViewOpen,
      ideasViewOpen,
      setIdeasViewOpen,
      feedViewOpen,
      setFeedViewOpen,
      irgatViewIdRef,
      closeIrgatView,
      setComposerFocused,
      onVisitBack,
    ],
  );

  const onRailForward = useCallback(() => {
    setSearchViewOpen(false);
    setSettingsOpen(false);
    setInboxViewOpen(false);
    setNotesViewOpen(false);
    setAutomationsViewOpen(false);
    setKanbanViewOpen(false);
    setFleetViewOpen(false);
    onVisitForward();
  }, [
    onVisitForward,
    setAutomationsViewOpen,
    setFleetViewOpen,
    setInboxViewOpen,
    setKanbanViewOpen,
    setNotesViewOpen,
    setSearchViewOpen,
    setSettingsOpen,
  ]);

  return {
    openSettings,
    onOpenSettings,
    remoteProjectDialogOpen,
    setRemoteProjectDialogOpen,
    onOpenNotificationSettings,
    onOpenInboxIntegrations,
    onCloseSettings,
    onSelectSettingsSection,
    onOpenArchivedSession,
    onRailBack,
    onRailForward,
  };
}
