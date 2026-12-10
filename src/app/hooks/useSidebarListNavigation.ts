import { useCallback, useRef, type RefObject } from "react";
import {
  loadRecents,
  normalizeProjectPath,
  projectRailItems,
  sameProjectPath,
} from "../../features/projects/model/recents";
import { adjacentItemId } from "../../features/workspace/model/tabKeys";
import {
  navigateSessionList,
  type NavigateSessionListContext,
} from "../controllers/workspaceLayoutController";

type Options = Omit<NavigateSessionListContext, "sessionNavigationIdsRef"> & {
  projectCwdRef: RefObject<string>;
  onSelectProject: (path: string) => void;
};

/** Keyboard stepping through the sidebar's session list and project rail. */
export function useSidebarListNavigation({
  tabsRef,
  activeTabIdRef,
  sessionsRef,
  setComposerFocused,
  onSelectRemoteSession,
  onPrefetchHistorySession,
  onSelectHistorySession,
  ensureOpenSession,
  setTabs,
  linkedSessionUpdatesRef,
  revealLinkedSessionUpdate,
  projectCwdRef,
  onSelectProject,
}: Options) {
  const sessionNavigationIdsRef = useRef<readonly string[]>([]);

  const onSessionNavigationOrder = useCallback((ids: readonly string[]) => {
    sessionNavigationIdsRef.current = ids;
  }, []);

  const onNavigateSessionList = useCallback(
    (delta: number, inCurrentTab = false) =>
      navigateSessionList(
        {
          tabsRef,
          activeTabIdRef,
          sessionsRef,
          sessionNavigationIdsRef,
          setComposerFocused,
          onSelectRemoteSession,
          onPrefetchHistorySession,
          onSelectHistorySession,
          ensureOpenSession,
          setTabs,
          linkedSessionUpdatesRef,
          revealLinkedSessionUpdate,
        },
        delta,
        inCurrentTab,
      ),
    [
      activeTabIdRef,
      ensureOpenSession,
      linkedSessionUpdatesRef,
      onPrefetchHistorySession,
      onSelectHistorySession,
      onSelectRemoteSession,
      revealLinkedSessionUpdate,
      sessionsRef,
      setComposerFocused,
      setTabs,
      tabsRef,
    ],
  );

  const onNavigateProjectList = useCallback(
    (delta: number) => {
      const current = normalizeProjectPath(projectCwdRef.current);
      const ids = projectRailItems(loadRecents(), current).map(
        (project) => project.path,
      );
      const next = adjacentItemId(ids, current, delta);
      if (!next || sameProjectPath(next, current)) return;
      onSelectProject(next);
    },
    [onSelectProject, projectCwdRef],
  );

  return {
    onSessionNavigationOrder,
    onNavigateSessionList,
    onNavigateProjectList,
  };
}
