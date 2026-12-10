import type { ReactNode } from "react";
import type { ChatsRailProps } from "../ChatsRailSection";
import type { RailAlertCounts } from "../RailAlert";
import type { ChatIndicator } from "../RailAction";
import type { IrgatRailProps } from "../IrgatRailSection";
import type { WorktreeFocus } from "../../../features/source-control/model/worktreeFocus";
import type { SidebarTabId } from "../../../features/settings/model/appearance";
import type { GitFileDiffKind, GitHistoryCommit } from "../../../platform/tauri/fs";
import type { OpenFileFn } from "../../../features/search/model/search";
import type { PaneEdge } from "../../../features/workspace/model/layout";
import type { HarnessId, LinkedWorkItem } from "../../../features/sessions/model/session";
import type { LiveAgent } from "../../../features/sessions/model/liveAgents";
import type { SessionSummary } from "../../../features/sessions/data/sessionStore";
import type { SessionReminder } from "../../../features/sessions/model/sessionReminders";
import type { SettingsSectionId } from "../../../features/settings/model/settings";
import type { RecentProject } from "../../../features/projects/model/recents";
import type { InstalledUpdate } from "../../model/updateNotice";

type SidebarTab = SidebarTabId;

export type SidebarProps = {
  cwd: string;
  /** Working copy for Changes / explorer git. Falls back to `cwd`. */
  gitCwd?: string;
  /** Branch identity shown for a worktree whose folder has a temporary name. */
  explorerRootLabel?: string;
  /** Open tabs per worktree path key, for the worktree switcher. */
  worktreeTabStats?: ReadonlyMap<string, { tabs: number; busy: boolean }>;
  onSelectWorkspace?: (focus?: WorktreeFocus) => void;
  workspaceSwitchPending?: boolean;
  workspaceSwitchError?: string;
  open: boolean;
  sessions: SessionSummary[];
  busySessionIds: Set<string>;
  approvalSessionIds: Set<string>;
  /** Chats whose agent went away mid-turn and can be resumed. */
  interruptedSessionIds?: Set<string>;
  activeSessionId?: string;
  /** Open tabs, including blank ones not yet in history. */
  openSessions?: readonly SessionSummary[];
  status: "idle" | "error";
  /** First listing for this project has not arrived yet. */
  pending: boolean;
  onSelectSession: (sessionId: string) => void;
  onSelectRemoteSession?: (project: string, sessionId: string) => void;
  onRemoteSessionDeleted?: (sessionId: string) => void;
  onSessionNavigationOrder?: (ids: readonly string[]) => void;
  onPrefetchSession?: (sessionId: string) => void;
  onPlaceSessionOnPane?: (
    sessionId: string,
    targetId: string,
    edge: PaneEdge,
  ) => void;
  onRenameSession?: (sessionId: string, title: string) => void;
  onArchiveSession?: (sessionId: string, archived: boolean) => void;
  onArchiveSessions?: (
    sessionIds: readonly string[],
    archived: boolean,
  ) => void;
  onPinSession?: (sessionId: string, pinned: boolean) => void;
  onPinSessions?: (sessionIds: readonly string[], pinned: boolean) => void;
  onSetSessionLinkedWorkItem?: (
    sessionId: string,
    item: LinkedWorkItem | undefined,
  ) => void;
  reminders?: readonly SessionReminder[];
  onSetReminders?: (sessionIds: readonly string[], dueAt: number) => void;
  onCancelReminders?: (sessionIds: readonly string[]) => void;
  onDeleteSession?: (sessionId: string) => void;
  onDeleteSessions?: (sessionIds: readonly string[]) => void;
  onOpenFile: OpenFileFn;
  onOpenTerminal?: (cwd: string) => void;
  onFileMoved?: (from: string, to: string) => void;
  onFileDeleted?: (path: string) => void;
  tab: SidebarTab;
  onTabChange: (tab: SidebarTab) => void;
  filesSearchOpen: boolean;
  onFilesSearchOpenChange: (open: boolean) => void;
  onOpenFilesSearch?: () => void;
  searchFocusToken?: number;
  canGoBack?: boolean;
  canGoForward?: boolean;
  onGoBack?: () => void;
  onGoForward?: () => void;
  onOpenDiff?: (path: string, kind?: GitFileDiffKind, pin?: boolean) => void;
  onOpenAllChanges?: (kind: GitFileDiffKind) => void;
  onOpenCommit?: (commit: GitHistoryCommit, pin?: boolean) => void;
  selectedDiffPath?: string;
  selectedDiffKind?: GitFileDiffKind;
  selectedCommitSha?: string;
  textHarness?: HarnessId;
  recents?: RecentProject[];
  busyProjectPaths?: Iterable<string>;
  /** Sessions waiting on the user or unread, per project (`pathKey`). */
  projectAlerts?: ReadonlyMap<string, RailAlertCounts>;
  liveAgents?: LiveAgent[];
  onSelectAgent?: (sessionId: string) => void;
  onSelectProject?: (path: string) => void;
  onOpenProject?: () => void;
  onRemoveProject?: (path: string, options: { purgeData: boolean }) => void;
  onNew?: () => string | void;
  onNewTerminal?: () => void;
  onSearch?: () => void;
  onOpenInbox?: () => void;
  onOpenInboxItem?: (item: LinkedWorkItem, sessionId: string) => void;
  onOpenNotes?: () => void;
  onOpenAutomations?: () => void;
  onOpenKanban?: () => void;
  fleetPanel?: ReactNode;
  onOpenFleet?: () => void;
  onOpenMail?: () => void;
  onOpenIdeas?: () => void;
  onOpenFeed?: () => void;
  /** Opens the project-free Chat view; works with no project open. */
  onOpenChat?: () => void;
  chatActive?: boolean;
  chatIndicator?: ChatIndicator;
  chatShortcut?: string;
  chats?: ChatsRailProps;
  /** Opens the session's board card, filing one first when it has none. */
  onSessionBoard?: (sessionId: string) => void | Promise<void>;
  /** Shows the session next to the open one, in its own pane. */
  onOpenSessionBeside?: (sessionId: string) => void;
  /** Sessions that already have a card on some board. */
  boardSessionIds?: ReadonlySet<string>;
  onGoToFile?: () => void;
  searchActive?: boolean;
  inboxActive?: boolean;
  notesActive?: boolean;
  automationsActive?: boolean;
  kanbanActive?: boolean;
  fleetActive?: boolean;
  mailActive?: boolean;
  /** Unread mail, shown beside the Mail button and on the rail. */
  mailUnreadCount?: number;
  ideasActive?: boolean;
  feedActive?: boolean;
  /** Sessions waiting on the user, shown as the Fleet badge. */
  fleetNeedsYou?: number;
  notesEnabled?: boolean;
  onToggleProjectRail?: () => void;
  projectRailOpen?: boolean;
  compactProjectRail?: boolean;
  titleBarAbove?: boolean;
  unseenFinishedIds?: Set<string>;
  inboxUnseen?: boolean;
  /** Linked GitHub work changed after the session last advanced. */
  linkedSessionUpdateIds?: ReadonlySet<string>;
  settingsOpen?: boolean;
  settingsSection?: SettingsSectionId;
  onOpenSettings?: () => void;
  onOpenNotificationSettings?: (projectPath?: string) => void;
  onSelectSettingsSection?: (section: SettingsSectionId) => void;
  onCloseSettings?: () => void;
  updateNotice?: InstalledUpdate | null;
  onOpenWhatsNew?: (version: string) => void;
  onDismissUpdate?: () => void;
  /** The Irgats on the rail; absent while Irgats are off. */
  irgats?: IrgatRailProps;
  /** A Irgat fills the main area, which has no project sidebar. */
  irgatViewActive?: boolean;
  /** Content of the Artifacts panel. */
  artifactsPanel?: ReactNode;
  artifactCount?: number;
  /**
   * Opens the Artifacts panel from the menu, leaving any full-page view.
   * `reveal` asks to pin the sidebar open; the compact drawer opens itself.
   */
  onOpenArtifacts?: (reveal: boolean) => void;
};
