import { type Dispatch, type SetStateAction, useEffect } from "react";
import { isolateTerminalPanes, type WorkspaceTab } from "../model/layout";

/** Keeps every tab's terminal panes in their own split after any tab change. */
export function useIsolatedTerminalPanes(
  tabs: WorkspaceTab[],
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>,
) {
  useEffect(() => {
    setTabs((prev) => {
      let changed = false;
      const next = prev.map((tab) => {
        const isolated = isolateTerminalPanes(tab);
        if (isolated !== tab) changed = true;
        return isolated;
      });
      return changed ? next : prev;
    });
  }, [tabs, setTabs]);
}
