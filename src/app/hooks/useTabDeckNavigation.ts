import { useCallback, useMemo, type RefObject } from "react";
import {
  isRemoteProjectPath,
  sameProjectPath,
} from "../../features/projects/model/recents";
import type { Session } from "../../features/sessions/model/session";
import type { WorktreeFocus } from "../../features/source-control/model/worktreeFocus";
import {
  leafIds,
  type WorkspaceTab,
} from "../../features/workspace/model/layout";
import {
  pruneTabVisitHistory,
  tabVisitBack,
  tabVisitForward,
  type TabVisitHistory,
} from "../../features/workspace/model/tabVisitHistory";
import {
  filterTabsForProject,
  workspaceTabCwd,
} from "../../features/workspace/model/workspaceTabGroups";
import { pathKey } from "../../shared/lib/paths";
import { pinnedTabWorkspace } from "./pinnedTabWorkspace";
import type { useWorkspaceNavigation } from "./useWorkspaceNavigation";

type TabDeckNavigationOptions = {
  tabs: WorkspaceTab[];
  tabsRef: RefObject<WorkspaceTab[]>;
  sessions: Session[];
  activeTabId: string;
  activeTabIdRef: RefObject<string>;
  projectCwd: string;
  sidebarCwd: string;
  projectWorktree: WorktreeFocus | null | undefined;
  navigationPins: ReturnType<typeof useWorkspaceNavigation>["pinned"];
  irgatViewIdRef: RefObject<string | null>;
  tabVisitRef: RefObject<TabVisitHistory>;
  tabVisitFromHistoryRef: RefObject<boolean>;
  commitTabVisit: (history: TabVisitHistory) => void;
  activateTab: (id: string) => void;
};

/**
 * The title bar's tab deck: the tabs of the current project and worktree,
 * next / previous / numbered tab, and back / forward through visited tabs.
 */
export function useTabDeckNavigation({
  tabs,
  tabsRef,
  sessions,
  activeTabId,
  activeTabIdRef,
  projectCwd,
  sidebarCwd,
  projectWorktree,
  navigationPins,
  irgatViewIdRef,
  tabVisitRef,
  tabVisitFromHistoryRef,
  commitTabVisit,
  activateTab,
}: TabDeckNavigationOptions) {
  /** Open tabs per workspace in the sidebar's project, keyed by worktree
   * path, so the switcher can show what each worktree still has open. */
  const worktreeTabStats = useMemo(() => {
    const stats = new Map<string, { tabs: number; busy: boolean }>();
    if (!sidebarCwd || sidebarCwd === "~" || isRemoteProjectPath(sidebarCwd))
      return stats;
    for (const tab of filterTabsForProject(tabs, sessions, sidebarCwd)) {
      const workspace =
        pinnedTabWorkspace(navigationPins.map, tab, sessions) ?? sidebarCwd;
      const key = pathKey(workspace);
      const entry = stats.get(key) ?? { tabs: 0, busy: false };
      entry.tabs += 1;
      entry.busy ||= leafIds(tab.layout).some(
        (id) => sessions.find((session) => session.id === id)?.busy,
      );
      stats.set(key, entry);
    }
    return stats;
  }, [tabs, sessions, sidebarCwd, navigationPins]);
  const deckProjectTabs = useMemo(() => {
    // A projectless session belongs to no project, so it stands on its own
    // rather than trailing the last project's tabs.
    const active = tabs.find((tab) => tab.id === activeTabId);
    if (active && !workspaceTabCwd(active, sessions)) return [active];
    // Each worktree keeps its own tabs; the others stay open, just hidden.
    const worktree = projectWorktree?.path ?? projectCwd;
    return filterTabsForProject(tabs, sessions, projectCwd).filter((tab) => {
      if (tab.id === activeTabId) return true;
      const workspace = pinnedTabWorkspace(navigationPins.map, tab, sessions);
      return !workspace || sameProjectPath(workspace, worktree);
    });
  }, [
    activeTabId,
    tabs,
    sessions,
    projectCwd,
    projectWorktree?.path,
    navigationPins,
  ]);

  const onNext = useCallback(() => {
    if (irgatViewIdRef.current) {
      activateTab(activeTabId);
      return;
    }
    const index = deckProjectTabs.findIndex((t) => t.id === activeTabId);
    if (index >= 0)
      activateTab(deckProjectTabs[(index + 1) % deckProjectTabs.length].id);
  }, [activateTab, activeTabId, deckProjectTabs, irgatViewIdRef]);

  const onPrev = useCallback(() => {
    if (irgatViewIdRef.current) {
      activateTab(activeTabId);
      return;
    }
    const index = deckProjectTabs.findIndex((t) => t.id === activeTabId);
    if (index >= 0) {
      activateTab(
        deckProjectTabs[
          (index - 1 + deckProjectTabs.length) % deckProjectTabs.length
        ].id,
      );
    }
  }, [activateTab, activeTabId, deckProjectTabs, irgatViewIdRef]);

  const onVisitBack = useCallback(() => {
    if (irgatViewIdRef.current) {
      activateTab(activeTabIdRef.current);
      return;
    }
    const openIds = new Set(tabsRef.current.map((tab) => tab.id));
    const pruned = pruneTabVisitHistory(
      tabVisitRef.current,
      openIds,
      activeTabIdRef.current,
    );
    const next = tabVisitBack(pruned);
    if (!next || !openIds.has(next.current)) return;
    tabVisitFromHistoryRef.current = true;
    commitTabVisit(next);
    activateTab(next.current);
  }, [
    activateTab,
    activeTabIdRef,
    commitTabVisit,
    irgatViewIdRef,
    tabVisitFromHistoryRef,
    tabVisitRef,
    tabsRef,
  ]);

  const onVisitForward = useCallback(() => {
    if (irgatViewIdRef.current) {
      activateTab(activeTabIdRef.current);
      return;
    }
    const openIds = new Set(tabsRef.current.map((tab) => tab.id));
    const pruned = pruneTabVisitHistory(
      tabVisitRef.current,
      openIds,
      activeTabIdRef.current,
    );
    const next = tabVisitForward(pruned);
    if (!next || !openIds.has(next.current)) return;
    tabVisitFromHistoryRef.current = true;
    commitTabVisit(next);
    activateTab(next.current);
  }, [
    activateTab,
    activeTabIdRef,
    commitTabVisit,
    irgatViewIdRef,
    tabVisitFromHistoryRef,
    tabVisitRef,
    tabsRef,
  ]);

  const onActivate = useCallback(
    (slot: number) => {
      const tab =
        slot < 0
          ? deckProjectTabs[deckProjectTabs.length - 1]
          : deckProjectTabs[slot];
      if (tab) activateTab(tab.id);
    },
    [activateTab, deckProjectTabs],
  );

  return {
    worktreeTabStats,
    deckProjectTabs,
    onNext,
    onPrev,
    onVisitBack,
    onVisitForward,
    onActivate,
  };
}
