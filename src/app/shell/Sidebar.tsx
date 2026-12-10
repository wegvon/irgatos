import {
  inWorktreeFocus,
  useWorktreeFocus,
} from "../../features/source-control/model/worktreeFocus";
import { SidebarWorktreeSwitcher } from "../../features/source-control/ui/SidebarWorktreeSwitcher";
import { Settings } from "../../shared/ui/icons";
import { useStableValue } from "../../shared/hooks/useStableValue";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  loadSidebarTabOrder,
  reorderWorkspaceHeaderTabs,
  saveSidebarTabOrder,
  workspaceHeaderTabs,
  type SidebarTabId,
} from "../../features/settings/model/appearance";
import { IS_MAC, MOD } from "../../platform/tauri/platform";
import { copyText } from "../../platform/tauri/clipboard";
import { sessionDisplayTitle } from "../../features/sessions/model/session";
import { nextUnseenFinishedSessions } from "../../features/sessions/model/sessionDone";
import {
  pruneSessionSelection,
  toggleSessionSelection,
} from "../../features/sessions/model/sessionSelection";
import {
  compareSessionSummaries,
  filterSessionsByArchive,
  filterSessionsByQuery,
} from "../../features/sessions/data/sessionHistory";
import {
  addSessionToFolder,
  applySessionListDrop,
  buildSessionList,
  createFolderWithSessions,
  dissolveFolder,
  loadPinnedSessionsCollapsed,
  loadReminderSessionsCollapsed,
  loadSessionFolders,
  mergeFolderSessionSummaries,
  removeSessionFromFolder,
  renameFolder,
  reorderSessionFolders,
  savePinnedSessionsCollapsed,
  saveReminderSessionsCollapsed,
  saveSessionFolders,
  sessionListNavigationIds,
  setFolderCollapsed,
  setFolderColor,
  setFolderCustomColor,
  subscribeSessionFolders,
  ungroupedSessions,
  type SessionFolder,
  type SessionListDropTarget,
} from "../../features/sessions/model/sessionFolders";
import { LIST_PAGE_SIZE, listWindowSize } from "../../shared/lib/listWindow";
import {
  filterSessionsByHarness,
  filterSessionsByStatus,
  filterSessionsByTime,
  harnessesInSessions,
  hasActiveSessionFilters,
  loadSessionSidebarFilters,
  saveSessionSidebarFilters,
  type SessionSidebarFilters,
} from "../../features/sessions/model/sessionFilters";
import type { SessionSummary } from "../../features/sessions/data/sessionStore";
import { useDragResize } from "../../shared/hooks/useDragResize";
import { useGitFileStatuses } from "../../features/source-control/hooks/useGitFileStatuses";
import { useLockOverscroll } from "../../shared/hooks/useLockOverscroll";
import { useProjectDiffStats } from "../../features/source-control/hooks/useProjectDiffStats";
import { useSortable } from "../../shared/hooks/useSortable";
import { useAnimatedReorder } from "../../shared/hooks/useAnimatedReorder";
import {
  looksLikeProject,
  sameProjectPath,
} from "../../features/projects/model/recents";
import { ExplorerMenu } from "../../features/files/ui/ExplorerMenu";
import { FileTree } from "../../features/files/ui/FileTree";
import { LiveAgentsPreview } from "../../features/sessions/ui/LiveAgentsPreview";
import { ProjectRail } from "./ProjectRail";
import { artifactsLabel as artifactsMenuLabel, RailAction } from "./RailAction";
import { DevModeSlot, TabVisitNav } from "./TitleBar";
import { ProjectSearch } from "../../features/projects/ui/ProjectSearch";
import { SessionFiltersMenu } from "../../features/sessions/ui/SessionFiltersMenu";
import { LinkSessionWorkItemDialog } from "../../features/sessions/ui/LinkSessionWorkItemDialog";
import { reminderTime } from "../../features/sessions/model/sessionReminders";
import { SessionsEmpty } from "../../features/sessions/ui/SessionsEmpty";
import { SidebarUpdateFooter } from "./SidebarUpdate";
import { SourceControl } from "../../features/source-control/ui/SourceControl";
import { GithubStarPrompt } from "./GithubStarPrompt";
import {
  hiddenFromSidebar,
  isIrgatSession,
  listIrgats,
  irgatsSnapshot,
  subscribeIrgats,
} from "../../features/irgats/model/irgat";
import { useDeveloperMode } from "../../features/settings/model/displayPrefs";
import { isHiddenRun } from "../../features/irgats/model/irgatHabits";
import { SidebarProjectPicker } from "./sidebar/SidebarProjectPicker";
import { CompactProjectRail } from "./sidebar/CompactProjectRail";
import { FolderColorSwatches } from "./sidebar/SessionFolders";
import {
  SessionRenameRow,
  type SessionInsertMotion,
} from "./sidebar/SessionCardParts";
import { SessionCard } from "./sidebar/SessionCard";
import { SessionListEntries } from "./sidebar/SessionListEntries";
import {
  changesTabLabel,
  SessionsSearchBar,
  WorkspaceTabItems,
  WorkspaceTitleActions,
} from "./sidebar/SidebarHeader";
import { buildSessionMenuItems, FOLDER_MENU_ITEMS, sessionMenuTarget } from "./sidebar/sessionMenu";
import { useSessionCardActions } from "./sidebar/useSessionCardActions";
import { useSessionFolderPrune } from "./sidebar/useSessionFolderPrune";
import { useSidebarDrawer } from "./sidebar/useSidebarDrawer";
import { useSidebarSessionSource } from "./sidebar/useSidebarSessionSource";
import type { SidebarProps } from "./sidebar/sidebarProps";

export { SessionCard, SessionRenameRow };
const MIN_WIDTH = 260;
const MAX_WIDTH = 560;
const DEFAULT_WIDTH = 260;

let rememberedWidth = DEFAULT_WIDTH;

type SidebarTab = SidebarTabId;

function projectPathBusy(
  paths: Iterable<string> | undefined,
  cwd: string,
): boolean {
  if (!paths) return false;
  for (const path of paths) {
    if (sameProjectPath(path, cwd)) return true;
  }
  return false;
}

function SidebarComponent({
  cwd,
  gitCwd,
  explorerRootLabel,
  worktreeTabStats,
  onSelectWorkspace,
  workspaceSwitchPending,
  workspaceSwitchError,
  open,
  sessions,
  busySessionIds,
  approvalSessionIds,
  interruptedSessionIds,
  activeSessionId,
  openSessions = [],
  status,
  pending,
  onSelectSession: onSelectLocalSession,
  onSelectRemoteSession,
  onRemoteSessionDeleted,
  onSessionNavigationOrder,
  onPrefetchSession: onPrefetchLocalSession,
  onPlaceSessionOnPane: onPlaceLocalSessionOnPane,
  onRenameSession: onRenameLocalSession,
  onArchiveSession: onArchiveLocalSession,
  onArchiveSessions: onArchiveLocalSessions,
  onPinSession: onPinLocalSession,
  onPinSessions: onPinLocalSessions,
  onSetSessionLinkedWorkItem: onSetLocalSessionLinkedWorkItem,
  reminders = [],
  onSetReminders,
  onCancelReminders,
  onDeleteSession: onDeleteLocalSession,
  onDeleteSessions: onDeleteLocalSessions,
  onOpenFile,
  onOpenTerminal,
  onFileMoved,
  onFileDeleted,
  tab: requestedTab,
  onTabChange,
  filesSearchOpen,
  onFilesSearchOpenChange,
  onOpenFilesSearch,
  searchFocusToken = 0,
  canGoBack = false,
  canGoForward = false,
  onGoBack,
  onGoForward,
  onOpenDiff,
  onOpenAllChanges,
  onOpenCommit,
  selectedDiffPath,
  selectedDiffKind,
  selectedCommitSha,
  textHarness,
  recents = [],
  busyProjectPaths,
  projectAlerts,
  liveAgents = [],
  onSelectAgent,
  onSelectProject,
  onOpenProject,
  onRemoveProject,
  onNew,
  onSearch,
  onOpenInbox: onOpenInboxProp,
  onOpenInboxItem,
  onOpenNotes,
  onOpenAutomations,
  onOpenKanban,
  fleetPanel,
  onOpenFleet,
  onOpenMail,
  onOpenIdeas,
  onOpenFeed,
  onOpenChat,
  chatActive = false,
  chatIndicator,
  chatShortcut,
  chats,
  onSessionBoard,
  onOpenSessionBeside,
  boardSessionIds,
  onGoToFile,
  searchActive = false,
  inboxActive = false,
  notesActive = false,
  automationsActive = false,
  kanbanActive = false,
  fleetActive = false,
  mailActive = false,
  mailUnreadCount = 0,
  ideasActive = false,
  feedActive = false,
  fleetNeedsYou = 0,
  notesEnabled = true,
  onToggleProjectRail,
  projectRailOpen = true,
  compactProjectRail = true,
  titleBarAbove = false,
  artifactsPanel,
  artifactCount = 0,
  onOpenArtifacts,
  unseenFinishedIds: unseenFinishedIdsProp,
  inboxUnseen = false,
  linkedSessionUpdateIds = new Set(),
  settingsOpen = false,
  settingsSection = "general",
  onOpenSettings,
  onOpenNotificationSettings,
  onSelectSettingsSection,
  onCloseSettings,
  updateNotice = null,
  onOpenWhatsNew,
  onDismissUpdate,
  irgats,
  irgatViewActive = false,
}: SidebarProps) {
  const developerMode = useDeveloperMode();
  const onOpenInbox = developerMode ? onOpenInboxProp : undefined;
  // Code changes are a developer surface; without developer mode the
  // workspace falls back to its sessions.
  const tab: SidebarTabId =
    !developerMode && requestedTab === "changes" ? "sessions" : requestedTab;
  const {
    remoteProject,
    remote,
    handlers: {
      onSelectSession,
      onPrefetchSession,
      onPlaceSessionOnPane,
      onRenameSession,
      onArchiveSession,
      onArchiveSessions,
      onPinSession,
      onPinSessions,
      onDeleteSession,
      onDeleteSessions,
      onSetSessionLinkedWorkItem,
    },
    activeListedSessionId,
    listedBusySessionIds,
    listedApprovalSessionIds,
    projectSessions,
    gitRoot,
  } = useSidebarSessionSource({
    cwd,
    gitCwd,
    sessions,
    activeSessionId,
    busySessionIds,
    approvalSessionIds,
    onSelectRemoteSession,
    onRemoteSessionDeleted,
    local: {
      onSelectSession: onSelectLocalSession,
      onPrefetchSession: onPrefetchLocalSession,
      onPlaceSessionOnPane: onPlaceLocalSessionOnPane,
      onRenameSession: onRenameLocalSession,
      onArchiveSession: onArchiveLocalSession,
      onArchiveSessions: onArchiveLocalSessions,
      onPinSession: onPinLocalSession,
      onPinSessions: onPinLocalSessions,
      onDeleteSession: onDeleteLocalSession,
      onDeleteSessions: onDeleteLocalSessions,
      onSetSessionLinkedWorkItem: onSetLocalSessionLinkedWorkItem,
    },
  });
  const resize = useDragResize({
    min: MIN_WIDTH,
    max: () => Math.min(MAX_WIDTH, Math.floor(window.innerWidth * 0.5)),
    defaultWidth: DEFAULT_WIDTH,
    initial: rememberedWidth,
    onCommit: (next) => {
      rememberedWidth = next;
    },
  });
  const [tabOrder, setTabOrder] = useState<SidebarTab[]>(loadSidebarTabOrder);
  const [now, setNow] = useState(() => Date.now());
  const sessionsLock = useLockOverscroll<HTMLDivElement>();
  const sessionsScrollRef = useRef<HTMLDivElement>(null);
  const [sessionMenu, setSessionMenu] = useState<{
    x: number;
    y: number;
    sessionId: string;
  } | null>(null);
  const [linkingSession, setLinkingSession] = useState<SessionSummary | null>(
    null,
  );
  const [selectedSessionIds, setSelectedSessionIds] = useState<Set<string>>(
    () => new Set(),
  );
  const contextSelectionRef = useRef(false);
  const selectionAnchorRef = useRef<string | null>(null);
  const [folderMenu, setFolderMenu] = useState<{
    x: number;
    y: number;
    folderId: string;
  } | null>(null);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(
    null,
  );
  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const [sessionFolders, setSessionFolders] = useState<SessionFolder[]>(() =>
    loadSessionFolders(cwd),
  );
  const [pinnedSessionsCollapsed, setPinnedSessionsCollapsed] = useState(() =>
    loadPinnedSessionsCollapsed(cwd),
  );
  const [reminderSessionsCollapsed, setReminderSessionsCollapsed] = useState(
    () => loadReminderSessionsCollapsed(cwd),
  );
  const [sessionDrop, setSessionDrop] = useState<SessionListDropTarget | null>(
    null,
  );
  const [sessionFilters, setSessionFilters] = useState(
    loadSessionSidebarFilters,
  );
  const [filterMenu, setFilterMenu] = useState<{ x: number; y: number } | null>(
    null,
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [sessionListLimit, setSessionListLimit] = useState(LIST_PAGE_SIZE);
  const loadMoreRef = useRef<HTMLLIElement>(null);
  const pendingFolderSessionIds = useRef(new Set<string>());
  const busyIdsRef = useRef(busySessionIds);
  const focusedSessionIdRef = useRef(activeSessionId);
  const unseenFinishedLocalRef = useRef<Set<string>>(new Set());
  if (
    busyIdsRef.current !== busySessionIds ||
    focusedSessionIdRef.current !== activeSessionId
  ) {
    unseenFinishedLocalRef.current = nextUnseenFinishedSessions({
      previousBusyIds: busyIdsRef.current,
      busyIds: busySessionIds,
      previousUnseenIds: unseenFinishedLocalRef.current,
      focusedSessionId: activeSessionId,
    });
    busyIdsRef.current = busySessionIds;
    focusedSessionIdRef.current = activeSessionId;
  }
  const unseenFinishedIds =
    unseenFinishedIdsProp ?? unseenFinishedLocalRef.current;
  // Revisits render straight from cache, so this is only ever true the first
  // time a project is opened.
  const pendingFirstLoad = remoteProject
    ? !!remote.machine && !remote.loaded && projectSessions.length === 0
    : pending && sessions.length === 0;
  const worktreeFocus = useWorktreeFocus(cwd);
  const focusedWorktree = remoteProject ? undefined : worktreeFocus;
  useSyncExternalStore(subscribeIrgats, irgatsSnapshot);
  const roster = listIrgats();
  const listedSessions = mergeFolderSessionSummaries(
    projectSessions,
    remoteProject ? [] : openSessions,
    sessionFolders,
  ).filter(
    (session) =>
      !isIrgatSession(session.id) &&
      !hiddenFromSidebar(session, roster) &&
      !("ephemeral" in session && session.ephemeral) &&
      !isHiddenRun(session.id) &&
      !session.orchestrationLeadId &&
      inWorktreeFocus(session, focusedWorktree),
  );
  const visibleSessions = [
    ...filterSessionsByQuery(
      filterSessionsByStatus(
        filterSessionsByTime(
          filterSessionsByHarness(
            filterSessionsByArchive(
              listedSessions,
              sessionFilters.showArchived,
            ),
            sessionFilters.hiddenHarnesses,
          ),
          sessionFilters.time,
          now,
        ),
        sessionFilters.status,
        listedBusySessionIds,
        listedApprovalSessionIds,
        unseenFinishedIds,
      ),
      searchQuery,
    ),
  ].sort(compareSessionSummaries);
  const filtersActive = hasActiveSessionFilters(sessionFilters);
  const searchNarrowed = Boolean(searchQuery.trim());
  // Summaries for the whole project stay in `sessions` so filters still work.
  // Folders sit above the ungrouped list. Only a page of ungrouped cards
  // mounts; the sentinel below asks for the next page.
  const reminderIds = new Set(reminders.map((reminder) => reminder.sessionId));
  const reminderGroup = {
    sessionIds: [...reminders]
      .sort((a, b) => a.dueAt - b.dueAt)
      .map((reminder) => reminder.sessionId),
    collapsed: reminderSessionsCollapsed,
  };
  const ungroupedVisible = ungroupedSessions(
    visibleSessions,
    sessionFolders,
  ).filter((session) => !reminderIds.has(session.id));
  const activeUngroupedIndex = ungroupedVisible.findIndex(
    (session) => session.id === activeListedSessionId,
  );
  const shownUngroupedCount = listWindowSize(
    ungroupedVisible.length,
    sessionListLimit,
    activeUngroupedIndex,
  );
  const shownUngrouped = ungroupedVisible.slice(0, shownUngroupedCount);
  const fullSessionListEntries = buildSessionList(
    visibleSessions,
    sessionFolders,
    ungroupedVisible,
    pinnedSessionsCollapsed,
    reminderGroup,
  );
  const sessionListEntries = buildSessionList(
    visibleSessions,
    sessionFolders,
    shownUngrouped,
    pinnedSessionsCollapsed,
    reminderGroup,
  );
  // Keeps its identity while the order is unchanged.
  const sessionNavigationIds = useStableValue(
    sessionListNavigationIds(fullSessionListEntries, searchNarrowed),
  );
  useEffect(() => {
    onSessionNavigationOrder?.(sessionNavigationIds);
  }, [onSessionNavigationOrder, sessionNavigationIds]);
  useEffect(() => {
    if (tab !== "sessions") {
      selectionAnchorRef.current = null;
      setSelectedSessionIds(new Set());
      return;
    }
    const available = new Set(sessionNavigationIds);
    if (
      selectionAnchorRef.current &&
      !available.has(selectionAnchorRef.current)
    ) {
      selectionAnchorRef.current = null;
    }
    setSelectedSessionIds((current) =>
      pruneSessionSelection(current, available),
    );
  }, [cwd, tab, sessionNavigationIds]);
  const hasMoreSessions = shownUngroupedCount < ungroupedVisible.length;
  const sessionListKey = `${cwd}\0${sessionFilters.showArchived}\0${sessionFilters.time}\0${sessionFilters.hiddenHarnesses.join(",")}\0${sessionFilters.status.working}\0${sessionFilters.status.needsApproval}\0${sessionFilters.status.done}\0${searchQuery}`;
  const sessionHarnesses = harnessesInSessions(projectSessions);
  const narrowedByUser = searchNarrowed || filtersActive;
  const visibleTabs = workspaceHeaderTabs(tabOrder).filter(
    (item) => developerMode || item !== "changes",
  );
  const sortable = useAnimatedReorder(visibleTabs, (ids) => {
    const next = reorderWorkspaceHeaderTabs(tabOrder, ids);
    setTabOrder(next);
    saveSidebarTabOrder(next);
  });
  const visibleFolderIds = sessionListEntries.flatMap((entry) =>
    entry.kind === "folder" ? [entry.folder.id] : [],
  );
  const folderSortable = useSortable(
    visibleFolderIds,
    (ids) => {
      setSessionFolders((current) => {
        const next = reorderSessionFolders(current, ids);
        if (next === current) return current;
        saveSessionFolders(cwd, next);
        return next;
      });
    },
    { axis: "y" },
  );
  const showProjectRail = Boolean(onSelectProject && onOpenProject);
  // Settings live in the rail slot, so they keep it visible even when the
  // project rail itself is collapsed.
  const railVisible = showProjectRail && (projectRailOpen || settingsOpen);
  // Keep the full rail mounted after its first reveal so reopening does not
  // recreate every project row and restart their Git-stat subscriptions.
  const railMounted = useRef(railVisible);
  if (railVisible) railMounted.current = true;
  const compactRailVisible =
    compactProjectRail && showProjectRail && !railVisible;
  const inProject = looksLikeProject(cwd);
  const showSidebarFooter = !projectRailOpen;
  const otherViewActive =
    searchActive ||
    inboxActive ||
    notesActive ||
    automationsActive ||
    kanbanActive ||
    fleetActive ||
    mailActive ||
    ideasActive ||
    feedActive ||
    chatActive ||
    settingsOpen;
  // A remembered Irgat sits underneath these views; select it only while visible.
  const railIrgats = irgats
    ? { ...irgats, activeId: otherViewActive ? undefined : irgats.activeId }
    : undefined;
  // A blank session has no project to browse, so the shell stands alone until
  // one is picked — whether or not the rail is open.
  const sidebarAvailable =
    !otherViewActive && !irgatViewActive && inProject;
  const sidebarVisible = open && sidebarAvailable;
  // With the sidebar collapsed beside the compact rail, its tab shortcuts
  // open the sidebar temporarily until the user clicks away.
  const drawerMode = compactRailVisible && !open;
  const { setDrawerOpen, drawerRef, drawerVisible, drawerClosing, drawerRendered } =
    useSidebarDrawer({ drawerMode, sidebarAvailable });
  const panelOpen = open || drawerVisible;
  const artifactsActive = tab === "artifacts" && sidebarAvailable && panelOpen;
  const openArtifacts = inProject
    ? () => {
        if (drawerMode) setDrawerOpen(!artifactsActive);
        if (onOpenArtifacts) onOpenArtifacts(!drawerMode);
        else onTabChange("artifacts");
      }
    : undefined;
  // Keep the hidden explorer intact when a chat tab changes worktrees. Its
  // rows and file icons only need rebuilding when Files is actually shown.
  const explorer = useRef<{ cwd: string; rootLabel?: string } | null>(null);
  if (panelOpen && tab === "files") {
    explorer.current = { cwd: gitRoot, rootLabel: explorerRootLabel };
  }
  const gitStatuses = useGitFileStatuses(gitRoot, panelOpen && tab === "files");
  const changeStats = useProjectDiffStats(gitRoot, panelOpen);


  useEffect(() => {
    setSessionListLimit(LIST_PAGE_SIZE);
    const scroller = sessionsScrollRef.current;
    if (scroller) scroller.scrollTop = 0;
  }, [sessionListKey]);

  useEffect(() => {
    if (tab !== "sessions" || !hasMoreSessions) return;
    const sentinel = loadMoreRef.current;
    const root = sessionsScrollRef.current;
    if (!sentinel || !root) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        setSessionListLimit((current) => current + LIST_PAGE_SIZE);
      },
      { root, rootMargin: "240px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [tab, hasMoreSessions, shownUngroupedCount]);

  useEffect(() => {
    setSessionFolders(loadSessionFolders(cwd));
    setPinnedSessionsCollapsed(loadPinnedSessionsCollapsed(cwd));
    setReminderSessionsCollapsed(loadReminderSessionsCollapsed(cwd));
    setRenamingFolderId(null);
    setFolderMenu(null);
    setSessionDrop(null);
    pendingFolderSessionIds.current.clear();
  }, [cwd]);

  useEffect(
    () =>
      subscribeSessionFolders(cwd, () => {
        setSessionFolders(loadSessionFolders(cwd));
      }),
    [cwd],
  );

  useSessionFolderPrune({
    cwd,
    pending,
    status,
    remoteProject,
    remoteLoaded: remote.loaded,
    projectSessions,
    openSessions,
    activeSessionId,
    activeListedSessionId,
    sessionFolders,
    setSessionFolders,
    pendingFolderSessionIds,
  });

  useEffect(() => {
    if (tab !== "sessions") return;
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [tab]);

  useEffect(() => {
    if (tab !== "sessions") {
      setFilterMenu(null);
      setSearchQuery("");
    }
  }, [tab]);

  useEffect(() => {
    if (!sessionMenu && !folderMenu && !filterMenu) return;
    const onScroll = () => {
      closeSessionMenu();
      setFolderMenu(null);
      setFilterMenu(null);
    };
    const scrollParent = sessionsScrollRef.current ?? window;
    scrollParent.addEventListener("scroll", onScroll, true);
    return () => scrollParent.removeEventListener("scroll", onScroll, true);
  }, [sessionMenu, folderMenu, filterMenu]);

  useEffect(() => {
    if (selectedSessionIds.size === 0) return;
    const clear = () => {
      selectionAnchorRef.current = null;
      contextSelectionRef.current = false;
      setSelectedSessionIds(new Set());
      setSessionMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      clear();
    };
    // A pointer landing off the cards drops the selection; a menu acting on
    // it stays open, and the cards handle their own clicks.
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      const el = target instanceof Element ? target : null;
      if (el?.closest("[data-session-card],[data-popover-side]")) return;
      clear();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [selectedSessionIds.size]);

  const commitSessionFolders = (next: SessionFolder[]) => {
    setSessionFolders(next);
    saveSessionFolders(cwd, next);
  };

  const onNewInFolder = (folderId: string) => {
    const sessionId = onNew?.();
    if (!sessionId) return;
    pendingFolderSessionIds.current.add(sessionId);
    setSearchQuery("");
    setSessionFolders((current) => {
      const next = setFolderCollapsed(
        addSessionToFolder(current, folderId, sessionId),
        folderId,
        false,
      );
      saveSessionFolders(cwd, next);
      return next;
    });
  };

  const menuTarget = sessionMenuTarget({
    sessionId: sessionMenu?.sessionId,
    selectedSessionIds,
    navigationIds: sessionNavigationIds,
    listedSessions,
    reminders,
    sessionFolders,
  });
  const {
    sessionIds: menuSessionIds,
    sessions: menuSessions,
    multiple: multipleMenuSessions,
    allPinned: allMenuSessionsPinned,
    allArchived: allMenuSessionsArchived,
  } = menuTarget;
  const menuFolder = folderMenu
    ? sessionFolders.find((folder) => folder.id === folderMenu.folderId)
    : undefined;
  const sessionMenuItems = buildSessionMenuItems(menuTarget, {
    sessionFolders,
    boardSessionIds,
    canOpenBeside: !!onOpenSessionBeside,
    canCancelReminders: !!onCancelReminders,
    canSetReminders: !!onSetReminders,
    canPin: !!(onPinSession || onPinSessions),
    canRename: !!onRenameSession,
    canLinkWorkItem: !!onSetSessionLinkedWorkItem,
    canShowOnBoard: !!onSessionBoard,
    canArchive: !!(onArchiveSession || onArchiveSessions),
    canDelete: !!(onDeleteSession || onDeleteSessions),
  });

  const onSessionContextMenu = (
    sessionId: string,
    e: ReactMouseEvent<HTMLDivElement>,
  ) => {
    e.preventDefault();
    e.stopPropagation();
    contextSelectionRef.current = !selectedSessionIds.has(sessionId);
    if (contextSelectionRef.current) {
      setSelectedSessionIds(new Set([sessionId]));
    }
    setFilterMenu(null);
    setFolderMenu(null);
    setSessionMenu({ x: e.clientX, y: e.clientY, sessionId });
  };

  const closeSessionMenu = () => {
    setSessionMenu(null);
    if (!contextSelectionRef.current) return;
    contextSelectionRef.current = false;
    selectionAnchorRef.current = null;
    setSelectedSessionIds(new Set());
  };

  const onFolderContextMenu = (
    folderId: string,
    e: ReactMouseEvent<HTMLButtonElement>,
  ) => {
    e.preventDefault();
    e.stopPropagation();
    setFilterMenu(null);
    setSessionMenu(null);
    setFolderMenu({ x: e.clientX, y: e.clientY, folderId });
  };

  const onSessionMenuPick = (id: string) => {
    if (!sessionMenu) return;
    const sessionId = sessionMenu.sessionId;
    const sessionIds = menuSessionIds;
    const providerSessionId = menuSessions[0]?.providerSessionId;
    const archived = allMenuSessionsArchived;
    const pinned = allMenuSessionsPinned;
    closeSessionMenu();
    if (id === "reminder:cancel") {
      onCancelReminders?.(sessionIds);
      return;
    }
    if (id.startsWith("reminder:")) {
      const dueAt = reminderTime(id);
      if (dueAt != null) {
        setReminderSessionsCollapsed(false);
        saveReminderSessionsCollapsed(cwd, false);
        onSetReminders?.(sessionIds, dueAt);
      }
      return;
    }
    if (id === "pin") {
      if (sessionIds.length > 1 && onPinSessions) {
        onPinSessions(sessionIds, !pinned);
      } else {
        for (const id of sessionIds) onPinSession?.(id, !pinned);
      }
      return;
    }
    if (id === "rename") {
      setRenamingSessionId(sessionId);
      return;
    }
    if (id === "copy-harness-session-id" || id === "copy-irgat-session-id") {
      const value =
        id === "copy-harness-session-id" ? providerSessionId : sessionId;
      if (value) {
        void copyText(value).catch((error) => {
          console.error("Failed to copy session ID:", error);
        });
      }
      return;
    }
    if (id === "link-work-item") {
      setLinkingSession(menuSessions[0] ?? null);
      return;
    }
    if (id === "board") {
      void onSessionBoard?.(sessionId);
      return;
    }
    if (id === "beside") {
      onOpenSessionBeside?.(sessionId);
      return;
    }
    if (id === "folder-new") {
      const { folders, id: createdId } = createFolderWithSessions(
        sessionFolders,
        sessionIds,
      );
      if (!createdId) return;
      commitSessionFolders(folders);
      setRenamingFolderId(createdId);
      return;
    }
    if (id.startsWith("folder-add:")) {
      const folderId = id.slice("folder-add:".length);
      const folders = sessionIds.reduce(
        (current, id) => addSessionToFolder(current, folderId, id),
        sessionFolders,
      );
      commitSessionFolders(setFolderCollapsed(folders, folderId, false));
      return;
    }
    if (id === "folder-remove") {
      commitSessionFolders(
        sessionIds.reduce(
          (current, id) => removeSessionFromFolder(current, id),
          sessionFolders,
        ),
      );
      return;
    }
    if (id === "archive") {
      if (sessionIds.length > 1 && onArchiveSessions) {
        onArchiveSessions(sessionIds, !archived);
      } else {
        for (const id of sessionIds) onArchiveSession?.(id, !archived);
      }
      return;
    }
    if (id === "delete") {
      if (sessionIds.length > 1 && onDeleteSessions) {
        onDeleteSessions(sessionIds);
      } else {
        for (const id of sessionIds) onDeleteSession?.(id);
      }
    }
  };

  const onFolderMenuPick = (id: string) => {
    if (!folderMenu) return;
    const folderId = folderMenu.folderId;
    setFolderMenu(null);
    if (id === "rename") {
      setRenamingFolderId(folderId);
      return;
    }
    if (id === "ungroup") {
      commitSessionFolders(dissolveFolder(sessionFolders, folderId));
    }
  };

  const onFolderColorChange = (colorIndex: number | null) => {
    if (!folderMenu) return;
    commitSessionFolders(
      setFolderColor(sessionFolders, folderMenu.folderId, colorIndex),
    );
  };

  const onFolderCustomColorChange = (color: string) => {
    if (!folderMenu) return;
    commitSessionFolders(
      setFolderCustomColor(sessionFolders, folderMenu.folderId, color),
    );
  };

  const onSessionListDrop = (
    draggedId: string,
    target: SessionListDropTarget,
  ) => {
    const { folders, createdId } = applySessionListDrop(
      sessionFolders,
      draggedId,
      target,
    );
    if (folders === sessionFolders) return;
    commitSessionFolders(folders);
    if (createdId) setRenamingFolderId(createdId);
  };

  const isSessionDrop = (kind: "folder" | "session", id: string) =>
    sessionDrop?.kind === kind && sessionDrop.id === id;

  const onSessionCardSelect = (
    sessionId: string,
    event: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean },
  ) => {
    contextSelectionRef.current = false;
    setSessionMenu(null);
    if (event.shiftKey) {
      const visibleIds = sessionListNavigationIds(
        sessionListEntries,
        searchNarrowed,
      );
      if (
        selectionAnchorRef.current &&
        !visibleIds.includes(selectionAnchorRef.current)
      ) {
        selectionAnchorRef.current = null;
      }
      const anchor = selectionAnchorRef.current ?? activeListedSessionId ?? sessionId;
      const start = visibleIds.indexOf(anchor);
      const end = visibleIds.indexOf(sessionId);
      const range =
        start < 0 || end < 0
          ? [sessionId]
          : visibleIds.slice(Math.min(start, end), Math.max(start, end) + 1);
      selectionAnchorRef.current = start < 0 ? sessionId : anchor;
      setSelectedSessionIds(
        (current) =>
          new Set(
            event.ctrlKey || event.metaKey ? [...current, ...range] : range,
          ),
      );
      return;
    }
    selectionAnchorRef.current = sessionId;
    if (event.ctrlKey || event.metaKey) {
      const next = toggleSessionSelection(selectedSessionIds, sessionId);
      if (next.size === 0) selectionAnchorRef.current = null;
      setSelectedSessionIds(next);
      return;
    }
    setSelectedSessionIds(new Set());
    setDrawerOpen(false);
    onSelectSession(sessionId);
  };

  const cardActions = useSessionCardActions({
    onSessionCardSelect,
    onOpenInboxItem,
    onPrefetchSession,
    onPlaceSessionOnPane,
    onSessionListDrop,
    onSessionContextMenu,
    onArchiveSession,
    setRenamingSessionId,
    onDeleteSession,
  });

  const sessionInsertMotion = useRef<SessionInsertMotion>({
    cwd: "",
    seen: new Set(),
  });
  // Runs after the rows' mount effects: a project's first paint never animates,
  // and rows that mount later (drawer opened, folder expanded) are not new.
  useLayoutEffect(() => {
    const motion = sessionInsertMotion.current;
    motion.cwd = cwd;
    for (const session of listedSessions) motion.seen.add(session.id);
  });

  const renderSessionCard = (session: SessionSummary, compact = false) =>
    renamingSessionId === session.id && onRenameSession ? (
      <SessionRenameRow
        session={session}
        isActive={session.id === activeListedSessionId}
        needsApproval={listedApprovalSessionIds.has(session.id)}
        onCommit={(title) => {
          onRenameSession(session.id, title);
          setRenamingSessionId(null);
        }}
        onCancel={() => setRenamingSessionId(null)}
      />
    ) : (
      <SessionCard
        session={session}
        isActive={session.id === activeListedSessionId}
        isSelected={selectedSessionIds.has(session.id)}
        busy={listedBusySessionIds.has(session.id)}
        done={unseenFinishedIds.has(session.id)}
        linkedUpdate={linkedSessionUpdateIds.has(session.id)}
        needsApproval={listedApprovalSessionIds.has(session.id)}
        interrupted={
          !remoteProject && !!interruptedSessionIds?.has(session.id)
        }
        dropTarget={isSessionDrop("session", session.id)}
        compact={compact}
        now={now}
        onSelect={cardActions.select}
        onOpenWorkItem={onOpenInboxItem && !remoteProject ? cardActions.openWorkItem : undefined}
        onPrefetch={onPrefetchSession ? cardActions.prefetch : undefined}
        onPlaceOnPane={
          onPlaceSessionOnPane ? cardActions.placeOnPane : undefined
        }
        onListDrop={
          reminderIds.has(session.id) ? undefined : cardActions.listDrop
        }
        onListDropTargetChange={setSessionDrop}
        onContextMenu={cardActions.contextMenu}
        onArchive={onArchiveSession ? cardActions.archive : undefined}
        onRename={onRenameSession ? cardActions.rename : undefined}
        onDelete={onDeleteSession ? cardActions.delete : undefined}
      />
    );

  const onSessionFiltersChange = (next: SessionSidebarFilters) => {
    setSessionFilters(next);
    saveSessionSidebarFilters(next);
  };

  const onFilterButtonClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (filterMenu) {
      setFilterMenu(null);
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    setSessionMenu(null);
    setFolderMenu(null);
    setFilterMenu({
      x: rect.right - 228,
      y: rect.bottom + 2,
    });
  };


  const onTabPick = (itemId: SidebarTab) => {
    onTabChange(itemId);
  };

  const onCompactTabPick = (itemId: SidebarTab) => {
    if (drawerMode) {
      setDrawerOpen(!(drawerVisible && tab === itemId));
    }
    onTabChange(itemId);
  };

  const changeAdditions = changeStats?.additions ?? 0;
  const changeDeletions = changeStats?.deletions ?? 0;
  const hasChanges = (changeStats?.files ?? 0) > 0;
  const changesLabel = changesTabLabel(changeAdditions, changeDeletions);

  const artifactsLabel = artifactsMenuLabel(artifactCount);
  const workspaceTabItems = (
    <WorkspaceTabItems
      tabs={visibleTabs}
      activeTab={tab}
      sortable={sortable}
      changesLabel={changesLabel}
      changeAdditions={changeAdditions}
      changeDeletions={changeDeletions}
      onPick={onTabPick}
    />
  );

  const workspaceHeader = (
    <div
      className="flex h-10 shrink-0 select-none items-center gap-1 border-b border-stroke pl-3 pr-1.5"
      data-tauri-drag-region="deep"
    >
      <div className="flex min-w-0 flex-1 items-center">
        {!remoteProject && cwd && cwd !== "~" ? (
          <SidebarWorktreeSwitcher
            cwd={cwd}
            tabStats={worktreeTabStats}
            onSelect={onSelectWorkspace}
            pending={workspaceSwitchPending}
            switchError={workspaceSwitchError}
          />
        ) : (
          <span className="min-w-0 truncate text-sm font-medium leading-tight">
            Workspace
          </span>
        )}
      </div>
      <WorkspaceTitleActions onSearch={onGoToFile} onNew={onNew} />
    </div>
  );

  const sidebarContent = (
    <aside
      ref={resize.setPaneRef}
      data-workspace-sidebar
      className="body-glass relative flex h-full min-h-0 shrink-0 flex-col border-r border-stroke"
    >
      {railVisible ? (
        <>
          {workspaceHeader}
          <div
            role="tablist"
            aria-label="Workspace"
            className="flex h-9 shrink-0 items-center gap-px border-b border-stroke px-2"
          >
            {workspaceTabItems}
          </div>
        </>
      ) : (
        <>
          {titleBarAbove ? null : (
            <div
              className="flex h-10 shrink-0 select-none items-center border-b border-stroke pr-1.5"
              data-tauri-drag-region="deep"
            >
              {IS_MAC ? <div className="w-[78px] shrink-0" /> : null}
              <DevModeSlot />
              <TabVisitNav
                canGoBack={canGoBack}
                canGoForward={canGoForward}
                onGoBack={onGoBack}
                onGoForward={onGoForward}
                onTogglePanel={
                  compactProjectRail ? undefined : onToggleProjectRail
                }
              />
            </div>
          )}
          {compactRailVisible ? workspaceHeader : null}
          {onSelectProject && !compactRailVisible ? (
            <SidebarProjectPicker
              cwd={cwd}
              recents={recents}
              busy={projectPathBusy(busyProjectPaths, cwd)}
              busyPaths={busyProjectPaths}
              onSelectProject={onSelectProject}
              onOpenProject={onOpenProject}
              onRemoveProject={onRemoveProject}
              onNew={onNew}
              onSearch={onSearch}
              onOpenInbox={onOpenInbox}
              onOpenChat={onOpenChat}
              chatActive={chatActive}
              chatIndicator={chatIndicator}
              chatShortcut={chatShortcut}
              onOpenNotificationSettings={onOpenNotificationSettings}
              onOpenNotes={notesEnabled ? onOpenNotes : undefined}
              onOpenAutomations={onOpenAutomations}
              onOpenKanban={onOpenKanban}
              onOpenFleet={onOpenFleet}
              onOpenMail={onOpenMail}
              onOpenIdeas={onOpenIdeas}
              onOpenFeed={onOpenFeed}
              searchActive={searchActive}
              inboxActive={inboxActive}
              notesActive={notesActive}
              automationsActive={automationsActive}
              kanbanActive={kanbanActive}
              fleetActive={fleetActive}
              mailActive={mailActive}
              ideasActive={ideasActive}
              feedActive={feedActive}
              fleetNeedsYou={fleetNeedsYou}
              onOpenArtifacts={openArtifacts}
              artifactsActive={artifactsActive}
              artifactCount={artifactCount}
              inboxUnseen={inboxUnseen}
              mailUnreadCount={mailUnreadCount}
            />
          ) : null}
          {!compactRailVisible ? (
            <div
              role="tablist"
              aria-label="Workspace"
              className="flex h-9 shrink-0 items-center gap-px overflow-visible border-b border-stroke px-2"
            >
              {workspaceTabItems}
            </div>
          ) : null}
        </>
      )}
      <>
        <div
          className={`flex min-h-0 flex-1 flex-col overflow-hidden ${
            tab === "files" ? "" : "hidden"
          }`}
        >
          {filesSearchOpen ? (
            <ProjectSearch
              cwd={gitRoot}
              focusToken={searchFocusToken}
              onOpenFile={onOpenFile}
              onClose={() => onFilesSearchOpenChange(false)}
            />
          ) : cwd && cwd !== "~" ? (
            <div className="flex min-h-0 flex-1 flex-col">
              {explorer.current ? (
                <FileTree
                  key={explorer.current.cwd}
                  cwd={explorer.current.cwd}
                  rootLabel={explorer.current.rootLabel}
                  onOpenFile={onOpenFile}
                  onOpenTerminal={remoteProject ? undefined : onOpenTerminal}
                  onFileMoved={onFileMoved}
                  onFileDeleted={onFileDeleted}
                  onSearch={onOpenFilesSearch}
                  gitStatuses={gitStatuses}
                />
              ) : null}
            </div>
          ) : (
            <p className="px-3 py-2 text-[12px] text-content/50">
              No project folder
            </p>
          )}
        </div>
        {tab === "sessions" && cwd && cwd !== "~" ? (
          <SessionsSearchBar
            query={searchQuery}
            onQueryChange={setSearchQuery}
            filtersActive={filtersActive}
            filterMenuOpen={!!filterMenu}
            onFilterButtonClick={onFilterButtonClick}
          />
        ) : null}
        <div
          ref={(el) => {
            sessionsLock(el);
            sessionsScrollRef.current = el;
          }}
          className={`sidebar-session-scroll min-h-0 flex-1 overflow-y-auto overscroll-none ${
            tab === "sessions" ? "" : "hidden"
          }`}
        >
          {!cwd || cwd === "~" ? (
            <p className="px-3 py-2 text-[12px] text-content/50">
              No project folder
            </p>
          ) : (
            <div>
              {/*
              A project's first load stays deliberately blank. The listing is
              served from a covering index and resolves within a frame or two,
              so a placeholder only ever flashed — reading as a glitch rather
              than as progress. This is checked before the empty state so that
              cannot claim "No sessions yet" before the rows have landed.
            */}
              {pendingFirstLoad ? null : status === "error" &&
                projectSessions.length === 0 ? (
                <p className="px-3 py-2 text-[12px] text-content/50">
                  Couldn’t load sessions
                </p>
              ) : visibleSessions.length === 0 ? (
                // A narrowed-down result is a transient answer to what the user
                // just typed, so it stays a quiet line of text. Only the genuine
                // "this project has nothing in it" case earns the illustration.
                narrowedByUser ? (
                  <p className="px-3 py-2 text-[12px] text-content/50">
                    {searchNarrowed
                      ? "No matching sessions"
                      : "No sessions match these filters"}
                  </p>
                ) : remoteProject && !remote.machine ? (
                  <p className="px-3 py-2 text-[12px] text-content/45">
                    This project’s machine isn’t connected on this computer.
                  </p>
                ) : (
                  <SessionsEmpty message="Sessions you start will show up here" />
                )
              ) : (
                <SessionListEntries
                  entries={sessionListEntries}
                  cwd={cwd}
                  motion={sessionInsertMotion}
                  renderSessionCard={renderSessionCard}
                  searchNarrowed={searchNarrowed}
                  busyIds={listedBusySessionIds}
                  doneIds={unseenFinishedIds}
                  approvalIds={listedApprovalSessionIds}
                  folderSortable={folderSortable}
                  visibleFolderIds={visibleFolderIds}
                  renamingFolderId={renamingFolderId}
                  isSessionDrop={isSessionDrop}
                  onToggleGroup={(kind, collapsed) => {
                    if (kind === "reminders") {
                      setReminderSessionsCollapsed(collapsed);
                      saveReminderSessionsCollapsed(cwd, collapsed);
                      return;
                    }
                    setPinnedSessionsCollapsed(collapsed);
                    savePinnedSessionsCollapsed(cwd, collapsed);
                  }}
                  onToggleFolder={(folder) =>
                    commitSessionFolders(
                      setFolderCollapsed(sessionFolders, folder.id, !folder.collapsed),
                    )
                  }
                  onCommitFolderRename={(folderId, name) => {
                    commitSessionFolders(renameFolder(sessionFolders, folderId, name));
                    setRenamingFolderId(null);
                  }}
                  onCancelFolderRename={() => setRenamingFolderId(null)}
                  onStartFolderRename={setRenamingFolderId}
                  onFolderContextMenu={onFolderContextMenu}
                  onNewInFolder={onNew ? onNewInFolder : undefined}
                  hasMore={hasMoreSessions}
                  loadMoreRef={loadMoreRef}
                />
              )}
            </div>
          )}
        </div>
        {tab === "artifacts" ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {artifactsPanel ?? (
              <p className="px-3 py-2 text-[12px] text-content/50">
                No project folder
              </p>
            )}
          </div>
        ) : null}
        {tab === "changes" ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <SourceControl
                cwd={gitRoot}
                enabled={panelOpen}
                textHarness={textHarness}
                selectedPath={selectedDiffPath}
                selectedKind={selectedDiffKind}
                selectedSha={selectedCommitSha}
                onOpenFile={
                  onOpenDiff ??
                  ((path) => onOpenFile(path, undefined, { exact: true }))
                }
                onOpenAllChanges={onOpenAllChanges ?? (() => {})}
                onOpenCommit={onOpenCommit ?? (() => {})}
              />
          </div>
        ) : null}
        {showSidebarFooter ? (
          <>
            <LiveAgentsPreview
              agents={liveAgents}
              activeSessionId={activeSessionId}
              onSelect={onSelectAgent}
              bottomSpacing={compactRailVisible}
            />
            <SidebarUpdateFooter
              update={updateNotice}
              onOpenWhatsNew={onOpenWhatsNew}
              onDismissUpdate={onDismissUpdate}
            />
            <div className="flex shrink-0 flex-col gap-px p-2 empty:hidden">
              <GithubStarPrompt />
              {!compactProjectRail ? (
                <RailAction
                  label="Settings"
                  icon={Settings}
                  onClick={onOpenSettings}
                  shortcut={`${MOD},`}
                  ariaLabel={`Settings (${MOD},)`}
                />
              ) : null}
            </div>
          </>
        ) : null}
      </>
      {sessionMenu ? (
        <ExplorerMenu
          x={sessionMenu.x}
          y={sessionMenu.y}
          items={sessionMenuItems}
          ariaLabel={
            multipleMenuSessions
              ? `${menuSessionIds.length} selected session actions`
              : "Session actions"
          }
          onPick={onSessionMenuPick}
          onClose={closeSessionMenu}
        />
      ) : null}
      {folderMenu ? (
        <ExplorerMenu
          x={folderMenu.x}
          y={folderMenu.y}
          items={FOLDER_MENU_ITEMS}
          ariaLabel="Folder actions"
          width={260}
          header={
            <FolderColorSwatches
              colorIndex={menuFolder?.colorIndex}
              customColor={menuFolder?.customColor}
              onChange={onFolderColorChange}
              onCustomChange={onFolderCustomColorChange}
            />
          }
          onPick={onFolderMenuPick}
          onClose={() => setFolderMenu(null)}
        />
      ) : null}
      {filterMenu ? (
        <SessionFiltersMenu
          x={filterMenu.x}
          y={filterMenu.y}
          harnesses={sessionHarnesses}
          filters={sessionFilters}
          onChange={onSessionFiltersChange}
          onClose={() => setFilterMenu(null)}
        />
      ) : null}
      {linkingSession ? (
        <LinkSessionWorkItemDialog
          initial={linkingSession.linkedWorkItem}
          sessionTitle={sessionDisplayTitle(
            linkingSession.title,
            linkingSession.harness,
          )}
          onSave={(item) => {
            onSetSessionLinkedWorkItem?.(linkingSession.id, item);
            setLinkingSession(null);
          }}
          onClose={() => setLinkingSession(null)}
        />
      ) : null}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize sidebar"
        aria-valuenow={resize.width}
        aria-valuemin={MIN_WIDTH}
        aria-valuemax={MAX_WIDTH}
        className={`absolute inset-y-0 -right-px z-10 w-1.5 cursor-col-resize touch-none ${
          resize.dragging ? "bg-content/15" : "hover:bg-content/10"
        }`}
        onPointerDown={resize.onPointerDown}
        onDoubleClick={resize.onDoubleClick}
      />
    </aside>
  );

  return (
    <div
      className={`flex h-full shrink-0 ${
        railVisible || compactRailVisible || sidebarVisible ? "" : "hidden"
      }`}
    >
      {compactRailVisible ? (
        <CompactProjectRail
          cwd={cwd}
          recents={recents}
          busy={projectPathBusy(busyProjectPaths, cwd)}
          busyPaths={busyProjectPaths}
          tabs={visibleTabs}
          activeTab={tab}
          tabShown={panelOpen}
          changesLabel={changesLabel}
          hasChanges={hasChanges}
          artifactsLabel={artifactsLabel}
          artifactCount={artifactCount}
          artifactsActive={artifactsActive}
          onOpenArtifacts={openArtifacts}
          inboxUnseen={inboxUnseen}
          mailUnreadCount={mailUnreadCount}
          onSelectProject={onSelectProject}
          onOpenProject={onOpenProject}
          onRemoveProject={onRemoveProject}
          onTabChange={onCompactTabPick}
          onSearch={onSearch}
          searchActive={searchActive}
          onOpenInbox={onOpenInbox}
          inboxActive={inboxActive}
          onOpenChat={onOpenChat}
          chatActive={chatActive}
          chatIndicator={chatIndicator}
          onOpenNotificationSettings={onOpenNotificationSettings}
          onOpenNotes={notesEnabled ? onOpenNotes : undefined}
          notesActive={notesActive}
          onOpenAutomations={onOpenAutomations}
          automationsActive={automationsActive}
          onOpenKanban={onOpenKanban}
          onOpenFleet={onOpenFleet}
          onOpenMail={onOpenMail}
          onOpenIdeas={onOpenIdeas}
          onOpenFeed={onOpenFeed}
          kanbanActive={kanbanActive}
          fleetActive={fleetActive}
          mailActive={mailActive}
          ideasActive={ideasActive}
          feedActive={feedActive}
          fleetNeedsYou={fleetNeedsYou}
          onOpenSettings={onOpenSettings}
          onTogglePanel={onToggleProjectRail}
          onLeaveActive={onGoBack}
          titleBarAbove={titleBarAbove}
          irgats={railIrgats}
          irgatViewActive={irgatViewActive}
        />
      ) : null}
      {railMounted.current && onSelectProject && onOpenProject ? (
        <ProjectRail
          fleetPanel={fleetPanel}
          visible={railVisible}
          cwd={cwd}
          recents={recents}
          inboxUnseen={inboxUnseen}
          busyPaths={busyProjectPaths}
          projectAlerts={projectAlerts}
          liveAgents={liveAgents}
          activeSessionId={activeSessionId}
          onSelectAgent={onSelectAgent}
          canGoBack={canGoBack}
          canGoForward={canGoForward}
          onGoBack={onGoBack}
          onGoForward={onGoForward}
          onSearch={onSearch}
          searchActive={searchActive}
          onOpenInbox={onOpenInbox}
          inboxActive={inboxActive}
          onOpenChat={onOpenChat}
          chatActive={chatActive}
          chatIndicator={chatIndicator}
          chatShortcut={chatShortcut}
          chats={chats}
          notesEnabled={notesEnabled}
          onOpenNotes={onOpenNotes}
          notesActive={notesActive}
          onOpenAutomations={onOpenAutomations}
          automationsActive={automationsActive}
          onOpenKanban={onOpenKanban}
          kanbanActive={kanbanActive}
          fleetActive={fleetActive}
          onOpenMail={onOpenMail}
          onOpenIdeas={onOpenIdeas}
          onOpenFeed={onOpenFeed}
          mailActive={mailActive}
          mailUnreadCount={mailUnreadCount}
          ideasActive={ideasActive}
          feedActive={feedActive}
          onOpenArtifacts={openArtifacts}
          artifactsActive={artifactsActive}
          artifactCount={artifactCount}
          onTogglePanel={onToggleProjectRail}
          onSelectProject={onSelectProject}
          onOpenProject={onOpenProject}
          onRemoveProject={onRemoveProject}
          settingsOpen={settingsOpen}
          settingsSection={settingsSection}
          onOpenSettings={onOpenSettings}
          onOpenNotificationSettings={onOpenNotificationSettings}
          onSelectSettingsSection={onSelectSettingsSection}
          onCloseSettings={onCloseSettings}
          updateNotice={updateNotice}
          onOpenWhatsNew={onOpenWhatsNew}
          onDismissUpdate={onDismissUpdate}
          irgats={railIrgats}
        />
      ) : null}
      {sidebarVisible ? sidebarContent : null}
      {drawerRendered ? (
        // Pinned to the right edge, so the sidebar slides in as the width grows.
        <div
          ref={drawerRef}
          data-sidebar-drawer={drawerClosing ? "closing" : "open"}
          inert={drawerClosing || undefined}
          className={`flex shrink-0 justify-end overflow-hidden ${
            drawerClosing ? "pointer-events-none" : ""
          }`}
        >
          {sidebarContent}
        </div>
      ) : null}
    </div>
  );
}

export const Sidebar = memo(SidebarComponent);


