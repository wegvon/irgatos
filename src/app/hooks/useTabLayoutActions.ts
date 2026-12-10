import { type Dispatch, type SetStateAction, useCallback } from "react";
import {
  findSurfacePane,
  leafIds,
  movePane,
  type PaneEdge,
  surfacePanes,
  withSurfacePanes,
} from "../../features/workspace/model/layout";
import { applyGroupedReorder } from "../../features/workspace/model/tabGroups";
import { applyDetachPaneToTab } from "../../features/workspace/model/workspaceTabGroups";
import { mergeOrderedSubset, orderByIds } from "../../shared/lib/reorder";
import { type CloseWorkspaceTabContext } from "../controllers/workspaceLayoutController";

type Options = Pick<
  CloseWorkspaceTabContext,
  "setTabs" | "tabsRef" | "activateTab"
> & {
  projectOfTab: (id: string) => string | undefined;
  setProjectTerminalFocused: Dispatch<SetStateAction<boolean>>;
};

/** Reordering tabs and files, and moving or detaching panes. */
export function useTabLayoutActions({
  activateTab,
  projectOfTab,
  setProjectTerminalFocused,
  setTabs,
  tabsRef,
}: Options) {
  const onReorderTabs = useCallback(
    (ids: string[], movedId?: string) => {
      setTabs((prev) => {
        const visibleIds = new Set(ids);
        const visibleTabs = prev.filter((tab) => visibleIds.has(tab.id));
        if (movedId) {
          const reordered = applyGroupedReorder(
            visibleTabs,
            ids,
            movedId,
            projectOfTab,
          );
          return reordered ? mergeOrderedSubset(prev, reordered) : prev;
        }
        return mergeOrderedSubset(prev, orderByIds(visibleTabs, ids));
      });
    },
    [projectOfTab, setTabs],
  );

  const onReorderFiles = useCallback(
    (paneId: string, ids: string[]) => {
      setTabs((prev) =>
        prev.map((tab) => {
          const found = findSurfacePane(tab, paneId);
          if (!found) return tab;
          return withSurfacePanes(
            tab,
            found.kind,
            surfacePanes(tab, found.kind).map((pane) =>
              pane.id === paneId
                ? { ...pane, files: orderByIds(pane.files, ids) }
                : pane,
            ),
          );
        }),
      );
    },
    [setTabs],
  );

  const onMovePane = useCallback(
    (fromId: string, toId: string, edge: PaneEdge) => {
      setTabs((prev) =>
        prev.map((tab) => {
          return leafIds(tab.layout).includes(fromId)
            ? {
                ...tab,
                layout: movePane(tab.layout, fromId, toId, edge),
                focusedId: fromId,
              }
            : tab;
        }),
      );
    },
    [setTabs],
  );

  const onDetachPane = useCallback(
    (paneId: string, targetTabId: string, position: "before" | "after") => {
      const result = applyDetachPaneToTab({
        tabs: tabsRef.current,
        paneId,
        targetTabId,
        position,
      });
      if (!result) return;

      tabsRef.current = result.tabs;
      setTabs(result.tabs);
      setProjectTerminalFocused(false);
      activateTab(result.activeTabId, result.focusedId);
    },
    [activateTab, setProjectTerminalFocused, setTabs, tabsRef],
  );

  return {
    onDetachPane,
    onMovePane,
    onReorderFiles,
    onReorderTabs,
  };
}
