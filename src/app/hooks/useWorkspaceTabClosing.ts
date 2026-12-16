import { type RefObject, useCallback } from "react";
import {
  findProjectTerminal,
  focusedDockTerminalId,
} from "../../features/projects/model/projectTerminal";
import { planWorkspaceTabClose } from "../../features/workspace/model/workspaceTabGroups";
import { remoteSessionTab } from "../controllers/remoteController";
import {
  clearTabSession,
  type ClearTabSessionContext,
  closeAllWorkspaceTabs,
  closeOtherWorkspaceFiles,
  closeWorkspaceFile,
  type CloseWorkspaceFileContext,
  closeWorkspacePane,
  type CloseWorkspacePaneContext,
  closeWorkspaceTab,
  type CloseWorkspaceTabContext,
  closeWorkspaceTabs,
  type OpenTerminalInWorkspaceContext,
  type RevealTerminalTabContext,
} from "../controllers/workspaceLayoutController";
import { useTabAutoClose } from "./useTabAutoClose";

const tabCloseScope = "project" as const;

type Options = Omit<
  CloseWorkspaceTabContext &
    CloseWorkspacePaneContext &
    ClearTabSessionContext &
    CloseWorkspaceFileContext,
  "tabCloseScope" | "onCloseTab" | "onCloseFile" | "onClearTabSession"
> & {
  onNew: () => void;
  onNewTerminal: () => void;
  onCloseProjectTerminal: (fileId: string) => void;
  projectTerminalFocusedRef: RefObject<boolean>;
  projectTerminalsRef: RevealTerminalTabContext["projectTerminalsRef"];
  viewDockRef: OpenTerminalInWorkspaceContext["viewDockRef"];
} & Pick<
    Parameters<typeof useTabAutoClose>[0],
    "unseenFinishedIds" | "openingSessionIds" | "remoteRunningRef"
  >;

/** Closing workspace tabs, panes and files, and the focus-aware ⌘T / ⌘W. */
export function useWorkspaceTabClosing({
  activateTab,
  activeTab,
  activeTabId,
  activeTabIdRef,
  closeIrgatView,
  dirtyFilesRef,
  irgatViewIdRef,
  onCloseProjectTerminal,
  onNew,
  onNewTerminal,
  openingSessionIds,
  persistSession,
  projectCwd,
  projectTerminalFocusedRef,
  projectTerminalsRef,
  refreshHistory,
  remoteRunningRef,
  sessionsRef,
  setComposerFocused,
  setDirtyFiles,
  setSessions,
  setTabs,
  sidebarCwd,
  tabs,
  tabsRef,
  tabWorkspace,
  tabWorktreeOf,
  unseenFinishedIds,
  viewDockRef,
}: Options) {
  const onCloseTab = useCallback(
    (id: string, opts?: { confirmedTerminalIds?: string[] }) =>
      closeWorkspaceTab(
        {
          tabsRef,
          sessionsRef,
          tabCloseScope,
          tabWorktreeOf,
          dirtyFilesRef,
          persistSession,
          setDirtyFiles,
          setTabs,
          activeTabIdRef,
          activateTab,
          refreshHistory,
          sidebarCwd,
        },
        id,
        opts,
      ),
    [
      activateTab,
      activeTabIdRef,
      dirtyFilesRef,
      persistSession,
      refreshHistory,
      sessionsRef,
      setDirtyFiles,
      setTabs,
      sidebarCwd,
      tabWorktreeOf,
      tabsRef,
    ],
  );

  const onCloseTabs = useCallback(
    (ids: string[], fallbackId: string, opts?: { confirmed?: boolean }) =>
      closeWorkspaceTabs(
        {
          tabsRef,
          dirtyFilesRef,
          sessionsRef,
          persistSession,
          setDirtyFiles,
          setTabs,
          activeTabIdRef,
          activateTab,
          refreshHistory,
          sidebarCwd,
        },
        ids,
        fallbackId,
        opts,
      ),
    [
      activateTab,
      activeTabIdRef,
      dirtyFilesRef,
      persistSession,
      refreshHistory,
      sessionsRef,
      setDirtyFiles,
      setTabs,
      sidebarCwd,
      tabsRef,
    ],
  );

  const tabAutoCloseNotice = useTabAutoClose({
    tabs,
    activeTabId,
    tabsRef,
    sessionsRef,
    activeTabIdRef,
    unseenFinishedIds,
    openingSessionIds,
    remoteRunningRef,
    onCloseTabs,
  });

  const onCloseOtherTabs = useCallback(() => {
    const current = tabsRef.current;
    const activeId = activeTabIdRef.current;
    if (!current.some((tab) => tab.id === activeId)) return;
    onCloseTabs(
      current.filter((tab) => tab.id !== activeId).map((tab) => tab.id),
      activeId,
    );
  }, [activeTabIdRef, onCloseTabs, tabsRef]);

  const onCloseFile = useCallback(
    (paneId: string, fileId: string) =>
      closeWorkspaceFile(
        {
          tabsRef,
          dirtyFilesRef,
          setDirtyFiles,
          sessionsRef,
          tabCloseScope,
          tabWorktreeOf,
          onCloseTab,
          projectCwd,
          setSessions,
          setTabs,
          setComposerFocused,
          activeTabId,
        },
        paneId,
        fileId,
      ),
    [
      activeTabId,
      dirtyFilesRef,
      onCloseTab,
      projectCwd,
      sessionsRef,
      setComposerFocused,
      setDirtyFiles,
      setSessions,
      setTabs,
      tabWorktreeOf,
      tabsRef,
    ],
  );

  const onCloseOtherFiles = useCallback(
    (paneId: string, fileId: string) =>
      closeOtherWorkspaceFiles(
        {
          tabsRef,
          dirtyFilesRef,
          setTabs,
          setDirtyFiles,
        },
        paneId,
        fileId,
      ),
    [dirtyFilesRef, setDirtyFiles, setTabs, tabsRef],
  );

  const onClearTabSession = useCallback(
    (id: string) =>
      clearTabSession(
        {
          tabs,
          sessionsRef,
          dirtyFilesRef,
          persistSession,
          tabWorkspace,
          setSessions,
          setDirtyFiles,
          setTabs,
          setComposerFocused,
          refreshHistory,
          sidebarCwd,
        },
        id,
      ),
    [
      tabs,
      sessionsRef,
      dirtyFilesRef,
      persistSession,
      tabWorkspace,
      setSessions,
      setDirtyFiles,
      setTabs,
      setComposerFocused,
      refreshHistory,
      sidebarCwd,
    ],
  );

  const onRemoteSessionDeleted = useCallback(
    (remoteSessionId: string) => {
      const tab = remoteSessionTab(tabsRef.current, remoteSessionId);
      if (!tab) return;
      const closePlan = planWorkspaceTabClose({
        tabs: tabsRef.current,
        sessions: sessionsRef.current,
        closingTabId: tab.id,
        scope: tabCloseScope,
        worktreeOf: tabWorktreeOf,
      });
      if (closePlan.action === "keep") onClearTabSession(tab.id);
      else onCloseTab(tab.id);
    },
    [onClearTabSession, onCloseTab, sessionsRef, tabWorktreeOf, tabsRef],
  );

  const onCloseAllTabs = useCallback(
    () =>
      closeAllWorkspaceTabs({
        closeIrgatView,
        tabsRef,
        activeTabIdRef,
        sessionsRef,
        tabCloseScope,
        tabWorktreeOf,
        onCloseTab,
        dirtyFilesRef,
        projectCwd,
        setSessions,
        setTabs,
        setDirtyFiles,
        setComposerFocused,
        onCloseTabs,
        onClearTabSession,
      }),
    [
      closeIrgatView,
      tabsRef,
      activeTabIdRef,
      sessionsRef,
      tabWorktreeOf,
      onCloseTab,
      dirtyFilesRef,
      projectCwd,
      setSessions,
      setTabs,
      setDirtyFiles,
      setComposerFocused,
      onCloseTabs,
      onClearTabSession,
    ],
  );

  const onClosePane = useCallback(
    (sessionId?: string) =>
      closeWorkspacePane(
        {
          irgatViewIdRef,
          closeIrgatView,
          setComposerFocused,
          activeTab,
          onCloseFile,
          sessionsRef,
          tabsRef,
          tabCloseScope,
          tabWorktreeOf,
          onClearTabSession,
          onCloseTab,
          persistSession,
          setTabs,
          refreshHistory,
          sidebarCwd,
        },
        sessionId,
      ),
    [
      irgatViewIdRef,
      closeIrgatView,
      setComposerFocused,
      activeTab,
      onCloseFile,
      sessionsRef,
      tabsRef,
      tabWorktreeOf,
      onClearTabSession,
      onCloseTab,
      persistSession,
      setTabs,
      refreshHistory,
      sidebarCwd,
    ],
  );

  /** The dock terminal that ⌘T / ⌘W act on while the keyboard is in the dock. */
  const focusedDockTerminal = useCallback(() => {
    // Require DOM focus as well as the dock flag: the flag outlives clicks on
    // chrome that does not clear it, and the shortcuts must follow the keyboard.
    const dockFocused =
      projectTerminalFocusedRef.current &&
      Boolean(document.activeElement?.closest("[data-project-terminal-dock]"));
    return focusedDockTerminalId(
      findProjectTerminal(
        projectTerminalsRef.current,
        viewDockRef.current.path,
      ),
      dockFocused,
    );
  }, [projectTerminalFocusedRef, projectTerminalsRef, viewDockRef]);

  /** ⌘T / Ctrl+T: add a dock terminal while the dock has focus, else a tab. */
  const onNewFocused = useCallback(() => {
    if (focusedDockTerminal()) onNewTerminal();
    else onNew();
  }, [focusedDockTerminal, onNew, onNewTerminal]);

  /** ⌘W / Ctrl+W: close the focused dock terminal, else the focused pane. */
  const onCloseFocused = useCallback(() => {
    const fileId = focusedDockTerminal();
    if (fileId) onCloseProjectTerminal(fileId);
    else onClosePane();
  }, [focusedDockTerminal, onCloseProjectTerminal, onClosePane]);

  const onCloseTitleTab = useCallback(
    (id: string) => {
      closeIrgatView();
      const closePlan = planWorkspaceTabClose({
        tabs: tabsRef.current,
        sessions: sessionsRef.current,
        closingTabId: id,
        scope: tabCloseScope,
        worktreeOf: tabWorktreeOf,
      });
      if (closePlan.action === "keep" && id === activeTabIdRef.current) {
        onClosePane();
        return;
      }
      onCloseTab(id);
    },
    [
      activeTabIdRef,
      closeIrgatView,
      onClosePane,
      onCloseTab,
      sessionsRef,
      tabWorktreeOf,
      tabsRef,
    ],
  );

  return {
    onCloseAllTabs,
    onCloseFile,
    onCloseFocused,
    onCloseOtherFiles,
    onCloseOtherTabs,
    onClosePane,
    onCloseTab,
    onCloseTabs,
    onCloseTitleTab,
    onNewFocused,
    onRemoteSessionDeleted,
    tabAutoCloseNotice,
  };
}
