import {
  useCallback,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  saveProjectRailOpen,
  saveSessionSidebarOpen,
  type SidebarTabId,
} from "../../features/settings/model/appearance";
import { confirmReload } from "../model/appLifecycle";

type SetFlag = Dispatch<SetStateAction<boolean>>;
type SetCount = Dispatch<SetStateAction<number>>;

type Options = {
  setProjectRailOpen: SetFlag;
  setSessionSidebarOpen: SetFlag;
  setSearchViewOpen: SetFlag;
  setInboxViewOpen: SetFlag;
  setNotesViewOpen: SetFlag;
  setAutomationsViewOpen: SetFlag;
  setKanbanViewOpen: SetFlag;
  setFleetViewOpen: (open: boolean) => void;
  setFilePickerOpen: SetFlag;
  setFilePickerInitialQuery: Dispatch<SetStateAction<string>>;
  setFilePickerResetToken: SetCount;
  setFilesSearchOpen: SetFlag;
  setSearchFocusToken: SetCount;
  setSidebarTab: (tab: SidebarTabId, project?: string) => void;
  dirtyFilesRef: RefObject<Set<string>>;
};

/**
 * Window chrome commands: showing or hiding the rails, the file picker and
 * command palette, Find in Project, and reloading the window.
 */
export function useChromeCommands({
  setProjectRailOpen,
  setSessionSidebarOpen,
  setSearchViewOpen,
  setInboxViewOpen,
  setNotesViewOpen,
  setAutomationsViewOpen,
  setKanbanViewOpen,
  setFleetViewOpen,
  setFilePickerOpen,
  setFilePickerInitialQuery,
  setFilePickerResetToken,
  setFilesSearchOpen,
  setSearchFocusToken,
  setSidebarTab,
  dirtyFilesRef,
}: Options) {
  const onToggleSidebar = useCallback(() => {
    setProjectRailOpen((open) => {
      const next = !open;
      saveProjectRailOpen(next);
      return next;
    });
  }, [setProjectRailOpen]);

  const onToggleSessionSidebar = useCallback(() => {
    setSessionSidebarOpen((open) => {
      const next = !open;
      saveSessionSidebarOpen(next);
      return next;
    });
  }, [setSessionSidebarOpen]);

  const onToggleProjectRail = useCallback(() => {
    setProjectRailOpen((open) => {
      const next = !open;
      saveProjectRailOpen(next);
      return next;
    });
  }, [setProjectRailOpen]);

  const onGoToFile = useCallback(() => {
    setSearchViewOpen(false);
    setInboxViewOpen(false);
    setNotesViewOpen(false);
    setAutomationsViewOpen(false);
    setKanbanViewOpen(false);
    setFleetViewOpen(false);
    setFilePickerInitialQuery("");
    setFilePickerResetToken((token) => token + 1);
    setFilePickerOpen(true);
  }, [
    setAutomationsViewOpen,
    setFilePickerInitialQuery,
    setFilePickerOpen,
    setFilePickerResetToken,
    setFleetViewOpen,
    setInboxViewOpen,
    setKanbanViewOpen,
    setNotesViewOpen,
    setSearchViewOpen,
  ]);
  const onOpenCommandPalette = useCallback(() => {
    setSearchViewOpen(false);
    setInboxViewOpen(false);
    setNotesViewOpen(false);
    setAutomationsViewOpen(false);
    setKanbanViewOpen(false);
    setFleetViewOpen(false);
    setFilePickerInitialQuery(">");
    setFilePickerResetToken((token) => token + 1);
    setFilePickerOpen(true);
  }, [
    setAutomationsViewOpen,
    setFilePickerInitialQuery,
    setFilePickerOpen,
    setFilePickerResetToken,
    setFleetViewOpen,
    setInboxViewOpen,
    setKanbanViewOpen,
    setNotesViewOpen,
    setSearchViewOpen,
  ]);
  const onReload = useCallback(() => {
    void (async () => {
      if (!(await confirmReload(dirtyFilesRef.current.size > 0))) return;
      window.location.reload();
    })();
  }, [dirtyFilesRef]);

  const onFindInProject = useCallback(() => {
    setSearchViewOpen(false);
    setInboxViewOpen(false);
    setNotesViewOpen(false);
    setAutomationsViewOpen(false);
    setKanbanViewOpen(false);
    setFleetViewOpen(false);
    setSidebarTab("files");
    setFilesSearchOpen(true);
    setSearchFocusToken((token) => token + 1);
  }, [
    setAutomationsViewOpen,
    setFilesSearchOpen,
    setFleetViewOpen,
    setInboxViewOpen,
    setKanbanViewOpen,
    setNotesViewOpen,
    setSearchFocusToken,
    setSearchViewOpen,
    setSidebarTab,
  ]);

  return {
    onToggleSidebar,
    onToggleSessionSidebar,
    onToggleProjectRail,
    onGoToFile,
    onOpenCommandPalette,
    onReload,
    onFindInProject,
  };
}
