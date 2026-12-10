import type { Session } from "../../features/sessions/model/session";
import {
  leafIds,
  type WorkspaceTab,
} from "../../features/workspace/model/layout";
import { workspaceTabWorktree } from "../../features/workspace/model/workspaceTabGroups";

/** The workspace a tab is pinned to, or else the worktree its sessions use. */
export function pinnedTabWorkspace(
  pins: ReadonlyMap<string, string>,
  tab: WorkspaceTab,
  list: readonly Session[],
) {
  const pinnedTab = pins.get(tab.id);
  if (pinnedTab) return pinnedTab;
  for (const id of leafIds(tab.layout)) {
    const pinned = pins.get(id);
    if (pinned) return pinned;
  }
  return workspaceTabWorktree(tab, list);
}
