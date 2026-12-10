import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
} from "react";
import { remoteSessionFor } from "../../features/connections/model/connections";
import { invalidateProjectFiles } from "../../features/files/model/fileIndex";
import { isFreeChatCwd } from "../../features/freechat/model/freeChat";
import {
  isRemoteProjectPath,
  looksLikeProject,
  rememberProject,
  sameProjectPath,
} from "../../features/projects/model/recents";
import {
  loadSessionFolders,
  placeSessionInFolder,
  saveSessionFolders,
  type SessionFolderTarget,
} from "../../features/sessions/model/sessionFolders";
import { type WorktreeFocus } from "../../features/source-control/model/worktreeFocus";
import { isFilesystemTab } from "../../features/workspace/model/layout";
import { pickFolders } from "../../platform/tauri/fs";
import { isEqualOrInside, rebasePath } from "../../shared/lib/paths";
import {
  dropOpenFiles,
  moveProjectLocation,
  type MoveProjectLocationContext,
  openProjectsInWorkspace,
  type OpenProjectsInWorkspaceContext,
  type OpenTerminalInWorkspaceContext,
  removeProject,
  type RemoveProjectContext,
} from "../controllers/workspaceLayoutController";
import { useWorkspaceNavigation } from "./useWorkspaceNavigation";

type WorkspaceNavigation = ReturnType<typeof useWorkspaceNavigation>;

type Options = OpenProjectsInWorkspaceContext &
  Omit<RemoveProjectContext, "onSelectProject"> &
  Omit<MoveProjectLocationContext, "onFileMoved"> & {
    closeIrgatView: () => void;
    cancelWorkspaceNavigation: () => void;
    selectNavigationWorkspace: WorkspaceNavigation["selectWorkspace"];
    selectNavigationProject: WorkspaceNavigation["selectProject"];
    sidebarCwdRef: RefObject<string>;
    viewDockRef: OpenTerminalInWorkspaceContext["viewDockRef"];
    setChatViewOpen: Dispatch<SetStateAction<boolean>>;
    setSettingsOpen: Dispatch<SetStateAction<boolean>>;
    revealTerminal: (fileId: string, toggle: boolean) => void;
  };

/** Selecting, opening, removing and moving projects, and following file moves. */
export function useProjectActions({
  activateTab,
  activeTabId,
  activeTabIdRef,
  cancelWorkspaceNavigation,
  closeIrgatView,
  insertBeside,
  invalidateLoadedSession,
  loadedSessionCache,
  onCwdChange,
  persistence,
  persistSession,
  projectCwdRef,
  projectTerminalsRef,
  readProjectReturnMemory,
  revealTerminal,
  selectNavigationProject,
  selectNavigationWorkspace,
  sessionLoads,
  sessionsRef,
  setActiveTabId,
  setAutomationsViewOpen,
  setChatViewOpen,
  setComposerFocused,
  setDirtyFiles,
  setFleetViewOpen,
  setHistory,
  setInboxViewOpen,
  setKanbanViewOpen,
  setLoadedProjects,
  setNotesViewOpen,
  setProjectCwd,
  setProjectTerminals,
  setRecents,
  setSearchViewOpen,
  setSessions,
  setSettingsOpen,
  setSidebarTabSelection,
  setStoredLinkedSessions,
  setTabs,
  sidebarCwdRef,
  tabsRef,
  turnGen,
  viewDockRef,
}: Options) {
  const onSelectWorkspace = useCallback(
    (focus?: WorktreeFocus) => {
      closeIrgatView();
      setProjectCwd(sidebarCwdRef.current);
      selectNavigationWorkspace(sidebarCwdRef.current, focus);
    },
    [closeIrgatView, setProjectCwd, sidebarCwdRef, selectNavigationWorkspace],
  );

  /**
   * Open a run of folders from one snapshot, committed in a single transition.
   *
   * Planning per folder from refs would read state React has not rendered yet,
   * so the whole run is planned first and applied here in selection order.
   */
  const openProjects = useCallback(
    (paths: readonly string[]) =>
      openProjectsInWorkspace(
        {
          readProjectReturnMemory,
          tabsRef,
          sessionsRef,
          activeTabIdRef,
          setSearchViewOpen,
          setInboxViewOpen,
          setNotesViewOpen,
          setAutomationsViewOpen,
          setKanbanViewOpen,
          setFleetViewOpen,
          onCwdChange,
          setSessions,
          setTabs,
          insertBeside,
          setProjectCwd,
          setActiveTabId,
          setComposerFocused,
          activateTab,
          setRecents,
        },
        paths,
      ),
    [
      activateTab,
      activeTabIdRef,
      insertBeside,
      onCwdChange,
      readProjectReturnMemory,
      sessionsRef,
      setActiveTabId,
      setAutomationsViewOpen,
      setComposerFocused,
      setFleetViewOpen,
      setInboxViewOpen,
      setKanbanViewOpen,
      setNotesViewOpen,
      setProjectCwd,
      setRecents,
      setSearchViewOpen,
      setSessions,
      setTabs,
      tabsRef,
    ],
  );

  const onSelectProject = useCallback(
    (path: string) => {
      closeIrgatView();
      cancelWorkspaceNavigation();
      openProjects([path]);
      selectNavigationProject(path);
    },
    [
      openProjects,
      closeIrgatView,
      cancelWorkspaceNavigation,
      selectNavigationProject,
    ],
  );

  const onShowTerminal = useCallback(
    (fileId: string) => {
      const dock = projectTerminalsRef.current.find((entry) =>
        entry.pane.files.some((file) => file.id === fileId),
      );
      const onScreen =
        !!dock && sameProjectPath(dock.projectPath, viewDockRef.current.path);
      if (onScreen) {
        // Already the dock on screen, the Irgat's or chat's included.
      } else if (dock && isFreeChatCwd(dock.projectPath)) {
        closeIrgatView();
        setChatViewOpen(true);
      } else if (dock && !looksLikeProject(dock.projectPath)) {
        // A Irgat's dock in home is no project to switch to; the terminal
        // shows once that Irgat is back on screen.
      } else if (dock && dock.projectPath !== projectCwdRef.current) {
        onSelectProject(dock.projectPath);
      } else {
        closeIrgatView();
      }
      setSearchViewOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setKanbanViewOpen(false);
      setSettingsOpen(false);
      revealTerminal(fileId, false);
    },
    [
      projectTerminalsRef,
      viewDockRef,
      projectCwdRef,
      setSearchViewOpen,
      setInboxViewOpen,
      setNotesViewOpen,
      setAutomationsViewOpen,
      setKanbanViewOpen,
      setSettingsOpen,
      revealTerminal,
      closeIrgatView,
      setChatViewOpen,
      onSelectProject,
    ],
  );

  const pickProject = useCallback(async () => {
    // Several folders can be taken at once; each opens as its own project, and
    // the last one selected ends up focused.
    openProjects(await pickFolders());
  }, [openProjects]);

  const onPlaceSessionInFolder = useCallback(
    (sessionId: string, target: SessionFolderTarget) => {
      const source = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      if (!source || !looksLikeProject(source.cwd)) return;
      const folders = loadSessionFolders(source.cwd);
      if (
        target.kind === "existing" &&
        !folders.some((folder) => folder.id === target.folderId)
      ) {
        return;
      }
      saveSessionFolders(
        source.cwd,
        placeSessionInFolder(
          folders,
          isRemoteProjectPath(source.cwd)
            ? (remoteSessionFor(sessionId) ?? sessionId)
            : sessionId,
          target,
        ),
      );
    },
    [sessionsRef],
  );

  const onRemoveProject = useCallback(
    (path: string, options: { purgeData: boolean }) =>
      removeProject(
        {
          projectCwdRef,
          setSidebarTabSelection,
          setRecents,
          tabsRef,
          sessionsRef,
          loadedSessionCache,
          sessionLoads,
          invalidateLoadedSession,
          persistence,
          turnGen,
          persistSession,
          activeTabIdRef,
          setSessions,
          setTabs,
          activeTabId,
          setActiveTabId,
          setDirtyFiles,
          setProjectTerminals,
          onSelectProject,
          setProjectCwd,
          setComposerFocused,
        },
        path,
        options,
      ),
    [
      activeTabId,
      activeTabIdRef,
      invalidateLoadedSession,
      loadedSessionCache,
      onSelectProject,
      persistSession,
      persistence,
      projectCwdRef,
      sessionLoads,
      sessionsRef,
      setActiveTabId,
      setComposerFocused,
      setDirtyFiles,
      setProjectCwd,
      setProjectTerminals,
      setRecents,
      setSessions,
      setSidebarTabSelection,
      setTabs,
      tabsRef,
      turnGen,
    ],
  );

  const onRestoreProject = useCallback(
    (path: string) => {
      setRecents(rememberProject(path));
      onSelectProject(path);
    },
    [onSelectProject, setRecents],
  );

  const onFileMoved = useCallback(
    (from: string, to: string) => {
      invalidateProjectFiles();
      setTabs((prev) =>
        prev.map((tab) => {
          return {
            ...tab,
            editorPanes: tab.editorPanes.map((pane) => ({
              ...pane,
              files: pane.files.map((file) =>
                isFilesystemTab(file)
                  ? { ...file, path: rebasePath(file.path, from, to) }
                  : file,
              ),
            })),
          };
        }),
      );
    },
    [setTabs],
  );

  const applyProjectLocationChange = useCallback(
    (from: string, to: string) =>
      moveProjectLocation(
        {
          sessionsRef,
          setSessions,
          loadedSessionCache,
          persistence,
          setHistory,
          setStoredLinkedSessions,
          setLoadedProjects,
          projectCwdRef,
          setProjectCwd,
          projectTerminalsRef,
          setProjectTerminals,
          setSidebarTabSelection,
          setRecents,
          onFileMoved,
        },
        from,
        to,
      ),
    [
      loadedSessionCache,
      onFileMoved,
      persistence,
      projectCwdRef,
      projectTerminalsRef,
      sessionsRef,
      setHistory,
      setLoadedProjects,
      setProjectCwd,
      setProjectTerminals,
      setRecents,
      setSessions,
      setSidebarTabSelection,
      setStoredLinkedSessions,
    ],
  );

  const onFileDeleted = useCallback(
    (path: string) => {
      invalidateProjectFiles();
      const dropped = new Set<string>();
      for (const tab of tabsRef.current) {
        for (const pane of tab.editorPanes) {
          for (const file of pane.files) {
            if (isFilesystemTab(file) && isEqualOrInside(file.path, path)) {
              dropped.add(file.id);
            }
          }
        }
      }
      setTabs((prev) =>
        prev.map((tab) =>
          dropOpenFiles(tab, (filePath) => isEqualOrInside(filePath, path)),
        ),
      );
      if (dropped.size === 0) return;
      setDirtyFiles((prev) => {
        const next = new Set(prev);
        for (const id of dropped) next.delete(id);
        return next;
      });
    },
    [setDirtyFiles, setTabs, tabsRef],
  );

  return {
    applyProjectLocationChange,
    onFileDeleted,
    onFileMoved,
    onPlaceSessionInFolder,
    onRemoveProject,
    onRestoreProject,
    onSelectProject,
    onSelectWorkspace,
    onShowTerminal,
    pickProject,
  };
}
