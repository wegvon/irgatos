import { useIsland } from "../hooks/useIsland";
import type { FleetOptions } from "../../features/fleet/model/fleet";
import {
  type LinkedWorkItem,
  sessionNeedsInput,
  sessionDisplayTitle,
  type HarnessId,
  type Session,
  newSession,
  newDefaultSession,
  sessionWorkCwd,
  retargetSessionToProject,
} from "../../features/sessions/model/session";
import {
  useEffect,
  useMemo,
  useRef,
  type RefObject,
  type Dispatch,
  type SetStateAction,
} from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import type { Tab as TitleTab } from "../shell/TitleBar";
import {
  worktreeFocus,
  type WorktreeFocus,
} from "../../features/source-control/model/worktreeFocus";
import {
  basename,
  type GitFileDiffKind,
  notifyGitChanged,
} from "../../platform/tauri/fs";
import {
  firstLeafId,
  focusedFileTab,
  isFilesystemTab,
  isCommitTab,
  isTerminalTab,
  leafIds,
  previewWorkspaceFile,
  removePane,
  siblingLeafId,
  type EditorPane,
  type FilePaneTab,
  type WorkspaceTab,
  leaf,
  closeSurfacePanes,
  resetTabToSession,
  closeLeaf,
  findSurfacePane,
  type PaneEdge,
  surfacePanes,
  withSurfacePanes,
  newTab,
  newFileTab,
  openChangesTab,
  openEditorTab,
  openSessionChangesTab,
  type FocusDir,
  type SplitDir,
  replaceLeafId,
  newTerminalFile,
  newTerminalWorkspaceTab,
  nextTerminalTitle,
  openTerminalTab,
} from "../../features/workspace/model/layout";
import {
  type SidePanes,
  openBeside,
  type SidePaneKey,
} from "../../features/workspace/model/sidePanes";
import { releaseNotesTitle } from "../model/releaseNotes";
import { terminalTabLabel } from "../../features/terminal/model/terminalTab";
import {
  displayPath,
  projectName,
  isEqualOrInside,
  pathKey,
} from "../../shared/lib/paths";
import {
  isRemoteProjectPath,
  sameProjectPath,
  type RecentProject,
  archiveProject,
  forgetProject,
  looksLikeProject,
  normalizeProjectPath,
  rememberProject,
  replaceProjectPath,
  isLocalProject,
} from "../../features/projects/model/recents";
import type { RateLimitProvider } from "../../features/providers/model/rateLimits";
import {
  cachedRemoteSessionSummary,
  remotePendingWorktree,
  remoteSessionFor,
  rememberRemotePendingWorktree,
  rememberRemoteSession,
} from "../../features/connections/model/connections";
import {
  isBlankSession,
  reconcileProjectReturn,
  type ProjectReturnMemory,
} from "../../features/projects/model/projectReturn";
import {
  type DockSide,
  type ProjectTerminalDock as ProjectTerminal,
  mapProjectTerminal,
  selectDockTerminal,
  withDockOpen,
  type ViewDock,
} from "../../features/projects/model/projectTerminal";
import {
  saveWorkspaceSnapshot,
  shouldPersistSession,
  upsertSession,
  rebaseProjectSessions,
  type SessionSummary,
} from "../../features/sessions/data/sessionStore";
import {
  collectWorkspaceSnapshot,
  workspaceSnapshotKey,
} from "../../features/workspace/model/workspaceSnapshot";
import {
  confirmCloseTerminals,
  confirmCloseTerminal,
} from "../../features/terminal/model/terminalClose";
import {
  planWorkspaceTabClose,
  applyPlaceSessionOnPane,
  filterTabsForProject,
  focusedWorkspaceTabCwd,
  applyPlaceTabOnPane,
  switchSessionInTab,
} from "../../features/workspace/model/workspaceTabGroups";
import {
  forgetHarnessSession,
  cancelHarnessTurn,
} from "../../integrations/harness";
import { SessionPersistence } from "./sessionController";
import type { SidebarTabId } from "../../features/settings/model/appearance";
import { loadProjectSidebarTab } from "../../features/settings/model/projectSidebarTab";
import { sessionChildHarnesses } from "../../features/sessions/model/handoff";
import {
  removeProjectData,
  rebaseProjectData,
} from "../../features/projects/model/projectData";
import { forgetProjectLocation } from "../../features/projects/model/projectLocation";
import { rememberLoadedSession } from "../../features/sessions/data/sessionCache";
import { orchestrator } from "../../features/orchestration/model/orchestration";
import {
  listWorktrees,
  sessionInWorktree,
  type Worktree,
} from "../../features/source-control/model/worktrees";
import {
  flushSessionCheckpoint,
  keepSessionChanges,
  notifyReviewChanged,
} from "../../features/sessions/model/checkpoint";
import {
  removeTabFromGroup,
  tabGroupProject,
} from "../../features/workspace/model/tabGroups";
import {
  planProjectOpenRun,
  type ProjectOpenStep,
} from "../../features/projects/model/projectOpenRun";
import { rebaseCiRepairs } from "../../features/inbox/model/ciRepairTracking";
import { notifyDirsChanged } from "../../features/files/model/fileTree";
import {
  rememberOpenedFile,
  resolveOpenablePath,
} from "../../features/files/model/fileIndex";
import {
  loadDiffViewer,
  saveAutosave,
  type SettingsSectionId,
  keybindingPressed,
  matchCustomKeybinding,
} from "../../features/settings/model/settings";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { IS_MAC } from "../../platform/tauri/platform";
import {
  applyUiScale,
  loadUiScale,
  saveUiScale,
  UI_SCALE_DEFAULT,
  zoomInUiScale,
  zoomOutUiScale,
} from "../../features/settings/model/uiScale";
import { runUpdateFlow } from "../model/updater";
import { NOTIFICATION_CLICK_EVENT } from "../../features/notifications/model/notifications";
import { terminalIdFromTarget } from "../../features/terminal/model/agentDetection/terminalAgentStore";
import {
  irgatForSession,
  isIrgatSession,
} from "../../features/irgats/model/irgat";
import type { SettingsAnchor } from "../../features/settings/ui/SettingsView";
import {
  openFindInActiveEditor,
  handleEditorFindKey,
} from "../../features/files/editor/editorSearch";
import { resolveZoomKeybinding } from "../../features/settings/model/zoomKeybinding";
import { resolveAppShortcut } from "../../features/settings/model/appShortcuts";
import {
  shouldHandleListNavigation,
  tabCommand,
  tabCommandForKeybinding,
  tabCommandKeybinding,
  adjacentItemId,
} from "../../features/workspace/model/tabKeys";
import type { InboxSessionPortal } from "../../features/inbox/ui/InboxDiscussionPanel";
import { isFreeChatSession } from "../../features/freechat/model/freeChat";
import type { LinkedSessionUpdate } from "../../features/inbox/model/linkedSessionUpdates";

/** A linked work item open in the side panel, with the chat it came from. */
export type LinkedWorkItemPanelState = {
  item: LinkedWorkItem;
  sessionId: string;
  cwd: string;
};

export function openSessionIds(tabs: WorkspaceTab[]): Set<string> {
  const ids = new Set<string>();
  for (const tab of tabs) {
    for (const id of leafIds(tab.layout)) ids.add(id);
  }
  return ids;
}

export function filesInWorkspaceTabs(
  tabs: readonly WorkspaceTab[],
): FilePaneTab[] {
  return tabs.flatMap((tab) => [
    ...tab.editorPanes.flatMap((pane) => pane.files),
    ...(tab.terminalPanes ?? []).flatMap((pane) => pane.files),
  ]);
}

/** Stable empty tab list for the title bar while a Irgat is in full view. */
export const NO_TITLE_TABS: [] = [];
export const NO_USAGE_PROVIDERS: RateLimitProvider[] = [];
export const NO_SIDE_PANES: SidePanes = { ids: [], sizes: [1] };

/** Native sheet. `window.confirm` is swallowed when a macOS menu accelerator fires. */
export function confirmDiscardUnsaved(message: string): Promise<boolean> {
  return ask(message, { title: "Irgatos", kind: "warning" });
}

export function titleTabsEqual(a: TitleTab[], b: TitleTab[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((tab, index) => {
    const other = b[index];
    return (
      other != null &&
      tab.id === other.id &&
      tab.project === other.project &&
      tab.title === other.title &&
      tab.sessionCount === other.sessionCount &&
      tab.dirty === other.dirty &&
      tab.more.join("\u0000") === other.more.join("\u0000") &&
      tab.harnesses.join("\u0000") === other.harnesses.join("\u0000") &&
      tab.busyHarnesses.join("\u0000") === other.busyHarnesses.join("\u0000") &&
      (tab.doneHarnesses ?? []).join("\u0000") ===
        (other.doneHarnesses ?? []).join("\u0000") &&
      tab.files.join("\u0000") === other.files.join("\u0000") &&
      tab.multiPane === other.multiPane &&
      tab.fileFocused === other.fileFocused &&
      tab.blank === other.blank &&
      tab.terminal === other.terminal &&
      tab.previewFileId === other.previewFileId &&
      tab.groupId === other.groupId
    );
  });
}

/** The worktree a project's workspace currently shows. */
export function currentWorkspace(project: string): string {
  return worktreeFocus(project)?.path ?? project;
}

export function conversationTitle(session: Session): string {
  const hostId = isRemoteProjectPath(session.cwd)
    ? remoteSessionFor(session.id)
    : undefined;
  const remote = hostId
    ? cachedRemoteSessionSummary(session.cwd, hostId)
    : undefined;
  const title = sessionDisplayTitle(
    remote?.title ?? session.title,
    remote?.harness ?? session.harness,
  );
  return title === "New session" ? "" : title;
}

export function selectedChangePath(
  tab: WorkspaceTab,
  gitCwd?: string,
): string | undefined {
  const file = focusedFileTab(tab);
  if (!file || !isFilesystemTab(file) || !file.review) return undefined;
  return displayPath(file.path, gitCwd || file.cwd);
}

export function selectedChangeKind(
  tab: WorkspaceTab,
): GitFileDiffKind | undefined {
  const file = focusedFileTab(tab);
  return file?.review ? file.changeKind : undefined;
}

export function selectedCommitSha(tab: WorkspaceTab): string | undefined {
  const focused = focusedFileTab(tab);
  if (focused && isCommitTab(focused)) return focused.commit.sha;
  for (const pane of tab.editorPanes) {
    const file = pane.files.find((entry) => entry.id === pane.activeFileId);
    if (file && isCommitTab(file)) return file.commit.sha;
  }
}

export function isBlankWorkspaceTab(
  tab: WorkspaceTab,
  sessions: Session[],
): boolean {
  if (tab.editorPanes.some((pane) => pane.files.length > 0)) return false;
  if ((tab.terminalPanes ?? []).some((pane) => pane.files.length > 0))
    return false;
  const ids = leafIds(tab.layout);
  if (ids.length !== 1) return false;
  if (remoteSessionFor(ids[0]) || remotePendingWorktree(ids[0])) return false;
  return isBlankSession(sessions.find((entry) => entry.id === ids[0]));
}

export function toTitleTab(
  tab: WorkspaceTab,
  sessions: Session[],
  dirtyFiles: Set<string>,
  unseenFinishedIds: ReadonlySet<string>,
): TitleTab {
  const paneIds = leafIds(tab.layout);
  const multiPane = paneIds.length > 1;
  const tabSessions = paneIds
    .map((id) => sessions.find((session) => session.id === id))
    .filter((session): session is Session => session != null);
  const sessionFocused = tabSessions.some(
    (session) => session.id === tab.focusedId,
  );
  const fileFocused =
    !sessionFocused &&
    (tab.editorPanes.some((pane) => pane.id === tab.focusedId) ||
      (tab.terminalPanes ?? []).some((pane) => pane.id === tab.focusedId));
  const focused =
    sessions.find((session) => session.id === tab.focusedId) ?? tabSessions[0];

  const seen = new Set<HarnessId>();
  const harnesses: HarnessId[] = [];
  const busySeen = new Set<HarnessId>();
  const busyHarnesses: HarnessId[] = [];
  const doneSeen = new Set<HarnessId>();
  const doneHarnesses: HarnessId[] = [];
  const ordered = focused
    ? [focused, ...tabSessions.filter((session) => session.id !== focused.id)]
    : tabSessions;
  for (const session of ordered) {
    if (
      session.busy &&
      !sessionNeedsInput(session) &&
      !busySeen.has(session.harness)
    ) {
      busySeen.add(session.harness);
      busyHarnesses.push(session.harness);
    }
    if (unseenFinishedIds.has(session.id) && !doneSeen.has(session.harness)) {
      doneSeen.add(session.harness);
      doneHarnesses.push(session.harness);
    }
    if (seen.has(session.harness)) continue;
    seen.add(session.harness);
    harnesses.push(session.harness);
  }

  const files: string[] = [];
  const seenKeys = new Set<string>();
  const pushFile = (file: FilePaneTab) => {
    const key = file.terminal
      ? `terminal:${file.id}`
      : file.plan
        ? `plan:${file.plan.blockId}`
        : file.releaseNotes
          ? `release-notes:${file.releaseNotes.version}`
          : file.path;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    files.push(
      file.plan?.title?.trim() ||
        file.artifact?.title.trim() ||
        (file.releaseNotes
          ? releaseNotesTitle(file.releaseNotes.version)
          : file.terminal
            ? terminalTabLabel(file)
            : basename(file.path)),
    );
  };
  const focusedPane =
    tab.editorPanes.find((pane) => pane.id === tab.focusedId) ??
    (tab.terminalPanes ?? []).find((pane) => pane.id === tab.focusedId);
  const otherPanes = [
    ...tab.editorPanes.filter((pane) => pane.id !== focusedPane?.id),
    ...(tab.terminalPanes ?? []).filter((pane) => pane.id !== focusedPane?.id),
  ];
  const panes = focusedPane ? [focusedPane, ...otherPanes] : otherPanes;
  for (const pane of panes) {
    const active = pane.files.find((file) => file.id === pane.activeFileId);
    if (active) pushFile(active);
  }
  for (const pane of panes) {
    for (const file of pane.files) pushFile(file);
  }

  const more = tabSessions
    .filter((session) => session.id !== focused?.id)
    .map(conversationTitle)
    .filter(Boolean);

  const hasTerminal = (tab.terminalPanes ?? []).some((pane) =>
    pane.files.some(isTerminalTab),
  );
  const focusedFile = focusedFileTab(tab);

  return {
    id: tab.id,
    project: focused
      ? projectName(focused.cwd)
      : focusedFile
        ? projectName(focusedFile.projectCwd ?? focusedFile.cwd)
        : "~",
    title: focused ? conversationTitle(focused) : "",
    more,
    sessionCount: tabSessions.length,
    harnesses,
    busyHarnesses,
    doneHarnesses,
    files,
    multiPane,
    fileFocused,
    blank: isBlankWorkspaceTab(tab, sessions),
    dirty: tab.editorPanes.some((pane) =>
      pane.files.some(
        (file) => isFilesystemTab(file) && dirtyFiles.has(file.id),
      ),
    ),
    terminal: hasTerminal && harnesses.length === 0,
    previewFileId: previewWorkspaceFile(tab)?.id,
    groupId: tab.groupId,
  };
}

export function dropOpenFiles(
  tab: WorkspaceTab,
  shouldDrop: (path: string) => boolean,
): WorkspaceTab {
  let layout = tab.layout;
  let focusedId = tab.focusedId;
  const editorPanes: EditorPane[] = [];
  for (const pane of tab.editorPanes) {
    const files = pane.files.filter(
      (file) => !isFilesystemTab(file) || !shouldDrop(file.path),
    );
    if (files.length === 0) {
      const sibling = siblingLeafId(layout, pane.id);
      const withoutPane = removePane(layout, pane.id);
      if (withoutPane) {
        layout = withoutPane;
        if (focusedId === pane.id)
          focusedId = sibling ?? firstLeafId(withoutPane);
      }
      continue;
    }
    editorPanes.push({
      ...pane,
      files,
      activeFileId: files.some((file) => file.id === pane.activeFileId)
        ? pane.activeFileId
        : files[0].id,
    });
  }
  return { ...tab, layout, focusedId, editorPanes };
}

export type WorkspaceSnapshotSync = {
  /** A window handed a transfer does not own the saved workspace. */
  enabled: boolean;
  tabs: WorkspaceTab[];
  sessions: Session[];
  activeTabId: string;
  projectCwd: string;
  projectReturnRef: RefObject<ProjectReturnMemory>;
  projectTerminals: ProjectTerminal[];
  lastDockSide: DockSide | null;
  keepWorkspaceTab: (tab: WorkspaceTab) => boolean;
  /** Changes that reshape the workspace without touching the lists above. */
  worktree: string | undefined;
  navigationRevision: number;
};

/** Saves the tab and split layout shortly after it settles. */
export function useWorkspaceSnapshotSync({
  enabled,
  tabs,
  sessions,
  activeTabId,
  projectCwd,
  projectReturnRef,
  projectTerminals,
  lastDockSide,
  keepWorkspaceTab,
  worktree,
  navigationRevision,
}: WorkspaceSnapshotSync): void {
  const workspaceSyncKey = useRef<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const snapshot = collectWorkspaceSnapshot(
      tabs,
      sessions,
      activeTabId,
      projectCwd,
      reconcileProjectReturn({
        memory: projectReturnRef.current,
        tabs,
        sessions,
        activeTabId,
      }),
      projectTerminals,
      lastDockSide ?? undefined,
      keepWorkspaceTab,
    );
    const key = workspaceSnapshotKey(snapshot);
    if (workspaceSyncKey.current === key) return;
    workspaceSyncKey.current = key;
    const timer = window.setTimeout(() => {
      void saveWorkspaceSnapshot(snapshot).catch(() => undefined);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [
    enabled,
    tabs,
    sessions,
    activeTabId,
    projectCwd,
    projectReturnRef,
    projectTerminals,
    lastDockSide,
    keepWorkspaceTab,
    worktree,
    navigationRevision,
  ]);
}

export type CloseWorkspaceTabContext = {
  tabsRef: RefObject<WorkspaceTab[]>;
  sessionsRef: RefObject<Session[]>;
  tabCloseScope: "project";
  tabWorktreeOf: (tab: WorkspaceTab) => string | null;
  dirtyFilesRef: RefObject<Set<string>>;
  persistSession: (session: Session | undefined) => void;
  setDirtyFiles: Dispatch<SetStateAction<Set<string>>>;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
  activeTabIdRef: RefObject<string>;
  activateTab: (
    id: string,
    paneId?: string,
    reason?: "session" | "workspace",
  ) => void;
  refreshHistory: (cwd: string) => Promise<void>;
  sidebarCwd: string;
};

/** Closes a workspace tab once its unsaved files and running terminals are confirmed. */
export function closeWorkspaceTab(
  ctx: CloseWorkspaceTabContext,
  id: string,
  opts?: { confirmedTerminalIds?: string[] },
) {
  const {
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
  } = ctx;
  const current = tabsRef.current;
  const index = current.findIndex((t) => t.id === id);
  if (index < 0) return;
  const closePlan = planWorkspaceTabClose({
    tabs: current,
    sessions: sessionsRef.current,
    closingTabId: id,
    scope: tabCloseScope,
    worktreeOf: tabWorktreeOf,
  });
  if (closePlan.action === "keep") return;
  const closing = current[index];
  const closingFiles = [
    ...closing.editorPanes.flatMap((pane) => pane.files),
    ...(closing.terminalPanes ?? []).flatMap((pane) => pane.files),
  ];
  const unsaved = closingFiles.filter(
    (file) => isFilesystemTab(file) && dirtyFilesRef.current.has(file.id),
  );
  const confirmed = new Set(opts?.confirmedTerminalIds ?? []);
  const terminals = closingFiles.filter(
    (file) => file.terminal && !confirmed.has(file.id),
  );

  const finishClose = () => {
    const nextActiveTabId = closePlan.nextActiveTabId;
    const next = current.filter((t) => t.id !== id);
    const gone = new Set(
      leafIds(closing.layout).filter((paneId) =>
        sessionsRef.current.some((session) => session.id === paneId),
      ),
    );
    for (const sessionId of gone) {
      persistSession(sessionsRef.current.find((s) => s.id === sessionId));
      rememberRemoteSession(sessionId);
      rememberRemotePendingWorktree(sessionId);
    }
    setDirtyFiles((prev) => {
      const updated = new Set(prev);
      for (const file of closingFiles) updated.delete(file.id);
      return updated;
    });
    setTabs(next);
    if (id === activeTabIdRef.current && nextActiveTabId) {
      activateTab(nextActiveTabId);
    }
    void refreshHistory(sidebarCwd);
  };

  void (async () => {
    if (unsaved.length > 0) {
      const ok = await confirmDiscardUnsaved(
        "Close this tab with unsaved files?",
      );
      if (!ok) return;
    }
    if (terminals.length > 0) {
      const ok = await confirmCloseTerminals(terminals);
      if (!ok) return;
    }
    finishClose();
  })();
}

export type CloseWorkspaceTabsContext = {
  tabsRef: RefObject<WorkspaceTab[]>;
  dirtyFilesRef: RefObject<Set<string>>;
  sessionsRef: RefObject<Session[]>;
  persistSession: (session: Session | undefined) => void;
  setDirtyFiles: Dispatch<SetStateAction<Set<string>>>;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
  activeTabIdRef: RefObject<string>;
  activateTab: (
    id: string,
    paneId?: string,
    reason?: "session" | "workspace",
  ) => void;
  refreshHistory: (cwd: string) => Promise<void>;
  sidebarCwd: string;
};

/** Closes several tabs at once; the fallback tab takes over if the active one closes. */
export function closeWorkspaceTabs(
  ctx: CloseWorkspaceTabsContext,
  ids: string[],
  fallbackId: string,
  opts?: { confirmed?: boolean },
) {
  const {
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
  } = ctx;
  const current = tabsRef.current;
  const closingIds = new Set(ids);
  const closing = current.filter((tab) => closingIds.has(tab.id));
  const fallback = current.find(
    (tab) => tab.id === fallbackId && !closingIds.has(tab.id),
  );
  if (!fallback || closing.length === 0) return;

  const closingFiles = closing.flatMap((tab) => [
    ...tab.editorPanes.flatMap((pane) => pane.files),
    ...(tab.terminalPanes ?? []).flatMap((pane) => pane.files),
  ]);
  const unsaved = closingFiles.filter(
    (file) => isFilesystemTab(file) && dirtyFilesRef.current.has(file.id),
  );
  const terminals = closingFiles.filter((file) => file.terminal);

  const finishClose = () => {
    const sessionIds = new Set(
      closing.flatMap((tab) =>
        leafIds(tab.layout).filter((paneId) =>
          sessionsRef.current.some((session) => session.id === paneId),
        ),
      ),
    );
    for (const sessionId of sessionIds) {
      persistSession(
        sessionsRef.current.find((session) => session.id === sessionId),
      );
      rememberRemoteSession(sessionId);
      rememberRemotePendingWorktree(sessionId);
    }
    setDirtyFiles((prev) => {
      const next = new Set(prev);
      for (const file of closingFiles) next.delete(file.id);
      return next;
    });
    setTabs((prev) => prev.filter((tab) => !closingIds.has(tab.id)));
    if (closingIds.has(activeTabIdRef.current)) activateTab(fallback.id);
    void refreshHistory(sidebarCwd);
  };

  // The caller already confirmed unsaved files and terminals.
  if (opts?.confirmed) {
    finishClose();
    return;
  }

  void (async () => {
    if (unsaved.length > 0) {
      const ok = await confirmDiscardUnsaved(
        "Close these tabs with unsaved files?",
      );
      if (!ok) return;
    }
    if (terminals.length > 0) {
      const ok = await confirmCloseTerminals(terminals);
      if (!ok) return;
    }
    finishClose();
  })();
}

export type ClearTabSessionContext = {
  tabs: WorkspaceTab[];
  sessionsRef: RefObject<Session[]>;
  dirtyFilesRef: RefObject<Set<string>>;
  persistSession: (session: Session | undefined) => void;
  tabWorkspace: (tab: WorkspaceTab, list: readonly Session[]) => string | null;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  setDirtyFiles: Dispatch<SetStateAction<Set<string>>>;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
  refreshHistory: (cwd: string) => Promise<void>;
  sidebarCwd: string;
};

/** Replaces a tab's chat with a blank one, keeping the tab open. */
export function clearTabSession(ctx: ClearTabSessionContext, id: string) {
  const {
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
  } = ctx;
  const tab = tabs.find((entry) => entry.id === id);
  if (!tab || isBlankWorkspaceTab(tab, sessionsRef.current)) return;

  const closingFiles = [
    ...tab.editorPanes.flatMap((pane) => pane.files),
    ...(tab.terminalPanes ?? []).flatMap((pane) => pane.files),
  ];
  const unsaved = closingFiles.filter(
    (file) => isFilesystemTab(file) && dirtyFilesRef.current.has(file.id),
  );

  const oldSessionId = leafIds(tab.layout).find((paneId) =>
    sessionsRef.current.some((session) => session.id === paneId),
  );
  const oldSession = sessionsRef.current.find(
    (session) => session.id === oldSessionId,
  );
  if (!oldSession) return;

  const finishClear = () => {
    persistSession(oldSession);
    for (const shellId of leafIds(tab.layout)) {
      rememberRemoteSession(shellId);
      rememberRemotePendingWorktree(shellId);
    }

    // The blank replacement stays in the tab's worktree, so clearing the
    // last tab there does not switch the workspace back to the project.
    const workspace = tabWorkspace(tab, sessionsRef.current);
    const focus = worktreeFocus(oldSession.cwd);
    const session = {
      ...newSession(
        oldSession.harness,
        oldSession.cwd,
        oldSession.model,
        oldSession.runtimeMode,
        oldSession.modelSettings,
      ),
      ...(workspace && !sameProjectPath(workspace, oldSession.cwd)
        ? {
            worktreeCwd: workspace,
            branch:
              (focus && sameProjectPath(focus.path, workspace)
                ? focus.branch
                : undefined) ??
              (oldSession.worktreeCwd &&
              sameProjectPath(oldSession.worktreeCwd, workspace)
                ? oldSession.branch
                : undefined) ??
              undefined,
          }
        : {}),
    };

    setSessions((prev) => [...prev, session]);
    setDirtyFiles((prev) => {
      const updated = new Set(prev);
      for (const file of closingFiles) updated.delete(file.id);
      return updated;
    });
    setTabs((prev) =>
      prev.map((entry) =>
        entry.id === id
          ? {
              ...entry,
              layout: leaf(session.id),
              focusedId: session.id,
              editorPanes: [],
              terminalPanes: [],
              diffOpen: false,
              diffFocused: false,
            }
          : entry,
      ),
    );
    setComposerFocused(true);
    void refreshHistory(sidebarCwd);
  };

  if (unsaved.length === 0) {
    finishClear();
    return;
  }
  void confirmDiscardUnsaved(
    "Close this conversation with unsaved files?",
  ).then((ok) => ok && finishClear());
}

export type CloseAllWorkspaceTabsContext = {
  closeIrgatView: () => void;
  tabsRef: RefObject<WorkspaceTab[]>;
  activeTabIdRef: RefObject<string>;
  sessionsRef: RefObject<Session[]>;
  tabCloseScope: "project";
  tabWorktreeOf: (tab: WorkspaceTab) => string | null;
  onCloseTab: (id: string, opts?: { confirmedTerminalIds?: string[] }) => void;
  dirtyFilesRef: RefObject<Set<string>>;
  projectCwd: string;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
  setDirtyFiles: Dispatch<SetStateAction<Set<string>>>;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
  onCloseTabs: (
    ids: string[],
    fallbackId: string,
    opts?: { confirmed?: boolean },
  ) => void;
  onClearTabSession: (id: string) => void;
};

/** Closes the active tab's open files first; with none open, every workspace tab. */
export function closeAllWorkspaceTabs(ctx: CloseAllWorkspaceTabsContext) {
  const {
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
  } = ctx;
  closeIrgatView();
  const tab = tabsRef.current.find(
    (entry) => entry.id === activeTabIdRef.current,
  );
  if (!tab) return;

  const seedSession = (cwd: string) => {
    const seed = sessionsRef.current[0];
    return newSession(
      seed?.harness ?? "claude",
      cwd,
      seed?.model,
      seed?.runtimeMode,
      seed?.modelSettings,
    );
  };

  // Stage one: files open in the active tab's editor panes close first.
  // Only when none are open does the command close every workspace tab.
  const editorFiles = tab.editorPanes.flatMap((pane) => pane.files);
  if (editorFiles.length > 0) {
    const remaining = closeSurfacePanes(tab, "editor");
    if (!remaining) {
      const closePlan = planWorkspaceTabClose({
        tabs: tabsRef.current,
        sessions: sessionsRef.current,
        closingTabId: tab.id,
        scope: tabCloseScope,
        worktreeOf: tabWorktreeOf,
      });
      if (closePlan.action === "close") {
        onCloseTab(tab.id);
        return;
      }
    }
    const unsaved = editorFiles.filter(
      (file) => isFilesystemTab(file) && dirtyFilesRef.current.has(file.id),
    );

    const finishClose = () => {
      let nextTab: WorkspaceTab;
      let focusesSession: boolean;
      if (remaining) {
        nextTab = remaining;
        focusesSession = sessionsRef.current.some(
          (session) => session.id === remaining.focusedId,
        );
      } else {
        // The tab held only editor panes and must stay: seed a session.
        const session = seedSession(editorFiles[0].cwd || projectCwd);
        setSessions((prev) => [...prev, session]);
        nextTab = resetTabToSession(tab, session.id);
        focusesSession = true;
      }
      setTabs((prev) =>
        prev.map((entry) => (entry.id === tab.id ? nextTab : entry)),
      );
      setDirtyFiles((prev) => {
        const updated = new Set(prev);
        for (const file of editorFiles) updated.delete(file.id);
        return updated;
      });
      setComposerFocused(focusesSession);
    };

    void (async () => {
      if (unsaved.length > 0) {
        const ok = await confirmDiscardUnsaved(
          "Close all open files with unsaved changes?",
        );
        if (!ok) return;
      }
      finishClose();
    })();
    return;
  }

  // Stage two: the workspace always keeps one tab, so close every other
  // tab and reset the active one to a blank session. Every confirmation
  // runs before any tab changes, so a cancelled prompt leaves all tabs.
  const otherIds = tabsRef.current
    .filter((entry) => entry.id !== tab.id)
    .map((entry) => entry.id);
  const terminalFiles = (tab.terminalPanes ?? []).flatMap((pane) => pane.files);
  const closingFiles = [
    ...tabsRef.current
      .filter((entry) => otherIds.includes(entry.id))
      .flatMap((entry) => [
        ...entry.editorPanes.flatMap((pane) => pane.files),
        ...(entry.terminalPanes ?? []).flatMap((pane) => pane.files),
      ]),
    ...terminalFiles,
  ];
  const unsaved = closingFiles.filter(
    (file) => isFilesystemTab(file) && dirtyFilesRef.current.has(file.id),
  );
  const terminals = closingFiles.filter((file) => file.terminal);

  void (async () => {
    if (unsaved.length > 0) {
      const ok = await confirmDiscardUnsaved(
        "Close all tabs with unsaved files?",
      );
      if (!ok) return;
    }
    if (terminals.length > 0) {
      const ok = await confirmCloseTerminals(terminals);
      if (!ok) return;
    }
    if (otherIds.length > 0) {
      onCloseTabs(otherIds, tab.id, { confirmed: true });
    }
    const hasSession = leafIds(tab.layout).some((paneId) =>
      sessionsRef.current.some((session) => session.id === paneId),
    );
    if (hasSession) {
      // No editor files remain, so this commits without a prompt.
      onClearTabSession(tab.id);
      return;
    }
    // The tab held no session: seed one so the workspace stays usable.
    const session = seedSession(terminalFiles[0]?.cwd || projectCwd);
    setSessions((prev) => [...prev, session]);
    setTabs((prev) =>
      prev.map((entry) =>
        entry.id === tab.id ? resetTabToSession(entry, session.id) : entry,
      ),
    );
    setComposerFocused(true);
  })();
}

export type CloseWorkspacePaneContext = {
  irgatViewIdRef: RefObject<string | null>;
  closeIrgatView: () => void;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
  activeTab: WorkspaceTab;
  onCloseFile: (paneId: string, fileId: string) => void;
  sessionsRef: RefObject<Session[]>;
  tabsRef: RefObject<WorkspaceTab[]>;
  tabCloseScope: "project";
  tabWorktreeOf: (tab: WorkspaceTab) => string | null;
  onClearTabSession: (id: string) => void;
  onCloseTab: (id: string, opts?: { confirmedTerminalIds?: string[] }) => void;
  persistSession: (session: Session | undefined) => void;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
  refreshHistory: (cwd: string) => Promise<void>;
  sidebarCwd: string;
};

/** Closes a session pane of the active tab, or the tab itself when it is the last one. */
export function closeWorkspacePane(
  ctx: CloseWorkspacePaneContext,
  sessionId?: string,
) {
  const {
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
  } = ctx;
  if (irgatViewIdRef.current) {
    closeIrgatView();
    setComposerFocused(true);
    return;
  }
  // The project terminal is shared by every workspace tab in the project,
  // so pane and title-bar close buttons stay scoped to workspace tabs and
  // panes. ⌘W / Ctrl+W goes through onCloseFocused to reach the dock.
  if (!activeTab) return;
  const focusedSurface = findSurfacePane(activeTab, activeTab.focusedId);
  if (sessionId === undefined && focusedSurface) {
    onCloseFile(focusedSurface.pane.id, focusedSurface.pane.activeFileId);
    return;
  }
  const closingId = sessionId ?? activeTab.focusedId;
  const ids = leafIds(activeTab.layout);
  const sessionIds = ids.filter((paneId) =>
    sessionsRef.current.some((session) => session.id === paneId),
  );
  if (!sessionIds.includes(closingId)) return;
  const nextTab = closeLeaf(activeTab, closingId);
  if (!nextTab) {
    const closePlan = planWorkspaceTabClose({
      tabs: tabsRef.current,
      sessions: sessionsRef.current,
      closingTabId: activeTab.id,
      scope: tabCloseScope,
      worktreeOf: tabWorktreeOf,
    });
    if (closePlan.action === "keep") onClearTabSession(activeTab.id);
    else onCloseTab(activeTab.id);
    return;
  }
  persistSession(sessionsRef.current.find((s) => s.id === closingId));
  setTabs((prev) =>
    prev.map((t) =>
      t.id === activeTab.id
        ? { ...t, layout: nextTab.layout, focusedId: nextTab.focusedId }
        : t,
    ),
  );
  if (closingId === activeTab.focusedId) {
    setComposerFocused(
      nextTab &&
        sessionsRef.current.some((session) => session.id === nextTab.focusedId),
    );
  }
  void refreshHistory(sidebarCwd);
}

export type PlaceSessionOnPaneContext = {
  tabsRef: RefObject<WorkspaceTab[]>;
  ensureOpenSession: (sessionId: string) => Promise<Session | null>;
  sessionsRef: RefObject<Session[]>;
  persistence: RefObject<SessionPersistence>;
  tabCloseScope: "project";
  projectCwdRef: RefObject<string>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
  setActiveTabId: (id: string) => void;
  setProjectTerminalFocused: Dispatch<SetStateAction<boolean>>;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
};

/** Drops a session on an edge of a pane: it splits beside it, or takes a blank one's place. */
export async function placeSessionOnPane(
  ctx: PlaceSessionOnPaneContext,
  sessionId: string,
  targetId: string,
  edge: PaneEdge,
) {
  const {
    tabsRef,
    ensureOpenSession,
    sessionsRef,
    persistence,
    tabCloseScope,
    projectCwdRef,
    setSessions,
    setTabs,
    setActiveTabId,
    setProjectTerminalFocused,
    setComposerFocused,
  } = ctx;
  if (sessionId === targetId) return;
  const targetTab = tabsRef.current.find((tab) =>
    leafIds(tab.layout).includes(targetId),
  );
  if (!targetTab) return;

  const alreadyHere = leafIds(targetTab.layout).includes(sessionId);
  if (!alreadyHere) {
    const session = await ensureOpenSession(sessionId);
    if (!session) return;
  }

  const tab = tabsRef.current.find((entry) => entry.id === targetTab.id);
  if (!tab || !leafIds(tab.layout).includes(targetId)) return;

  const replaceTarget =
    !leafIds(tab.layout).includes(sessionId) &&
    isBlankSession(sessionsRef.current.find((entry) => entry.id === targetId));

  if (replaceTarget) {
    persistence.current.lastPersisted.delete(targetId);
    const blank = sessionsRef.current.find((entry) => entry.id === targetId);
    if (blank) void forgetHarnessSession(blank.harness, targetId);
  }

  const result = applyPlaceSessionOnPane({
    tabs: tabsRef.current,
    sessions: sessionsRef.current,
    sessionId,
    targetId,
    edge,
    replaceTarget,
    scope: tabCloseScope,
    createReplacement: (seed) =>
      newDefaultSession(seed?.cwd ?? projectCwdRef.current, seed?.runtimeMode),
  });
  if (!result) return;

  sessionsRef.current = result.sessions;
  tabsRef.current = result.tabs;
  setSessions(result.sessions);
  setTabs(result.tabs);
  setActiveTabId(result.activeTabId);
  setProjectTerminalFocused(false);
  setComposerFocused(true);
}

export type CloseWorkspaceFileContext = {
  tabsRef: RefObject<WorkspaceTab[]>;
  dirtyFilesRef: RefObject<Set<string>>;
  setDirtyFiles: Dispatch<SetStateAction<Set<string>>>;
  sessionsRef: RefObject<Session[]>;
  tabCloseScope: "project";
  tabWorktreeOf: (tab: WorkspaceTab) => string | null;
  onCloseTab: (id: string, opts?: { confirmedTerminalIds?: string[] }) => void;
  projectCwd: string;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
  activeTabId: string;
};

export function closeWorkspaceFile(
  ctx: CloseWorkspaceFileContext,
  paneId: string,
  fileId: string,
) {
  const {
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
  } = ctx;
  const tab = tabsRef.current.find((entry) => findSurfacePane(entry, paneId));
  if (!tab) return;
  const found = findSurfacePane(tab, paneId);
  if (!found) return;
  const { kind, pane } = found;
  const index = pane.files.findIndex((file) => file.id === fileId);
  if (index < 0) return;
  const file = pane.files[index];
  const needsUnsavedConfirm =
    isFilesystemTab(file) && dirtyFilesRef.current.has(fileId);

  const finishClose = () => {
    const files = pane.files.filter((entry) => entry.id !== fileId);
    let nextFocus = tab.focusedId;
    let nextLayout = tab.layout;
    let nextPanes = surfacePanes(tab, kind);
    if (files.length > 0) {
      nextFocus = paneId;
      const activeFileId =
        pane.activeFileId === fileId
          ? files[Math.min(index, files.length - 1)].id
          : pane.activeFileId;
      nextPanes = nextPanes.map((entry) =>
        entry.id === paneId ? { ...entry, files, activeFileId } : entry,
      );
    } else {
      const sibling = siblingLeafId(tab.layout, paneId);
      const withoutPane = removePane(tab.layout, paneId);
      if (!withoutPane) {
        setDirtyFiles((prev) => {
          const next = new Set(prev);
          next.delete(fileId);
          return next;
        });
        const closePlan = planWorkspaceTabClose({
          tabs: tabsRef.current,
          sessions: sessionsRef.current,
          closingTabId: tab.id,
          scope: tabCloseScope,
          worktreeOf: tabWorktreeOf,
        });
        if (closePlan.action === "close") {
          onCloseTab(
            tab.id,
            file.terminal ? { confirmedTerminalIds: [fileId] } : undefined,
          );
          return;
        }
        const seed = sessionsRef.current[0];
        const session = newSession(
          seed?.harness ?? "claude",
          file.cwd || projectCwd,
          seed?.model,
          seed?.runtimeMode,
          seed?.modelSettings,
        );
        setSessions((prev) => [...prev, session]);
        setTabs((prev) =>
          prev.map((entry) =>
            entry.id === tab.id
              ? {
                  ...entry,
                  layout: leaf(session.id),
                  focusedId: session.id,
                  editorPanes: [],
                  terminalPanes: [],
                  diffOpen: false,
                  diffFocused: false,
                }
              : entry,
          ),
        );
        setComposerFocused(true);
        return;
      }
      nextLayout = withoutPane;
      nextFocus =
        tab.focusedId === paneId
          ? (sibling ?? firstLeafId(withoutPane))
          : tab.focusedId;
      nextPanes = nextPanes.filter((entry) => entry.id !== paneId);
    }

    setTabs((prev) =>
      prev.map((entry) =>
        entry.id === tab.id
          ? withSurfacePanes(
              {
                ...entry,
                layout: nextLayout,
                focusedId: nextFocus,
              },
              kind,
              nextPanes,
            )
          : entry,
      ),
    );
    setDirtyFiles((prev) => {
      const next = new Set(prev);
      next.delete(fileId);
      return next;
    });
    if (tab.id === activeTabId && files.length === 0) {
      setComposerFocused(
        sessionsRef.current.some((session) => session.id === nextFocus),
      );
    }
  };

  void (async () => {
    if (needsUnsavedConfirm) {
      const ok = await confirmDiscardUnsaved(
        `Close ${basename(file.path)} without saving?`,
      );
      if (!ok) return;
    }
    if (file.terminal) {
      const ok = await confirmCloseTerminal(file);
      if (!ok) return;
    }
    finishClose();
  })();
}

export type CloseOtherWorkspaceFilesContext = {
  tabsRef: RefObject<WorkspaceTab[]>;
  dirtyFilesRef: RefObject<Set<string>>;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
  setDirtyFiles: Dispatch<SetStateAction<Set<string>>>;
};

export function closeOtherWorkspaceFiles(
  ctx: CloseOtherWorkspaceFilesContext,
  paneId: string,
  fileId: string,
) {
  const { tabsRef, dirtyFilesRef, setTabs, setDirtyFiles } = ctx;
  const tab = tabsRef.current.find((entry) => findSurfacePane(entry, paneId));
  if (!tab) return;
  const found = findSurfacePane(tab, paneId);
  if (!found?.pane.files.some((file) => file.id === fileId)) return;
  const closingFiles = found.pane.files.filter((file) => file.id !== fileId);
  if (closingFiles.length === 0) return;
  const closingIds = new Set(closingFiles.map((file) => file.id));
  const unsaved = closingFiles.filter(
    (file) => isFilesystemTab(file) && dirtyFilesRef.current.has(file.id),
  );
  const terminals = closingFiles.filter((file) => file.terminal);

  const finishClose = () => {
    setTabs((prev) =>
      prev.map((entry) => {
        if (entry.id !== tab.id) return entry;
        const current = findSurfacePane(entry, paneId);
        if (!current?.pane.files.some((file) => file.id === fileId)) {
          return entry;
        }
        return withSurfacePanes(
          { ...entry, focusedId: paneId },
          current.kind,
          surfacePanes(entry, current.kind).map((pane) =>
            pane.id === paneId
              ? {
                  ...pane,
                  files: pane.files.filter((file) => !closingIds.has(file.id)),
                  activeFileId: fileId,
                }
              : pane,
          ),
        );
      }),
    );
    setDirtyFiles((prev) => {
      const next = new Set(prev);
      for (const id of closingIds) next.delete(id);
      return next;
    });
  };

  void (async () => {
    if (unsaved.length > 0) {
      const ok = await confirmDiscardUnsaved(
        "Close other tabs with unsaved files?",
      );
      if (!ok) return;
    }
    if (terminals.length > 0) {
      const ok = await confirmCloseTerminals(terminals);
      if (!ok) return;
    }
    finishClose();
  })();
}

export type RemoveProjectContext = {
  projectCwdRef: RefObject<string>;
  setSidebarTabSelection: Dispatch<
    SetStateAction<{ project: string; tab: SidebarTabId }>
  >;
  setRecents: Dispatch<SetStateAction<RecentProject[]>>;
  tabsRef: RefObject<WorkspaceTab[]>;
  sessionsRef: RefObject<Session[]>;
  loadedSessionCache: RefObject<Map<string, Session>>;
  sessionLoads: RefObject<Map<string, Promise<Session | null>>>;
  invalidateLoadedSession: (sessionId: string) => void;
  persistence: RefObject<SessionPersistence>;
  turnGen: RefObject<Map<string, number>>;
  persistSession: (session: Session | undefined) => void;
  activeTabIdRef: RefObject<string>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
  activeTabId: string;
  setActiveTabId: (id: string) => void;
  setDirtyFiles: Dispatch<SetStateAction<Set<string>>>;
  setProjectTerminals: Dispatch<SetStateAction<ProjectTerminal[]>>;
  onSelectProject: (path: string) => void;
  setProjectCwd: Dispatch<SetStateAction<string>>;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
};

export function removeProject(
  ctx: RemoveProjectContext,
  path: string,
  options: { purgeData: boolean },
) {
  const {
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
  } = ctx;
  const normalized = normalizeProjectPath(path);
  const wasCurrent = sameProjectPath(projectCwdRef.current, normalized);
  const remaining = options.purgeData
    ? forgetProject(normalized)
    : archiveProject(normalized);
  if (options.purgeData) {
    forgetProjectLocation(normalized);
    setSidebarTabSelection((current) =>
      sameProjectPath(current.project, normalized)
        ? { project: "~", tab: loadProjectSidebarTab("~") }
        : current,
    );
  }
  setRecents(remaining);

  const tabs = tabsRef.current;
  const sessions = sessionsRef.current;
  const projectTabs = filterTabsForProject(tabs, sessions, normalized);
  const projectTabIds = new Set(projectTabs.map((tab) => tab.id));
  const projectSessions = sessions.filter((session) =>
    sameProjectPath(session.cwd, normalized),
  );
  const projectSessionIds = new Set(
    projectSessions.map((session) => session.id),
  );

  if (options.purgeData) {
    const cachedOrLoading = new Set([
      ...loadedSessionCache.current.keys(),
      ...sessionLoads.current.keys(),
    ]);
    for (const sessionId of cachedOrLoading) {
      invalidateLoadedSession(sessionId);
    }
    for (const session of projectSessions) {
      persistence.current.pending.delete(session.id);
      if (session.busy) {
        turnGen.current.set(
          session.id,
          (turnGen.current.get(session.id) ?? 0) + 1,
        );
        for (const id of sessionChildHarnesses(session)) {
          void cancelHarnessTurn(id, session.id);
        }
      }
      for (const id of sessionChildHarnesses(session)) {
        void forgetHarnessSession(id, session.id);
      }
      persistence.current.lastPersisted.delete(session.id);
    }
    void removeProjectData(normalized);
  } else {
    for (const session of projectSessions) {
      if (session.busy) continue;
      if (shouldPersistSession(session)) {
        rememberLoadedSession(loadedSessionCache.current, session);
      }
      persistSession(session);
      persistence.current.pending.delete(session.id);
      for (const id of sessionChildHarnesses(session)) {
        void forgetHarnessSession(id, session.id);
      }
    }
  }

  let nextTabs = tabs.filter((tab) => !projectTabIds.has(tab.id));
  let nextSessions = sessions.filter((session) => {
    if (!projectSessionIds.has(session.id)) return true;
    return !options.purgeData && session.busy;
  });
  let nextActiveTabId = activeTabIdRef.current;

  if (nextTabs.length === 0) {
    const fallback = nextSessions[0];
    const session = newDefaultSession("~", fallback?.runtimeMode);
    const tab = newTab(session.id);
    nextSessions = [...nextSessions, session];
    nextTabs = [tab];
    nextActiveTabId = tab.id;
  } else if (projectTabIds.has(nextActiveTabId)) {
    nextActiveTabId = nextTabs[0]?.id ?? nextActiveTabId;
  }

  sessionsRef.current = nextSessions;
  tabsRef.current = nextTabs;
  activeTabIdRef.current = nextActiveTabId;
  setSessions(nextSessions);
  setTabs(nextTabs);
  if (nextActiveTabId !== activeTabId) {
    setActiveTabId(nextActiveTabId);
  }
  setDirtyFiles((prev) => {
    const updated = new Set(prev);
    for (const tab of projectTabs) {
      for (const file of [
        ...tab.editorPanes.flatMap((pane) => pane.files),
        ...(tab.terminalPanes ?? []).flatMap((pane) => pane.files),
      ]) {
        updated.delete(file.id);
      }
    }
    return updated;
  });
  setProjectTerminals((prev) =>
    prev.filter((dock) => !sameProjectPath(dock.projectPath, normalized)),
  );

  if (wasCurrent) {
    const next = remaining.find((item) => looksLikeProject(item.path));
    if (next) {
      onSelectProject(next.path);
      setProjectCwd(next.path);
    } else {
      setProjectCwd("~");
      setComposerFocused(true);
    }
  }
}

export type ChangeSessionWorktreeContext = {
  sessionsRef: RefObject<Session[]>;
  removingSessionIds: RefObject<Set<string>>;
  switchingWorktrees: RefObject<Map<string, string>>;
  removingWorktreePaths: RefObject<Set<string>>;
  persistence: RefObject<SessionPersistence>;
  workspacePins: RefObject<Map<string, string>>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  appendTab: (tab: WorkspaceTab, cwd?: string) => void;
  setActiveTabId: (id: string) => void;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
  invalidateLoadedSession: (sessionId: string) => void;
  refreshHistory: (cwd: string) => Promise<void>;
};

export async function changeSessionWorktree(
  ctx: ChangeSessionWorktreeContext,
  sessionId: string,
  tree: Worktree,
  fromComposer = false,
  isCurrent: () => boolean = () => true,
) {
  const {
    sessionsRef,
    removingSessionIds,
    switchingWorktrees,
    removingWorktreePaths,
    persistence,
    workspacePins,
    setSessions,
    appendTab,
    setActiveTabId,
    setComposerFocused,
    invalidateLoadedSession,
    refreshHistory,
  } = ctx;
  if (!isCurrent()) return;
  const current = sessionsRef.current.find((s) => s.id === sessionId);
  if (
    !current ||
    current.busy ||
    removingSessionIds.current.has(sessionId) ||
    switchingWorktrees.current.has(sessionId)
  ) {
    throw new Error(
      "Wait for this session to finish before changing working copies.",
    );
  }
  if (
    !current.worktreeRemoved &&
    pathKey(sessionWorkCwd(current)) === pathKey(tree.path)
  )
    return;
  if (
    [...removingWorktreePaths.current].some((path) =>
      isEqualOrInside(tree.path, path),
    )
  ) {
    throw new Error(
      "This worktree is being deleted. Select another working copy.",
    );
  }
  if (!current.worktreeRemoved && current.queuedMessages?.length) {
    throw new Error("Clear queued messages before changing working copies.");
  }
  const run = orchestrator.forSession(sessionId);
  if (run && ["active", "paused"].includes(run.status)) {
    throw new Error(
      "Stop this orchestration run before changing working copies.",
    );
  }
  switchingWorktrees.current.set(sessionId, tree.path);
  persistence.current.pending.delete(sessionId);
  try {
    const listed = await listWorktrees(current.cwd);
    if (!isCurrent()) return;
    const target = listed.worktrees.find(
      (entry) => pathKey(entry.path) === pathKey(tree.path) && !entry.missing,
    );
    if (!target) {
      throw new Error(
        "This worktree is no longer available. Refresh the picker.",
      );
    }
    const source = sessionsRef.current.find((s) => s.id === sessionId);
    if (
      !source ||
      source.busy ||
      source.cwd !== current.cwd ||
      sessionWorkCwd(source) !== sessionWorkCwd(current)
    ) {
      throw new Error(
        "The session changed. Try selecting the working copy again.",
      );
    }
    const selected = sessionInWorktree(source, target);
    if (selected.id !== sessionId) {
      // Leave the original conversation, checkpoints, and live provider
      // context attached to the files they describe.
      const tab = newTab(selected.id);
      if (fromComposer)
        workspacePins.current.set(selected.id, currentWorkspace(source.cwd));
      sessionsRef.current = [...sessionsRef.current, selected];
      setSessions(sessionsRef.current);
      appendTab(tab, selected.cwd);
      setActiveTabId(tab.id);
      setComposerFocused(true);
      return;
    }
    await flushSessionCheckpoint(sessionId);
    if (!isCurrent()) return;
    for (const harness of sessionChildHarnesses(source)) {
      await forgetHarnessSession(harness, sessionId);
      if (!isCurrent()) return;
    }
    const latest = sessionsRef.current.find((s) => s.id === sessionId);
    if (
      !latest ||
      (!latest.worktreeRemoved && !isBlankSession(latest)) ||
      latest.cwd !== current.cwd ||
      sessionWorkCwd(latest) !== sessionWorkCwd(current)
    ) {
      throw new Error(
        "The session changed. Try selecting the working copy again.",
      );
    }
    const next = sessionInWorktree(latest, target);
    if (fromComposer)
      workspacePins.current.set(sessionId, currentWorkspace(latest.cwd));
    else workspacePins.current.delete(sessionId);
    if (latest.worktreeRemoved)
      await keepSessionChanges(sessionId, target.path);
    persistence.current.pending.delete(sessionId);
    if (shouldPersistSession(next)) await upsertSession(next);
    if (!isCurrent()) return;
    invalidateLoadedSession(sessionId);
    sessionsRef.current = sessionsRef.current.map((s) =>
      s.id === sessionId ? next : s,
    );
    setSessions(sessionsRef.current);
    notifyGitChanged();
    notifyReviewChanged(sessionId);
    void refreshHistory(next.cwd);
  } finally {
    switchingWorktrees.current.delete(sessionId);
  }
}

export type ChangeSessionCwdContext = {
  sessionsRef: RefObject<Session[]>;
  setProjectCwd: Dispatch<SetStateAction<string>>;
  setRecents: Dispatch<SetStateAction<RecentProject[]>>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  appendTab: (tab: WorkspaceTab, cwd?: string) => void;
  setActiveTabId: (id: string) => void;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
  projectOfTab: (id: string) => string | undefined;
};

export function changeSessionCwd(
  ctx: ChangeSessionCwdContext,
  sessionId: string,
  cwd: string,
) {
  const {
    sessionsRef,
    setProjectCwd,
    setRecents,
    setSessions,
    appendTab,
    setActiveTabId,
    setComposerFocused,
    setTabs,
    projectOfTab,
  } = ctx;
  const normalized = normalizeProjectPath(cwd);
  const current = sessionsRef.current.find((s) => s.id === sessionId);
  const previous = current?.cwd;
  // Threads stay bound to their project. Switching from the composer opens a
  // new tab instead of retargeting the conversation.
  if (
    current &&
    previous &&
    looksLikeProject(previous) &&
    !sameProjectPath(previous, normalized) &&
    !isBlankSession(current)
  ) {
    setProjectCwd(normalized);
    setRecents(rememberProject(normalized));
    const session = newSession(
      current.harness,
      normalized,
      current.model,
      current.runtimeMode,
      current.modelSettings,
    );
    const tab = newTab(session.id);
    setSessions((prev) => [...prev, session]);
    appendTab(tab, normalized);
    setActiveTabId(tab.id);
    setComposerFocused(true);
    return;
  }
  if (previous && !sameProjectPath(previous, normalized)) {
    // Clear bindings left by older versions before reusing a local shell.
    if (remoteSessionFor(sessionId)) rememberRemoteSession(sessionId);
    if (remotePendingWorktree(sessionId))
      rememberRemotePendingWorktree(sessionId);
  }
  if (previous && !sameProjectPath(previous, normalized) && previous !== "~") {
    void keepSessionChanges(sessionId, previous).catch(() => undefined);
  }
  setProjectCwd(normalized);
  setRecents(rememberProject(normalized));
  setSessions((prev) =>
    prev.map((s) => {
      if (s.id !== sessionId) return s;
      // A blank session moving into a project adopts its provider defaults;
      // a conversation keeps its own provider.
      const base = isBlankSession(s)
        ? retargetSessionToProject(s, normalized)
        : s;
      return {
        ...base,
        cwd: normalized,
        branch: undefined,
        worktreeCwd: undefined,
        worktreeRemoved: undefined,
        workspaceMode: undefined,
        worktreeBase: undefined,
      };
    }),
  );
  // The session's project just moved in place; a group only holds tabs that
  // share one project, so drop this tab out if it no longer matches.
  setTabs((prev) => {
    const tab = prev.find((t) => leafIds(t.layout).includes(sessionId));
    // The tab's visible project follows its focused pane; a background
    // pane changing project doesn't change what the group check should see.
    if (!tab?.groupId || tab.focusedId !== sessionId) return prev;
    const newProject = projectName(normalized);
    const othersProject = tabGroupProject(
      prev.filter((t) => t.id !== tab.id),
      tab.groupId,
      projectOfTab,
    );
    if (othersProject && newProject && othersProject !== newProject) {
      return removeTabFromGroup(prev, tab.id);
    }
    return prev;
  });
  notifyReviewChanged(sessionId);
}

export type OpenProjectsInWorkspaceContext = {
  readProjectReturnMemory: () => ProjectReturnMemory;
  tabsRef: RefObject<WorkspaceTab[]>;
  sessionsRef: RefObject<Session[]>;
  activeTabIdRef: RefObject<string>;
  setSearchViewOpen: Dispatch<SetStateAction<boolean>>;
  setInboxViewOpen: Dispatch<SetStateAction<boolean>>;
  setNotesViewOpen: Dispatch<SetStateAction<boolean>>;
  setAutomationsViewOpen: Dispatch<SetStateAction<boolean>>;
  setKanbanViewOpen: Dispatch<SetStateAction<boolean>>;
  setFleetViewOpen: (open: boolean) => void;
  onCwdChange: (sessionId: string, cwd: string) => void;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
  insertBeside: (
    prev: WorkspaceTab[],
    tab: WorkspaceTab,
    anchorId: string | undefined,
    cwd?: string,
  ) => WorkspaceTab[];
  setProjectCwd: Dispatch<SetStateAction<string>>;
  setActiveTabId: (id: string) => void;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
  activateTab: (
    id: string,
    paneId?: string,
    reason?: "session" | "workspace",
  ) => void;
  setRecents: Dispatch<SetStateAction<RecentProject[]>>;
};

export function openProjectsInWorkspace(
  ctx: OpenProjectsInWorkspaceContext,
  paths: readonly string[],
) {
  const {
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
  } = ctx;
  const steps = planProjectOpenRun({
    memory: readProjectReturnMemory(),
    tabs: tabsRef.current,
    sessions: sessionsRef.current,
    activeTabId: activeTabIdRef.current,
    paths,
  });
  const last = steps[steps.length - 1];
  if (!last) return;

  // After the early return, not before it. `pickFolders` hands back an
  // empty list when the picker is dismissed, and every path failing
  // `looksLikeProject` comes out the same way — so closing these first
  // meant cancelling a folder picker shut whatever the user had open.
  // Nothing below opens a project without also leaving one of these views.
  setSearchViewOpen(false);
  setInboxViewOpen(false);
  setNotesViewOpen(false);
  setAutomationsViewOpen(false);
  setKanbanViewOpen(false);
  setFleetViewOpen(false);

  // At most one folder can take the blank session, and it keeps the
  // retargeting rules `onCwdChange` already owns.
  const blank = steps.find(
    (step): step is Extract<ProjectOpenStep, { action: "reuse-blank" }> =>
      step.action === "reuse-blank",
  );
  if (blank) onCwdChange(blank.sessionId, blank.path);

  const created = steps.filter(
    (step): step is Extract<ProjectOpenStep, { action: "create" }> =>
      step.action === "create",
  );
  if (created.length > 0) {
    setSessions((prev) => [...prev, ...created.map((step) => step.session)]);
    // Each tab sits beside the one before it in the run, so the folders keep
    // their selection order.
    setTabs((prev) =>
      created.reduce(
        (tabs, step) =>
          insertBeside(tabs, step.tab, step.besideTabId, step.path),
        prev,
      ),
    );
  }

  // The folder chosen last ends up focused.
  switch (last.action) {
    case "create":
      setProjectCwd(last.path);
      setActiveTabId(last.tab.id);
      setComposerFocused(true);
      break;
    case "activate":
      setProjectCwd(last.path);
      activateTab(last.tabId, last.paneId);
      break;
    case "keep":
      setProjectCwd(last.path);
      break;
    case "reuse-blank":
      // `onCwdChange` already moved to it.
      break;
  }
  // Every project opened is remembered, the one chosen last most recently.
  for (const step of steps) setRecents(rememberProject(step.path));
}

export type MoveProjectLocationContext = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  loadedSessionCache: RefObject<Map<string, Session>>;
  persistence: RefObject<SessionPersistence>;
  setHistory: Dispatch<SetStateAction<SessionSummary[]>>;
  setStoredLinkedSessions: Dispatch<SetStateAction<SessionSummary[]>>;
  setLoadedProjects: Dispatch<SetStateAction<ReadonlySet<string>>>;
  projectCwdRef: RefObject<string>;
  setProjectCwd: Dispatch<SetStateAction<string>>;
  projectTerminalsRef: RefObject<ProjectTerminal[]>;
  setProjectTerminals: Dispatch<SetStateAction<ProjectTerminal[]>>;
  setSidebarTabSelection: Dispatch<
    SetStateAction<{ project: string; tab: SidebarTabId }>
  >;
  setRecents: Dispatch<SetStateAction<RecentProject[]>>;
  onFileMoved: (from: string, to: string) => void;
};

export async function moveProjectLocation(
  ctx: MoveProjectLocationContext,
  from: string,
  to: string,
) {
  const {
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
  } = ctx;
  await rebaseProjectSessions(from, to);
  rebaseCiRepairs(from, to);

  const nextSessions = sessionsRef.current.map((session) =>
    sameProjectPath(session.cwd, from) ? { ...session, cwd: to } : session,
  );
  sessionsRef.current = nextSessions;
  setSessions(nextSessions);
  for (const [id, session] of loadedSessionCache.current) {
    if (sameProjectPath(session.cwd, from)) {
      loadedSessionCache.current.set(id, { ...session, cwd: to });
    }
  }
  for (const [id, session] of persistence.current.pending) {
    if (sameProjectPath(session.cwd, from)) {
      persistence.current.pending.set(id, { ...session, cwd: to });
    }
  }
  setHistory((current) =>
    current.map((session) =>
      sameProjectPath(session.cwd, from) ? { ...session, cwd: to } : session,
    ),
  );
  setStoredLinkedSessions((current) =>
    current.map((session) =>
      sameProjectPath(session.cwd, from) ? { ...session, cwd: to } : session,
    ),
  );
  setLoadedProjects((current) => {
    const next = new Set(current);
    next.delete(normalizeProjectPath(from));
    next.add(normalizeProjectPath(to));
    return next;
  });

  if (sameProjectPath(projectCwdRef.current, from)) {
    projectCwdRef.current = to;
    setProjectCwd(to);
  }
  const nextDocks = projectTerminalsRef.current.map((dock) =>
    sameProjectPath(dock.projectPath, from)
      ? { ...dock, projectPath: to }
      : dock,
  );
  projectTerminalsRef.current = nextDocks;
  setProjectTerminals(nextDocks);
  rebaseProjectData(from, to);
  setSidebarTabSelection((current) =>
    sameProjectPath(current.project, from)
      ? { ...current, project: pathKey(to) }
      : current,
  );
  setRecents(replaceProjectPath(from, to));
  onFileMoved(from, to);
  notifyDirsChanged();
}

export type RevealTerminalTabContext = {
  projectTerminalsRef: RefObject<ProjectTerminal[]>;
  setProjectTerminals: Dispatch<SetStateAction<ProjectTerminal[]>>;
  setProjectTerminalFocused: Dispatch<SetStateAction<boolean>>;
  focusProjectTerminal: () => void;
  tabsRef: RefObject<WorkspaceTab[]>;
  activeTabIdRef: RefObject<string>;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
  setActiveTabId: (id: string) => void;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
};

export function revealTerminalTab(
  ctx: RevealTerminalTabContext,
  fileId: string,
  toggle: boolean,
) {
  const {
    projectTerminalsRef,
    setProjectTerminals,
    setProjectTerminalFocused,
    focusProjectTerminal,
    tabsRef,
    activeTabIdRef,
    setComposerFocused,
    setActiveTabId,
    setTabs,
  } = ctx;
  const dock = projectTerminalsRef.current.find((entry) =>
    entry.pane.files.some((file) => file.id === fileId),
  );
  if (dock) {
    if (toggle && dock.open) {
      setProjectTerminals((prev) =>
        mapProjectTerminal(prev, dock.projectPath, (entry) =>
          withDockOpen(entry, false),
        ),
      );
      setProjectTerminalFocused(false);
      return;
    }
    setProjectTerminals((prev) =>
      mapProjectTerminal(prev, dock.projectPath, (entry) =>
        withDockOpen(selectDockTerminal(entry, fileId), true),
      ),
    );
    focusProjectTerminal();
    return;
  }
  for (const tab of tabsRef.current) {
    for (const pane of tab.terminalPanes ?? []) {
      if (!pane.files.some((file) => file.id === fileId)) continue;
      const showing =
        activeTabIdRef.current === tab.id &&
        tab.focusedId === pane.id &&
        pane.activeFileId === fileId;
      if (toggle && showing) {
        setComposerFocused(true);
        setProjectTerminalFocused(false);
        return;
      }
      setActiveTabId(tab.id);
      setTabs((prev) =>
        prev.map((entry) => {
          if (entry.id !== tab.id) return entry;
          return withSurfacePanes(
            { ...entry, focusedId: pane.id },
            "terminal",
            (entry.terminalPanes ?? []).map((item) =>
              item.id === pane.id ? { ...item, activeFileId: fileId } : item,
            ),
          );
        }),
      );
      setProjectTerminalFocused(false);
      setComposerFocused(false);
      return;
    }
  }
}

export type OpenDiffInWorkspaceContext = {
  gitCwdRef: RefObject<string>;
  sessionsRef: RefObject<Session[]>;
  sidebarCwdRef: RefObject<string>;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
  activeTabId: string;
  setSidebarTab: (tab: SidebarTabId, project?: string) => void;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
};

export function openDiffInWorkspace(
  ctx: OpenDiffInWorkspaceContext,
  path?: string,
  session?: { sessionId: string; cwd: string },
  changeKind?: GitFileDiffKind,
  pin = false,
  options?: { exact?: boolean },
) {
  const {
    gitCwdRef,
    sessionsRef,
    sidebarCwdRef,
    setTabs,
    activeTabId,
    setSidebarTab,
    setComposerFocused,
  } = ctx;
  void (async () => {
    const diffCwd = session?.cwd ?? gitCwdRef.current;
    const diffProjectCwd = session
      ? sessionsRef.current.find((entry) => entry.id === session.sessionId)?.cwd
      : sidebarCwdRef.current;
    const resolved = path
      ? options?.exact
        ? path
        : ((await resolveOpenablePath(diffCwd, path)) ?? path)
      : undefined;
    if (resolved) rememberOpenedFile(diffCwd, resolved);
    setTabs((prev) =>
      prev.map((tab) => {
        if (tab.id !== activeTabId) return tab;
        if (session) {
          return openSessionChangesTab(
            tab,
            session.cwd,
            session.sessionId,
            resolved,
            diffProjectCwd,
            pin,
          );
        }
        if (loadDiffViewer() === "unified") {
          return openChangesTab(
            tab,
            diffCwd,
            resolved,
            changeKind,
            diffProjectCwd,
          );
        }
        if (!resolved) return tab;
        return openEditorTab(
          tab,
          newFileTab(resolved, diffCwd, true, changeKind, diffProjectCwd),
          { pin },
        );
      }),
    );
    setSidebarTab("changes", diffProjectCwd);
    setComposerFocused(false);
  })();
}

export type ListenWorkspaceMenuContext = {
  run: (name: string, fn: () => void) => void;
  actions: RefObject<{
    onNewFocused: () => void;
    onArchiveFocusedSession: (event: KeyboardEvent) => void;
    onCloseOtherTabs: () => void;
    onCloseAllTabs: () => void;
    onCloseFocused: () => void;
    onNext: () => void;
    onPrev: () => void;
    onVisitBack: () => void;
    onVisitForward: () => void;
    onActivate: (slot: number) => void;
    onSplit: (dir: SplitDir) => void;
    onFocusDir: (dir: FocusDir) => void;
    onToggleSidebar: () => void;
    onToggleSessionSidebar: () => void;
    onToggleIrgat: () => void;
    onGoToFile: () => void;
    onOpenCommandPalette: () => void;
    onReload: () => void;
    onFindInProject: () => void;
    onOpenSearch: () => void;
    onOpenInbox: () => void;
    onOpenNotes: () => void;
    pickProject: () => Promise<void>;
    onNewTerminal: () => void;
    onNewTerminalTab: () => void;
    onToggleProjectTerminal: () => void;
    onNavigateSessionList: (delta: number, inCurrentTab?: boolean) => void;
    onNavigateProjectList: (delta: number) => void;
    openSettings: (
      section?: SettingsSectionId,
      anchor?: SettingsAnchor,
    ) => void;
    onOpenApprovalSession: (sessionId: string) => void;
    onOpenIrgat: (irgatId: string, childId?: string) => Promise<void>;
    onShowTerminal: (fileId: string) => void;
    onNewChat: (beside?: boolean) => Promise<void>;
  }>;
  projectTerminalsRef: RefObject<ProjectTerminal[]>;
  tabsRef: RefObject<WorkspaceTab[]>;
  sessionsRef: RefObject<Session[]>;
};

/** The native menu's tab, pane and view commands, run through the shortcut runner. */
export function listenWorkspaceMenu(ctx: ListenWorkspaceMenuContext) {
  const { run, actions, projectTerminalsRef, tabsRef, sessionsRef } = ctx;
  const unlisten: Array<Promise<() => void>> = [
    listen("new_tab", () => run("new", actions.current.onNewFocused)),
    listen("close_other_tabs", () =>
      run("close-others", actions.current.onCloseOtherTabs),
    ),
    listen("close_all_tabs", () =>
      run("close-all", actions.current.onCloseAllTabs),
    ),
    listen("close_tab", () => run("close", actions.current.onCloseFocused)),
    listen<boolean>("toggle_autosave", ({ payload }) => {
      const saved = saveAutosave(payload);
      if (saved !== payload && IS_MAC) {
        void invoke("autosave_set_enabled", { enabled: saved });
      }
    }),
    listen("next_tab", () => run("next", actions.current.onNext)),
    listen("prev_tab", () => run("prev", actions.current.onPrev)),
    listen("back_tab", () => run("back", actions.current.onVisitBack)),
    listen("forward_tab", () => run("forward", actions.current.onVisitForward)),
    listen("split_right", () =>
      run("split-right", () => actions.current.onSplit("right")),
    ),
    listen("split_down", () =>
      run("split-down", () => actions.current.onSplit("down")),
    ),
    listen("new_terminal", () =>
      run("new-terminal", actions.current.onNewTerminal),
    ),
    listen("new_terminal_tab", () =>
      run("new-terminal-tab", actions.current.onNewTerminalTab),
    ),
    listen("toggle_terminal", () =>
      run("toggle-terminal", actions.current.onToggleProjectTerminal),
    ),
    listen("focus_left", () =>
      run("focus-left", () => actions.current.onFocusDir("left")),
    ),
    listen("focus_right", () =>
      run("focus-right", () => actions.current.onFocusDir("right")),
    ),
    listen("focus_up", () =>
      run("focus-up", () => actions.current.onFocusDir("up")),
    ),
    listen("focus_down", () =>
      run("focus-down", () => actions.current.onFocusDir("down")),
    ),
    listen("toggle_sidebar", () =>
      run("toggle_sidebar", actions.current.onToggleSidebar),
    ),
    listen("toggle_session_sidebar", () =>
      run("toggle_session_sidebar", actions.current.onToggleSessionSidebar),
    ),
    listen("open_project", () => {
      void actions.current.pickProject();
    }),
    listen("go_to_file", () => run("go_to_file", actions.current.onGoToFile)),
    listen("open_command_palette", () =>
      run("open_command_palette", actions.current.onOpenCommandPalette),
    ),
    listen("reload", () => run("reload", actions.current.onReload)),
    listen("open_search", () => actions.current.onOpenSearch()),
    listen("open_inbox", () => actions.current.onOpenInbox()),
    listen("open_notes", () => actions.current.onOpenNotes()),
    listen("open_settings", () => actions.current.openSettings()),
    listen("check_for_updates", () => {
      void runUpdateFlow(true);
    }),
    listen("sidebar_opacity", () => {
      actions.current.openSettings("appearance");
    }),
    listen("find_in_project", () => actions.current.onFindInProject()),
    listen("find", () => {
      openFindInActiveEditor();
    }),
    listen("open_model_picker", () => {
      window.dispatchEvent(new Event("open_model_picker"));
    }),
    // Every window hears the click; only the one holding the session acts.
    listen<string>(NOTIFICATION_CLICK_EVENT, ({ payload: target }) => {
      const terminalId = terminalIdFromTarget(target);
      const holds = terminalId
        ? projectTerminalsRef.current.some((entry) =>
            entry.pane.files.some((file) => file.id === terminalId),
          ) ||
          tabsRef.current.some((tab) =>
            (tab.terminalPanes ?? []).some((pane) =>
              pane.files.some((file) => file.id === terminalId),
            ),
          )
        : sessionsRef.current.some((s) => s.id === target);
      if (!holds) return;
      const win = getCurrentWindow();
      // Windows leaves a minimized window minimized when it is only focused.
      void win
        .unminimize()
        .then(() => win.setFocus())
        .catch(() => {});
      const irgat = terminalId ? undefined : irgatForSession(target);
      if (terminalId) actions.current.onShowTerminal(terminalId);
      else if (irgat) void actions.current.onOpenIrgat(irgat.id, target);
      else actions.current.onOpenApprovalSession(target);
    }),
    listen("zoom_in", () => {
      const next = zoomInUiScale(loadUiScale());
      saveUiScale(next);
      void applyUiScale(next);
    }),
    listen("zoom_out", () => {
      const next = zoomOutUiScale(loadUiScale());
      saveUiScale(next);
      void applyUiScale(next);
    }),
    listen("zoom_reset", () => {
      saveUiScale(UI_SCALE_DEFAULT);
      void applyUiScale(UI_SCALE_DEFAULT);
    }),
  ];
  return () => {
    void Promise.all(unlisten).then((fns) => fns.forEach((fn) => fn()));
  };
}

export type HandleWorkspaceShortcutsContext = {
  actions: RefObject<{
    onNewFocused: () => void;
    onArchiveFocusedSession: (event: KeyboardEvent) => void;
    onCloseOtherTabs: () => void;
    onCloseAllTabs: () => void;
    onCloseFocused: () => void;
    onNext: () => void;
    onPrev: () => void;
    onVisitBack: () => void;
    onVisitForward: () => void;
    onActivate: (slot: number) => void;
    onSplit: (dir: SplitDir) => void;
    onFocusDir: (dir: FocusDir) => void;
    onToggleSidebar: () => void;
    onToggleSessionSidebar: () => void;
    onToggleIrgat: () => void;
    onGoToFile: () => void;
    onOpenCommandPalette: () => void;
    onReload: () => void;
    onFindInProject: () => void;
    onOpenSearch: () => void;
    onOpenInbox: () => void;
    onOpenNotes: () => void;
    pickProject: () => Promise<void>;
    onNewTerminal: () => void;
    onNewTerminalTab: () => void;
    onToggleProjectTerminal: () => void;
    onNavigateSessionList: (delta: number, inCurrentTab?: boolean) => void;
    onNavigateProjectList: (delta: number) => void;
    openSettings: (
      section?: SettingsSectionId,
      anchor?: SettingsAnchor,
    ) => void;
    onOpenApprovalSession: (sessionId: string) => void;
    onOpenIrgat: (irgatId: string, childId?: string) => Promise<void>;
    onShowTerminal: (fileId: string) => void;
    onNewChat: (beside?: boolean) => Promise<void>;
  }>;
  searchViewOpenRef: RefObject<boolean>;
  inboxViewOpenRef: RefObject<boolean>;
  notesViewOpenRef: RefObject<boolean>;
  automationsViewOpenRef: RefObject<boolean>;
  kanbanViewOpenRef: RefObject<boolean>;
  fleetViewOpenRef: RefObject<boolean>;
  mailViewOpenRef: RefObject<boolean>;
  ideasViewOpenRef: RefObject<boolean>;
  feedViewOpenRef: RefObject<boolean>;
  chatViewOpenRef: RefObject<boolean>;
  settingsOpenRef: RefObject<boolean>;
  filePickerOpenRef: RefObject<boolean>;
  whatsNewVersionRef: RefObject<string | null>;
  run: (name: string, fn: () => void) => void;
};

export function handleWorkspaceShortcuts(ctx: HandleWorkspaceShortcutsContext) {
  const {
    actions,
    searchViewOpenRef,
    inboxViewOpenRef,
    notesViewOpenRef,
    automationsViewOpenRef,
    kanbanViewOpenRef,
    fleetViewOpenRef,
    mailViewOpenRef,
    ideasViewOpenRef,
    feedViewOpenRef,
    chatViewOpenRef,
    settingsOpenRef,
    filePickerOpenRef,
    whatsNewVersionRef,
    run,
  } = ctx;
  const onKey = (e: KeyboardEvent) => {
    // The Quick Composer recorder owns the next key combination, including
    // bindings that the workspace would normally handle in capture phase.
    if (document.querySelector('[data-shortcut-recorder-active="true"]'))
      return;
    // Never act on a chord while an IME is composing: tabCommand and the
    // editor guards already do, and the app shortcut resolver does too, so
    // this keeps the whole handler consistent for whatever is added next.
    if (e.isComposing) return;
    const customCommand = matchCustomKeybinding(e);
    const pressed = (command: string, defaultMatch: boolean) =>
      keybindingPressed(command, e, defaultMatch);
    // A rebound zoom chord may be Option-only, so it is resolved outside the
    // Cmd/Ctrl guard that only the browser-standard defaults need.
    const zoom = resolveZoomKeybinding(e);
    // An image preview under the pointer zooms the image instead; its own
    // listener runs next.
    if (zoom && document.querySelector("[data-image-zoom]")) return;
    if (zoom) {
      e.preventDefault();
      e.stopPropagation();
      if (zoom === "zoom-in") {
        const next = saveUiScale(zoomInUiScale(loadUiScale()));
        void applyUiScale(next);
      } else if (zoom === "zoom-out") {
        const next = saveUiScale(zoomOutUiScale(loadUiScale()));
        void applyUiScale(next);
      } else {
        saveUiScale(UI_SCALE_DEFAULT);
        void applyUiScale(UI_SCALE_DEFAULT);
      }
      return;
    }
    const cmd = customCommand
      ? tabCommandForKeybinding(customCommand, e)
      : tabCommand(e);
    if (cmd && pressed(tabCommandKeybinding(cmd), !customCommand)) {
      if (cmd === "archive-session") {
        if (e.repeat) return;
        actions.current.onArchiveFocusedSession(e);
        return;
      }
      const target = e.target instanceof Element ? e.target : null;
      const listNavigation =
        cmd === "prev-session" ||
        cmd === "next-session" ||
        cmd === "prev-session-in-tab" ||
        cmd === "next-session-in-tab" ||
        cmd === "prev-project" ||
        cmd === "next-project";
      if (listNavigation) {
        const blockedTarget = Boolean(
          target?.closest(
            'input, textarea, select, [contenteditable="true"], .cm-editor, .irgat-terminal, [role="dialog"], [data-model-picker], [data-file-picker], [data-branch-picker], [data-skill-picker], [data-mention-picker], [data-app-search]',
          ),
        );
        const emptyComposerTarget = Boolean(
          target?.matches('textarea[data-composer-empty="true"]'),
        );
        const surfaceOpen =
          searchViewOpenRef.current ||
          inboxViewOpenRef.current ||
          notesViewOpenRef.current ||
          automationsViewOpenRef.current ||
          kanbanViewOpenRef.current ||
          fleetViewOpenRef.current ||
          mailViewOpenRef.current ||
          ideasViewOpenRef.current ||
          feedViewOpenRef.current ||
          chatViewOpenRef.current ||
          settingsOpenRef.current ||
          filePickerOpenRef.current ||
          Boolean(whatsNewVersionRef.current);
        if (
          !shouldHandleListNavigation({
            blockedTarget,
            emptyComposerTarget,
            surfaceOpen,
          })
        ) {
          return;
        }
      }
      if (
        target?.closest(".irgat-terminal") &&
        e.ctrlKey &&
        !e.metaKey &&
        (cmd === "back" ||
          cmd === "forward" ||
          /Mac|iPhone|iPad/.test(navigator.platform))
      ) {
        return;
      }
      if (
        (cmd === "split-right" || cmd === "split-down") &&
        target?.closest(".cm-editor")
      ) {
        return;
      }
      const inPicker =
        target &&
        target.closest(
          "[data-model-picker], [data-file-picker], [data-branch-picker], [data-skill-picker], [data-mention-picker], [data-app-search]",
        );
      if (inPicker && typeof cmd === "object" && "activate" in cmd) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      const a = actions.current;
      if (cmd === "new") run("new", a.onNewFocused);
      else if (cmd === "close-others") run("close-others", a.onCloseOtherTabs);
      else if (cmd === "close-all") run("close-all", a.onCloseAllTabs);
      else if (cmd === "close") run("close", a.onCloseFocused);
      else if (cmd === "next") run("next", a.onNext);
      else if (cmd === "prev") run("prev", a.onPrev);
      else if (cmd === "cycle-next") run("next", a.onNext);
      else if (cmd === "cycle-prev") run("prev", a.onPrev);
      else if (cmd === "back") run("back", a.onVisitBack);
      else if (cmd === "forward") run("forward", a.onVisitForward);
      else if (cmd === "split-right")
        run("split-right", () => a.onSplit("right"));
      else if (cmd === "split-down") run("split-down", () => a.onSplit("down"));
      else if (cmd === "new-terminal") run("new-terminal", a.onNewTerminal);
      else if (cmd === "new-terminal-tab")
        run("new-terminal-tab", a.onNewTerminalTab);
      else if (cmd === "toggle-terminal")
        run("toggle-terminal", a.onToggleProjectTerminal);
      else if (cmd === "prev-session")
        run("prev-session", () => a.onNavigateSessionList(-1));
      else if (cmd === "next-session")
        run("next-session", () => a.onNavigateSessionList(1));
      else if (cmd === "prev-session-in-tab")
        run("prev-session-in-tab", () => a.onNavigateSessionList(-1, true));
      else if (cmd === "next-session-in-tab")
        run("next-session-in-tab", () => a.onNavigateSessionList(1, true));
      else if (cmd === "prev-project")
        run("prev-project", () => a.onNavigateProjectList(-1));
      else if (cmd === "next-project")
        run("next-project", () => a.onNavigateProjectList(1));
      else if (typeof cmd === "object" && "focus" in cmd)
        run(`focus-${cmd.focus}`, () => a.onFocusDir(cmd.focus));
      else if (typeof cmd === "object" && "activate" in cmd)
        run(`activate-${cmd.activate}`, () => a.onActivate(cmd.activate));
      return;
    }
    if (
      !searchViewOpenRef.current &&
      !inboxViewOpenRef.current &&
      !notesViewOpenRef.current &&
      !automationsViewOpenRef.current &&
      !kanbanViewOpenRef.current &&
      !fleetViewOpenRef.current &&
      !mailViewOpenRef.current &&
      !ideasViewOpenRef.current &&
      !feedViewOpenRef.current &&
      !chatViewOpenRef.current &&
      !(
        e.target instanceof Element &&
        e.target.closest("[data-session-drop], [data-agent-tab]")
      ) &&
      handleEditorFindKey(e)
    ) {
      e.stopPropagation();
      return;
    }
    const shortcut = resolveAppShortcut(e);
    if (shortcut) {
      if (
        shortcut === "App: Search" &&
        e.target instanceof Element &&
        e.target.closest(".irgat-terminal") &&
        e.ctrlKey &&
        !e.metaKey
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      const a = actions.current;
      if (shortcut === "App: New Window")
        run("new_window", () => void invoke("open_new_window"));
      else if (shortcut === "App: Open Project")
        run("open_project", () => void a.pickProject());
      else if (shortcut === "App: Toggle Sidebar")
        run("toggle_sidebar", a.onToggleSidebar);
      else if (shortcut === "App: Toggle Session Sidebar")
        run("toggle_session_sidebar", a.onToggleSessionSidebar);
      else if (shortcut === "App: Toggle Irgat")
        run("toggle_irgat", a.onToggleIrgat);
      else if (shortcut === "App: Go to File") run("go_to_file", a.onGoToFile);
      else if (shortcut === "App: Command Palette")
        run("open_command_palette", a.onOpenCommandPalette);
      else if (shortcut === "View: Reload") run("reload", a.onReload);
      else if (shortcut === "App: Search") run("open_search", a.onOpenSearch);
      else if (shortcut === "App: Settings")
        run("open_settings", () => a.openSettings());
      else if (shortcut === "App: Find in Files")
        run("find_in_project", a.onFindInProject);
      else if (shortcut === "App: New Chat")
        run("new_chat", () => void a.onNewChat());
      return;
    }
  };
  window.addEventListener("keydown", onKey, true);
  return () => window.removeEventListener("keydown", onKey, true);
}

export type ActivateWorkspaceTabContext = {
  closeIrgatView: () => void;
  tabsRef: RefObject<WorkspaceTab[]>;
  setActiveTabIdState: Dispatch<SetStateAction<string>>;
  setActiveTabId: (id: string) => void;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
  sessionsRef: RefObject<Session[]>;
  projectCwdRef: RefObject<string>;
  setProjectCwd: Dispatch<SetStateAction<string>>;
  setRecents: Dispatch<SetStateAction<RecentProject[]>>;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
};

export function activateWorkspaceTab(
  ctx: ActivateWorkspaceTabContext,
  id: string,
  paneId?: string,
  reason: "session" | "workspace" = "session",
) {
  const {
    closeIrgatView,
    tabsRef,
    setActiveTabIdState,
    setActiveTabId,
    setTabs,
    sessionsRef,
    projectCwdRef,
    setProjectCwd,
    setRecents,
    setComposerFocused,
  } = ctx;
  closeIrgatView();
  const tab = tabsRef.current.find((entry) => entry.id === id);
  const nextFocusedId =
    tab &&
    paneId &&
    (leafIds(tab.layout).includes(paneId) ||
      tab.editorPanes.some((entry) => entry.id === paneId) ||
      (tab.terminalPanes ?? []).some((entry) => entry.id === paneId))
      ? paneId
      : tab?.focusedId;

  if (reason === "workspace") setActiveTabIdState(id);
  else setActiveTabId(id);
  if (tab && nextFocusedId && nextFocusedId !== tab.focusedId) {
    setTabs((prev) =>
      prev.map((entry) =>
        entry.id === id
          ? { ...entry, focusedId: nextFocusedId, diffFocused: false }
          : entry,
      ),
    );
  }

  if (tab) {
    const focusedTab = nextFocusedId
      ? { ...tab, focusedId: nextFocusedId }
      : tab;
    const cwd = focusedWorkspaceTabCwd(focusedTab, sessionsRef.current);
    if (cwd && looksLikeProject(cwd)) {
      const normalized = normalizeProjectPath(cwd);
      if (!sameProjectPath(normalized, projectCwdRef.current)) {
        setProjectCwd(normalized);
        setRecents(rememberProject(normalized));
      }
    }
  }
  setComposerFocused(
    !!nextFocusedId &&
      sessionsRef.current.some((session) => session.id === nextFocusedId),
  );
}

export type FocusWorkspacePaneContext = {
  irgatViewIdRef: RefObject<string | null>;
  setIrgatShownSessionFocused: Dispatch<SetStateAction<boolean>>;
  setProjectTerminalFocused: Dispatch<SetStateAction<boolean>>;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
  shownIrgatSessionIdRef: RefObject<string | undefined>;
  tabsRef: RefObject<WorkspaceTab[]>;
  closeIrgatView: () => void;
  activeTabIdRef: RefObject<string>;
  workspaceNavigation: {
    selectWorkspace: (project: string, focus?: WorktreeFocus) => void;
    selectProject: (project: string) => void;
    cancel: () => void;
    isSwitching: (sessionId: string) => boolean;
    pending:
      | ({ project: string; focus?: WorktreeFocus } & {
          kind: "project" | "workspace";
        })
      | null;
    error: { project: string; message: string } | null;
    revision: number;
  };
  inboxAskPortal: InboxSessionPortal | null;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
  activeTabId: string;
  sessionsRef: RefObject<Session[]>;
};

export function focusWorkspacePane(
  ctx: FocusWorkspacePaneContext,
  paneId: string,
) {
  const {
    irgatViewIdRef,
    setIrgatShownSessionFocused,
    setProjectTerminalFocused,
    setComposerFocused,
    shownIrgatSessionIdRef,
    tabsRef,
    closeIrgatView,
    activeTabIdRef,
    workspaceNavigation,
    inboxAskPortal,
    setTabs,
    activeTabId,
    sessionsRef,
  } = ctx;
  if (paneId === irgatViewIdRef.current) {
    setIrgatShownSessionFocused(false);
    setProjectTerminalFocused(false);
    setComposerFocused(true);
    return;
  }
  if (paneId === shownIrgatSessionIdRef.current) {
    setIrgatShownSessionFocused(true);
    setProjectTerminalFocused(false);
    setComposerFocused(true);
    return;
  }
  // Over the Irgat, only its sidebar holds panes outside the workspace: a
  // launched session sliding away as another opens. Its late focus must
  // not close the Irgat and send that session to its project.
  if (
    irgatViewIdRef.current &&
    !tabsRef.current.some((tab) => leafIds(tab.layout).includes(paneId))
  )
    return;
  closeIrgatView();
  if (
    tabsRef.current.find((tab) => tab.id === activeTabIdRef.current)
      ?.focusedId !== paneId
  )
    workspaceNavigation.cancel();
  setProjectTerminalFocused(false);
  if (inboxAskPortal?.sessionId === paneId) {
    setComposerFocused(true);
    return;
  }
  setTabs((prev) =>
    prev.map((t) =>
      t.id === activeTabId
        ? { ...t, focusedId: paneId, diffFocused: false }
        : t,
    ),
  );
  setComposerFocused(
    sessionsRef.current.some((session) => session.id === paneId),
  );
}

export type OpenBesideInWorkspaceContext = {
  sidePaneKeyRef: RefObject<SidePaneKey | null>;
  ensureOpenSession: (sessionId: string) => Promise<Session | null>;
  freeChatIdRef: RefObject<string | undefined>;
  irgatViewIdRef: RefObject<string | null>;
  openFreeChat: (id?: string) => void;
  setSidePanes: Dispatch<
    SetStateAction<Partial<Record<SidePaneKey, SidePanes>>>
  >;
  setSidePaneFocusId: Dispatch<SetStateAction<string | null>>;
  setProjectTerminalFocused: Dispatch<SetStateAction<boolean>>;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
  setComposerFocusToken: Dispatch<SetStateAction<number>>;
  tabsRef: RefObject<WorkspaceTab[]>;
  activeTabIdRef: RefObject<string>;
  sessionsRef: RefObject<Session[]>;
  onPlaceSessionOnPane: (
    sessionId: string,
    targetId: string,
    edge: PaneEdge,
  ) => Promise<void>;
};

export async function openBesideInWorkspace(
  ctx: OpenBesideInWorkspaceContext,
  sessionId: string,
) {
  const {
    sidePaneKeyRef,
    ensureOpenSession,
    freeChatIdRef,
    irgatViewIdRef,
    openFreeChat,
    setSidePanes,
    setSidePaneFocusId,
    setProjectTerminalFocused,
    setComposerFocused,
    setComposerFocusToken,
    tabsRef,
    activeTabIdRef,
    sessionsRef,
    onPlaceSessionOnPane,
  } = ctx;
  const key = sidePaneKeyRef.current;
  if (key) {
    const session = await ensureOpenSession(sessionId).catch(() => null);
    if (!session || sidePaneKeyRef.current !== key) return;
    const mainId =
      key === "chats"
        ? freeChatIdRef.current
        : (irgatViewIdRef.current ?? undefined);
    // With no chat open yet, the chat simply opens.
    if (!mainId) {
      openFreeChat(sessionId);
      return;
    }
    setSidePanes((map) => ({
      ...map,
      [key]: openBeside(map[key], mainId, sessionId),
    }));
    setSidePaneFocusId(sessionId === mainId ? null : sessionId);
    setProjectTerminalFocused(false);
    setComposerFocused(true);
    setComposerFocusToken((token) => token + 1);
    return;
  }
  const tab =
    tabsRef.current.find((entry) => entry.id === activeTabIdRef.current) ??
    tabsRef.current[0];
  const session = sessionsRef.current.find((entry) => entry.id === sessionId);
  // Irgat chats and free chats have their own pages, not project panes.
  if (
    !tab ||
    isIrgatSession(sessionId) ||
    (session && isFreeChatSession(session))
  ) {
    return;
  }
  const target = tab.focusedId || firstLeafId(tab.layout);
  if (!target || target === sessionId) return;
  await onPlaceSessionOnPane(sessionId, target, "right");
}

export type ReplaceBlankPaneContext = {
  tabsRef: RefObject<WorkspaceTab[]>;
  activeTabIdRef: RefObject<string>;
  sessionsRef: RefObject<Session[]>;
  persistence: RefObject<SessionPersistence>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
  setActiveTabId: (id: string) => void;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
};

export function replaceBlankPane(
  ctx: ReplaceBlankPaneContext,
  session: Session,
) {
  const {
    tabsRef,
    activeTabIdRef,
    sessionsRef,
    persistence,
    setSessions,
    setTabs,
    setActiveTabId,
    setComposerFocused,
  } = ctx;
  const tab =
    tabsRef.current.find((entry) => entry.id === activeTabIdRef.current) ??
    tabsRef.current[0];
  if (!tab) return false;

  const paneId = isBlankSession(
    sessionsRef.current.find((entry) => entry.id === tab.focusedId),
  )
    ? tab.focusedId
    : leafIds(tab.layout).find((id) =>
        isBlankSession(sessionsRef.current.find((entry) => entry.id === id)),
      );
  if (!paneId || paneId === session.id) return false;

  persistence.current.lastPersisted.delete(paneId);
  {
    const blank = sessionsRef.current.find((entry) => entry.id === paneId);
    if (blank) void forgetHarnessSession(blank.harness, paneId);
  }
  setSessions((prev) => {
    const next = prev.filter((entry) => entry.id !== paneId);
    return next.some((entry) => entry.id === session.id)
      ? next
      : [...next, session];
  });
  setTabs((prev) =>
    prev.map((entry) =>
      entry.id === tab.id
        ? {
            ...entry,
            layout: replaceLeafId(entry.layout, paneId, session.id),
            focusedId: session.id,
          }
        : entry,
    ),
  );
  setActiveTabId(tab.id);
  setComposerFocused(true);
  return true;
}

export type PlaceTabOnPaneContext = {
  tabsRef: RefObject<WorkspaceTab[]>;
  sessionsRef: RefObject<Session[]>;
  persistence: RefObject<SessionPersistence>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
  setActiveTabId: (id: string) => void;
  setProjectTerminalFocused: Dispatch<SetStateAction<boolean>>;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
};

export function placeTabOnPane(
  ctx: PlaceTabOnPaneContext,
  sourceTabId: string,
  targetId: string,
  edge: PaneEdge,
) {
  const {
    tabsRef,
    sessionsRef,
    persistence,
    setSessions,
    setTabs,
    setActiveTabId,
    setProjectTerminalFocused,
    setComposerFocused,
  } = ctx;
  const targetTab = tabsRef.current.find((tab) =>
    leafIds(tab.layout).includes(targetId),
  );
  if (!targetTab || targetTab.id === sourceTabId) return;

  const blankTarget = sessionsRef.current.find(
    (session) => session.id === targetId && isBlankSession(session),
  );
  const result = applyPlaceTabOnPane({
    tabs: tabsRef.current,
    sessions: sessionsRef.current,
    sourceTabId,
    targetId,
    edge,
    replaceTarget: blankTarget != null,
  });
  if (!result) return;

  if (blankTarget) {
    persistence.current.lastPersisted.delete(blankTarget.id);
    void forgetHarnessSession(blankTarget.harness, blankTarget.id);
  }
  sessionsRef.current = result.sessions;
  tabsRef.current = result.tabs;
  setSessions(result.sessions);
  setTabs(result.tabs);
  setActiveTabId(result.activeTabId);
  setProjectTerminalFocused(false);
  setComposerFocused(
    result.sessions.some((session) => session.id === result.focusedId),
  );
}

export type OpenTerminalInWorkspaceContext = {
  terminalCwd: string;
  viewDockRef: RefObject<ViewDock>;
  openProjectTerminal: (cwd: string) => boolean;
  projectCwdRef: RefObject<string>;
  activeTab: WorkspaceTab;
  sidebarCwd: string;
  appendTab: (tab: WorkspaceTab, cwd?: string) => void;
  setActiveTabId: (id: string) => void;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
  sessionsRef: RefObject<Session[]>;
  persistence: RefObject<SessionPersistence>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
};

export function openTerminalInWorkspace(
  ctx: OpenTerminalInWorkspaceContext,
  cwd: string,
  asWorkspaceTab = false,
  occupySessionId?: string,
) {
  const {
    terminalCwd,
    viewDockRef,
    openProjectTerminal,
    projectCwdRef,
    activeTab,
    sidebarCwd,
    appendTab,
    setActiveTabId,
    setComposerFocused,
    sessionsRef,
    persistence,
    setSessions,
    setTabs,
  } = ctx;
  const workdir = cwd || terminalCwd;
  // A Irgat or chat on screen takes the terminal into its own dock.
  if (viewDockRef.current.kind !== "project") {
    if (!isRemoteProjectPath(workdir)) {
      openProjectTerminal(cwd || viewDockRef.current.path);
    }
    return;
  }
  if (!isLocalProject(projectCwdRef.current) || !isLocalProject(workdir))
    return;
  if (openProjectTerminal(workdir)) return;

  if (asWorkspaceTab || !activeTab) {
    const file = newTerminalFile(workdir, undefined, sidebarCwd);
    const tab = newTerminalWorkspaceTab(file);
    appendTab(tab, sidebarCwd);
    setActiveTabId(tab.id);
    setComposerFocused(false);
    return;
  }

  const occupying = sessionsRef.current.find(
    (session) => session.id === (occupySessionId ?? activeTab.focusedId),
  );
  const occupyPaneId =
    occupying && isBlankSession(occupying) ? occupying.id : undefined;
  if (occupyPaneId && occupying) {
    persistence.current.lastPersisted.delete(occupyPaneId);
    void forgetHarnessSession(occupying.harness, occupyPaneId);
    setSessions((prev) =>
      prev.filter((session) => session.id !== occupyPaneId),
    );
  }

  const file = newTerminalFile(
    workdir,
    nextTerminalTitle(activeTab, workdir),
    sidebarCwd,
  );
  setTabs((prev) =>
    prev.map((tab) =>
      tab.id === activeTab.id ? openTerminalTab(tab, file, occupyPaneId) : tab,
    ),
  );
  setComposerFocused(false);
}

export type RailBackContext = {
  settingsOpen: boolean;
  onCloseSettings: () => void;
  searchViewOpen: boolean;
  setSearchViewOpen: Dispatch<SetStateAction<boolean>>;
  inboxViewOpen: boolean;
  setInboxViewOpen: Dispatch<SetStateAction<boolean>>;
  notesViewOpen: boolean;
  setNotesViewOpen: Dispatch<SetStateAction<boolean>>;
  automationsViewOpen: boolean;
  setAutomationsViewOpen: Dispatch<SetStateAction<boolean>>;
  kanbanViewOpen: boolean;
  setKanbanViewOpen: Dispatch<SetStateAction<boolean>>;
  fleetViewOpen: boolean;
  setFleetViewOpen: (open: boolean) => void;
  chatViewOpen: boolean;
  setChatViewOpen: Dispatch<SetStateAction<boolean>>;
  mailViewOpen: boolean;
  setMailViewOpen: Dispatch<SetStateAction<boolean>>;
  ideasViewOpen: boolean;
  setIdeasViewOpen: Dispatch<SetStateAction<boolean>>;
  feedViewOpen: boolean;
  setFeedViewOpen: Dispatch<SetStateAction<boolean>>;
  irgatViewIdRef: RefObject<string | null>;
  closeIrgatView: () => void;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
  onVisitBack: () => void;
};

export function railBack(ctx: RailBackContext) {
  const {
    settingsOpen,
    onCloseSettings,
    searchViewOpen,
    setSearchViewOpen,
    inboxViewOpen,
    setInboxViewOpen,
    notesViewOpen,
    setNotesViewOpen,
    automationsViewOpen,
    setAutomationsViewOpen,
    kanbanViewOpen,
    setKanbanViewOpen,
    fleetViewOpen,
    setFleetViewOpen,
    chatViewOpen,
    setChatViewOpen,
    mailViewOpen,
    setMailViewOpen,
    ideasViewOpen,
    setIdeasViewOpen,
    feedViewOpen,
    setFeedViewOpen,
    irgatViewIdRef,
    closeIrgatView,
    setComposerFocused,
    onVisitBack,
  } = ctx;
  if (settingsOpen) {
    onCloseSettings();
    return;
  }
  if (searchViewOpen) {
    setSearchViewOpen(false);
    return;
  }
  if (inboxViewOpen) {
    setInboxViewOpen(false);
    return;
  }
  if (notesViewOpen) {
    setNotesViewOpen(false);
    return;
  }
  if (automationsViewOpen) {
    setAutomationsViewOpen(false);
    return;
  }
  if (kanbanViewOpen) {
    setKanbanViewOpen(false);
    return;
  }
  if (fleetViewOpen) {
    setFleetViewOpen(false);
    return;
  }
  if (chatViewOpen) {
    setChatViewOpen(false);
    return;
  }
  if (mailViewOpen) {
    setMailViewOpen(false);
    return;
  }
  if (ideasViewOpen) {
    setIdeasViewOpen(false);
    return;
  }
  if (feedViewOpen) {
    setFeedViewOpen(false);
    return;
  }
  if (irgatViewIdRef.current) {
    closeIrgatView();
    setComposerFocused(true);
    return;
  }
  onVisitBack();
}

export type NavigateSessionListContext = {
  tabsRef: RefObject<WorkspaceTab[]>;
  activeTabIdRef: RefObject<string>;
  sessionsRef: RefObject<Session[]>;
  sessionNavigationIdsRef: RefObject<readonly string[]>;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
  onSelectRemoteSession: (project: string, remoteSessionId: string) => void;
  onPrefetchHistorySession: (sessionId: string) => void;
  onSelectHistorySession: (sessionId: string) => Promise<void>;
  ensureOpenSession: (sessionId: string) => Promise<Session | null>;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
  linkedSessionUpdatesRef: RefObject<ReadonlyMap<string, LinkedSessionUpdate>>;
  revealLinkedSessionUpdate: (
    sessionId: string,
    update: LinkedSessionUpdate,
  ) => void;
};

export function navigateSessionList(
  ctx: NavigateSessionListContext,
  delta: number,
  inCurrentTab = false,
) {
  const {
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
  } = ctx;
  const activeWorkspace = tabsRef.current.find(
    (entry) => entry.id === activeTabIdRef.current,
  );
  if (!activeWorkspace || activeWorkspace.diffFocused) return;
  const current = sessionsRef.current.find(
    (session) => session.id === activeWorkspace.focusedId,
  );
  if (!current) return;
  const remoteProject = isRemoteProjectPath(current.cwd);
  const navigationId = remoteProject
    ? remoteSessionFor(current.id)
    : current.id;
  if (!navigationId) return;

  const next = adjacentItemId(
    sessionNavigationIdsRef.current,
    navigationId,
    delta,
  );
  if (!next || next === navigationId) return;
  if (remoteProject) {
    if (inCurrentTab) {
      rememberRemoteSession(current.id, next);
      setComposerFocused(true);
    } else {
      onSelectRemoteSession(current.cwd, next);
    }
    return;
  }
  // Stepping gives no hover to warm the transcript, so load the one a
  // further step away once this switch has its own session.
  const prefetchAhead = () => {
    const ahead = adjacentItemId(sessionNavigationIdsRef.current, next, delta);
    if (ahead && ahead !== current.id) onPrefetchHistorySession(ahead);
  };
  if (!inCurrentTab) {
    void onSelectHistorySession(next).then(prefetchAhead);
    return;
  }
  const activeTabId = activeWorkspace.id;
  const focusedId = current.id;
  void ensureOpenSession(next).then((session) => {
    prefetchAhead();
    if (!session || session.inboxAsk) return;
    if (activeTabIdRef.current !== activeTabId) return;
    const currentTab = tabsRef.current.find((tab) => tab.id === activeTabId);
    if (currentTab?.focusedId !== focusedId) return;
    setTabs(
      (prev) => switchSessionInTab(prev, activeTabId, focusedId, next) ?? prev,
    );
    setComposerFocused(true);
    const linkedUpdate = linkedSessionUpdatesRef.current.get(next);
    if (linkedUpdate) revealLinkedSessionUpdate(next, linkedUpdate);
  });
}

export type WorkspaceIsland = Pick<
  FleetOptions,
  "unseenFinishedIds" | "interruptedIds" | "deferrals"
> &
  Parameters<typeof useIsland>[2] & {
    fleetSessions: readonly Session[];
  };

/** Keeps the island showing what the Fleet lists, and answers from it. */
export function useWorkspaceIsland({
  fleetSessions,
  unseenFinishedIds,
  interruptedIds,
  deferrals,
  open,
  approval,
  question,
}: WorkspaceIsland): void {
  const fleet = useMemo(
    () => ({ unseenFinishedIds, interruptedIds, deferrals }),
    [unseenFinishedIds, interruptedIds, deferrals],
  );
  useIsland(fleetSessions, fleet, { open, approval, question });
}
