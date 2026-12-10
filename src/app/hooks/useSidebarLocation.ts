import { useCallback, useRef, useState } from "react";
import { remoteTabCwd } from "../../features/connections/model/connections";
import {
  remotePath,
  remoteProjectFor,
} from "../../features/connections/model/remoteProjects";
import {
  isRemoteProjectPath,
  looksLikeProject,
  normalizeProjectPath,
  sameProjectPath,
} from "../../features/projects/model/recents";
import {
  sessionWorkCwd,
  type Session,
} from "../../features/sessions/model/session";
import type { SidebarTabId } from "../../features/settings/model/appearance";
import {
  loadProjectSidebarTab,
  saveProjectSidebarTab,
} from "../../features/settings/model/projectSidebarTab";
import { useProjectBranches } from "../../features/source-control/hooks/useProjectBranches";
import { newTerminalCwd } from "../../features/terminal/model/terminalTab";
import {
  focusedFileTab,
  type WorkspaceTab,
} from "../../features/workspace/model/layout";
import { pathKey } from "../../shared/lib/paths";

type SidebarLocationOptions = {
  active: Session | undefined;
  activeTab: WorkspaceTab | undefined;
  projectCwd: string;
  historyErrorCwd: string | null;
  loadedProjects: ReadonlySet<string>;
};

/**
 * Where the sidebar, Git, Files and a new terminal point: the focused file's
 * project, else the active chat's, else the current project. Also the
 * sidebar's per-project tab and whether its history listing has arrived.
 */
export function useSidebarLocation({
  active,
  activeTab,
  projectCwd,
  historyErrorCwd,
  loadedProjects,
}: SidebarLocationOptions) {
  const activeFile = activeTab ? focusedFileTab(activeTab) : undefined;
  // A Irgat belongs to no project, so its view keeps the project in place.
  const sidebarCwd =
    activeFile?.projectCwd ?? activeFile?.cwd ?? active?.cwd ?? projectCwd;
  const sidebarCwdRef = useRef(sidebarCwd);
  sidebarCwdRef.current = sidebarCwd;
  const [sidebarTabSelection, setSidebarTabSelection] = useState<{
    project: string;
    tab: SidebarTabId;
  }>(() => ({
    project: pathKey(sidebarCwd),
    tab: loadProjectSidebarTab(sidebarCwd),
  }));
  const sidebarTab =
    sidebarTabSelection.project === pathKey(sidebarCwd)
      ? sidebarTabSelection.tab
      : loadProjectSidebarTab(sidebarCwd);
  const setSidebarTab = useCallback((tab: SidebarTabId, project?: string) => {
    const cwd = project ?? sidebarCwdRef.current;
    saveProjectSidebarTab(cwd, tab);
    setSidebarTabSelection({
      project: pathKey(cwd),
      tab: tab === "inbox" ? "sessions" : tab,
    });
  }, []);
  // The board opens on the project the sidebar shows; an Irgat chat or a
  // file outside any project leaves it on the current one.
  const boardCwd = looksLikeProject(sidebarCwd) ? sidebarCwd : projectCwd;
  const sidebarCwdKey =
    sidebarCwd && sidebarCwd !== "~" ? normalizeProjectPath(sidebarCwd) : null;
  const historyFailed =
    sidebarCwdKey != null && historyErrorCwd === sidebarCwdKey;
  // True from the very first frame that shows a project we have never listed,
  // so the sidebar can stay blank instead of flashing "No sessions yet".
  const historyPending =
    sidebarCwdKey != null &&
    !loadedProjects.has(sidebarCwdKey) &&
    !historyFailed;
  const gitCwd =
    activeFile?.cwd ?? (active ? sessionWorkCwd(active) : sidebarCwd);
  const terminalCwd = newTerminalCwd({
    activeFile,
    session: active,
    fallback: sidebarCwd,
  });
  const gitCwdBranches = useProjectBranches(
    gitCwd,
    Boolean(gitCwd) && gitCwd !== "~" && !isRemoteProjectPath(sidebarCwd),
  );
  const explorerRootLabel =
    active?.worktreeCwd && sameProjectPath(gitCwd, sessionWorkCwd(active))
      ? active.branch || gitCwdBranches?.current || undefined
      : undefined;
  const remoteFilesProject = remoteProjectFor(sidebarCwd);
  const filesCwd = remoteFilesProject
    ? isRemoteProjectPath(gitCwd)
      ? gitCwd
      : remotePath(
          remoteFilesProject.environmentId,
          remoteTabCwd(sidebarCwd, active?.id) ??
            (gitCwd && gitCwd !== sidebarCwd ? gitCwd : remoteFilesProject.cwd),
        )
    : gitCwd;
  const gitCwdRef = useRef(filesCwd);
  gitCwdRef.current = filesCwd;
  const projectBranches = useProjectBranches(
    sidebarCwd,
    Boolean(sidebarCwd) && sidebarCwd !== "~",
  );

  return {
    activeFile,
    sidebarCwd,
    sidebarCwdRef,
    sidebarTab,
    setSidebarTab,
    setSidebarTabSelection,
    boardCwd,
    historyFailed,
    historyPending,
    gitCwd,
    terminalCwd,
    explorerRootLabel,
    filesCwd,
    gitCwdRef,
    projectBranches,
  };
}
