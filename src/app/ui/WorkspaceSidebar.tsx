import type { ComponentProps } from "react";
import type { useKanbanSessions } from "../../features/kanban/hooks/useKanbanSessions";
import type { useSessionReminders } from "../../features/notifications/hooks/useSessionReminders";
import type { Session } from "../../features/sessions/model/session";
import type { WorkspaceTab } from "../../features/workspace/model/layout";
import { MOD, SHIFT } from "../../platform/tauri/platform";
import { pickTextHarness } from "../../integrations/harness";
import {
  selectedChangeKind,
  selectedChangePath,
  selectedCommitSha,
} from "../controllers/workspaceLayoutController";
import type { useArtifactsPanel } from "../hooks/useArtifactsPanel";
import type { useDockedSurfaceRouting } from "../hooks/useDockedSurfaceRouting";
import type { useFreeChats } from "../hooks/useFreeChats";
import type { useSettingsNavigation } from "../hooks/useSettingsNavigation";
import type { useSidePanes } from "../hooks/useSidePanes";
import type { useWorkspaceNavigation } from "../hooks/useWorkspaceNavigation";
import { FleetView } from "../lazySurfaces";
import { Sidebar } from "../shell/Sidebar";
import { answerHabitApproval } from "./surfaceViews";

export const NEW_CHAT_SHORTCUT = `${MOD}${SHIFT}H`;

type SP = ComponentProps<typeof Sidebar>;
type FP = ComponentProps<typeof FleetView>;
type SurfaceRouting = ReturnType<typeof useDockedSurfaceRouting>;
type FreeChats = ReturnType<typeof useFreeChats>;
type SidePanes = ReturnType<typeof useSidePanes>;

export type WorkspaceSidebarProps = {
  sidebarCwd: SP["cwd"];
  gitCwd: SP["gitCwd"];
  worktreeTabStats: SP["worktreeTabStats"];
  onSelectWorkspace: SP["onSelectWorkspace"];
  explorerRootLabel: SP["explorerRootLabel"];
  sessionSidebarOpen: SP["open"];
  sidebarTab: SP["tab"];
  setSidebarTab: SP["onTabChange"];
  filesSearchOpen: SP["filesSearchOpen"];
  setFilesSearchOpen: SP["onFilesSearchOpenChange"];
  onFindInProject: SP["onOpenFilesSearch"];
  searchFocusToken: SP["searchFocusToken"];
  sidebarHistory: SP["sessions"];
  busySessionIds: SP["busySessionIds"];
  approvalSessionIds: SP["approvalSessionIds"];
  interruptedSessionIds: SP["interruptedSessionIds"];
  activeSessionId: SP["activeSessionId"];
  historyPending: SP["pending"];
  onSelectHistorySession: SP["onSelectSession"];
  onSelectRemoteSession: SP["onSelectRemoteSession"];
  onRemoteSessionDeleted: SP["onRemoteSessionDeleted"];
  onPrefetchHistorySession: SP["onPrefetchSession"];
  onSessionNavigationOrder: SP["onSessionNavigationOrder"];
  onPlaceSessionOnPane: SP["onPlaceSessionOnPane"];
  onRenameHistorySession: SP["onRenameSession"];
  onArchiveHistorySession: SP["onArchiveSession"];
  onArchiveHistorySessions: SP["onArchiveSessions"];
  onPinHistorySession: SP["onPinSession"];
  onPinHistorySessions: SP["onPinSessions"];
  onSetHistorySessionLinkedWorkItem: SP["onSetSessionLinkedWorkItem"];
  onDeleteHistorySession: SP["onDeleteSession"];
  onDeleteHistorySessions: SP["onDeleteSessions"];
  onOpenFile: SP["onOpenFile"];
  onOpenTerminal: SP["onOpenTerminal"];
  onFileMoved: SP["onFileMoved"];
  onFileDeleted: SP["onFileDeleted"];
  onRailBack: SP["onGoBack"];
  onRailForward: SP["onGoForward"];
  onOpenWorkingTreeDiff: SP["onOpenDiff"];
  onOpenAllChanges: SP["onOpenAllChanges"];
  onOpenCommit: SP["onOpenCommit"];
  recents: SP["recents"];
  busyProjectPaths: SP["busyProjectPaths"];
  projectAlerts: SP["projectAlerts"];
  liveAgents: SP["liveAgents"];
  onSelectLiveAgent: SP["onSelectAgent"];
  onSelectProject: SP["onSelectProject"];
  pickProject: SP["onOpenProject"];
  onRemoveProject: SP["onRemoveProject"];
  sidebarIrgats: SP["irgats"];
  irgatCovers: SP["irgatViewActive"];
  artifactsPanel: SP["artifactsPanel"];
  onOpenArtifacts: SP["onOpenArtifacts"];
  onNew: SP["onNew"];
  openProjectSessions: SP["openSessions"];
  onNewTerminal: SP["onNewTerminal"];
  onOpenLinkedWorkItem: SP["onOpenInboxItem"];
  fleetSessions: FP["sessions"];
  unseenFinishedIds: FP["unseenFinishedIds"] & SP["unseenFinishedIds"];
  fleetActions: FP["actions"];
  onLeaveFleet: FP["onClose"];
  onOpenFleetSession: FP["onOpenSession"];
  pipelineProjectPaths: FP["projects"];
  onOpenMailDraft: FP["onOpenMailDraft"];
  onApproval: FP["onApproval"];
  onQuestionReply: FP["onQuestionReply"];
  onQuestionInteraction: FP["onQuestionInteraction"];
  habitApprovals: FP["habitApprovals"];
  mailViewOpen: SP["mailActive"];
  ideasViewOpen: SP["ideasActive"];
  feedViewOpen: SP["feedActive"];
  chatViewOpen: SP["chatActive"];
  freeChatIndicator: SP["chatIndicator"];
  fleetNeedsYouCount: SP["fleetNeedsYou"];
  onSessionBoard: SP["onSessionBoard"];
  onOpenBeside: SidePanes["onOpenBeside"];
  onGoToFile: SP["onGoToFile"];
  searchViewOpen: SP["searchActive"];
  inboxViewOpen: SP["inboxActive"];
  notesViewOpen: SP["notesActive"];
  automationsViewOpen: SP["automationsActive"];
  kanbanViewOpen: SP["kanbanActive"];
  fleetViewOpen: SP["fleetActive"];
  notesEnabled: SP["notesEnabled"];
  projectRailOpen: SP["projectRailOpen"];
  compactProjectRail: SP["compactProjectRail"];
  compactTitleBar: SP["titleBarAbove"];
  onToggleProjectRail: SP["onToggleProjectRail"];
  inboxUnseen: SP["inboxUnseen"];
  mailUnreadCount: SP["mailUnreadCount"];
  linkedSessionUpdateIds: SP["linkedSessionUpdateIds"];
  settingsOpen: SP["settingsOpen"];
  settingsSection: SP["settingsSection"];
  onOpenSettings: SP["onOpenSettings"];
  onOpenNotificationSettings: SP["onOpenNotificationSettings"];
  onSelectSettingsSection: SP["onSelectSettingsSection"];
  onCloseSettings: SP["onCloseSettings"];
  updateNotice: SP["updateNotice"];
  onOpenWhatsNew: SP["onOpenWhatsNew"];
  onDismissUpdate: SP["onDismissUpdate"];
  workspaceNavigation: ReturnType<typeof useWorkspaceNavigation>;
  historyFailed: boolean;
  sessionReminders: ReturnType<typeof useSessionReminders>;
  irgatViewId: string | null;
  tabVisitNav: { canBack: boolean; canForward: boolean };
  chromeSurfaceOpen: boolean;
  activeTab: WorkspaceTab | undefined;
  active: Session | undefined;
  projectArtifacts: ReturnType<typeof useArtifactsPanel>["projectArtifacts"];
  openSurface: SurfaceRouting["openSurface"];
  onOpenChatInPanel: SurfaceRouting["onOpenChatInPanel"];
  openSettings: ReturnType<typeof useSettingsNavigation>["openSettings"];
  freeChatList: FreeChats["freeChatList"];
  freeChatId: string | undefined;
  onNewChat: FreeChats["onNewChat"];
  onRenameFreeChat: FreeChats["onRenameFreeChat"];
  onPinFreeChat: FreeChats["onPinFreeChat"];
  onDeleteFreeChat: FreeChats["onDeleteFreeChat"];
  onFreeChatBoard: FreeChats["onFreeChatBoard"];
  kanbanSessions: ReturnType<typeof useKanbanSessions>;
  openFreeChat: (id?: string) => void;
  sidePaneKey: SidePanes["sidePaneKey"];
};

/** The project sidebar beside the workspace, with Fleet's sidebar panel. */
export function WorkspaceSidebar(props: WorkspaceSidebarProps) {
  const {
    sidebarCwd, gitCwd, worktreeTabStats, onSelectWorkspace, explorerRootLabel,
    sessionSidebarOpen, sidebarTab, setSidebarTab, filesSearchOpen, setFilesSearchOpen,
    onFindInProject, searchFocusToken, sidebarHistory, busySessionIds, approvalSessionIds,
    interruptedSessionIds, activeSessionId, historyPending, onSelectHistorySession,
    onSelectRemoteSession, onRemoteSessionDeleted, onPrefetchHistorySession,
    onSessionNavigationOrder, onPlaceSessionOnPane, onRenameHistorySession,
    onArchiveHistorySession, onArchiveHistorySessions, onPinHistorySession, onPinHistorySessions,
    onSetHistorySessionLinkedWorkItem, onDeleteHistorySession, onDeleteHistorySessions,
    onOpenFile, onOpenTerminal, onFileMoved, onFileDeleted, onRailBack, onRailForward,
    onOpenWorkingTreeDiff, onOpenAllChanges, onOpenCommit, recents, busyProjectPaths,
    projectAlerts, liveAgents, onSelectLiveAgent, onSelectProject, pickProject, onRemoveProject,
    sidebarIrgats, irgatCovers, artifactsPanel, onOpenArtifacts, onNew, openProjectSessions,
    onNewTerminal, onOpenLinkedWorkItem, fleetSessions, unseenFinishedIds, fleetActions,
    onLeaveFleet, onOpenFleetSession, pipelineProjectPaths, onOpenMailDraft, onApproval,
    onQuestionReply, onQuestionInteraction, habitApprovals, mailViewOpen, ideasViewOpen,
    feedViewOpen, chatViewOpen, freeChatIndicator, fleetNeedsYouCount, onSessionBoard,
    onOpenBeside, onGoToFile, searchViewOpen, inboxViewOpen, notesViewOpen, automationsViewOpen,
    kanbanViewOpen, fleetViewOpen, notesEnabled, projectRailOpen, compactProjectRail,
    compactTitleBar, onToggleProjectRail, inboxUnseen, mailUnreadCount, linkedSessionUpdateIds,
    settingsOpen, settingsSection, onOpenSettings, onOpenNotificationSettings,
    onSelectSettingsSection, onCloseSettings, updateNotice, onOpenWhatsNew, onDismissUpdate,
    workspaceNavigation, historyFailed, sessionReminders, irgatViewId, tabVisitNav,
    chromeSurfaceOpen, activeTab, active, projectArtifacts, openSurface, onOpenChatInPanel,
    openSettings, freeChatList, freeChatId, onNewChat, onRenameFreeChat, onPinFreeChat,
    onDeleteFreeChat, onFreeChatBoard, kanbanSessions, openFreeChat, sidePaneKey,
  } = props;
  return (
    <Sidebar
      cwd={sidebarCwd}
      gitCwd={gitCwd}
      worktreeTabStats={worktreeTabStats}
      onSelectWorkspace={onSelectWorkspace}
      workspaceSwitchPending={
        workspaceNavigation.pending?.project === sidebarCwd
      }
      workspaceSwitchError={
        workspaceNavigation.error?.project === sidebarCwd
          ? workspaceNavigation.error.message
          : undefined
      }
      explorerRootLabel={explorerRootLabel}
      open={sessionSidebarOpen}
      tab={sidebarTab}
      onTabChange={setSidebarTab}
      filesSearchOpen={filesSearchOpen}
      onFilesSearchOpenChange={setFilesSearchOpen}
      onOpenFilesSearch={onFindInProject}
      searchFocusToken={searchFocusToken}
      sessions={sidebarHistory}
      busySessionIds={busySessionIds}
      approvalSessionIds={approvalSessionIds}
      interruptedSessionIds={interruptedSessionIds}
      activeSessionId={activeSessionId}
      status={historyFailed ? "error" : "idle"}
      pending={historyPending}
      onSelectSession={onSelectHistorySession}
      onSelectRemoteSession={onSelectRemoteSession}
      onRemoteSessionDeleted={onRemoteSessionDeleted}
      onPrefetchSession={onPrefetchHistorySession}
      onSessionNavigationOrder={onSessionNavigationOrder}
      onPlaceSessionOnPane={onPlaceSessionOnPane}
      onRenameSession={onRenameHistorySession}
      onArchiveSession={onArchiveHistorySession}
      onArchiveSessions={onArchiveHistorySessions}
      onPinSession={onPinHistorySession}
      onPinSessions={onPinHistorySessions}
      onSetSessionLinkedWorkItem={onSetHistorySessionLinkedWorkItem}
      reminders={sessionReminders.reminders}
      onSetReminders={sessionReminders.schedule}
      onCancelReminders={sessionReminders.cancel}
      onDeleteSession={onDeleteHistorySession}
      onDeleteSessions={onDeleteHistorySessions}
      onOpenFile={onOpenFile}
      onOpenTerminal={onOpenTerminal}
      onFileMoved={onFileMoved}
      onFileDeleted={onFileDeleted}
      canGoBack={!!irgatViewId || tabVisitNav.canBack || chromeSurfaceOpen}
      canGoForward={tabVisitNav.canForward}
      onGoBack={onRailBack}
      onGoForward={onRailForward}
      onOpenDiff={onOpenWorkingTreeDiff}
      onOpenAllChanges={onOpenAllChanges}
      onOpenCommit={onOpenCommit}
      selectedDiffPath={
        activeTab ? selectedChangePath(activeTab, gitCwd) : undefined
      }
      selectedDiffKind={
        activeTab ? selectedChangeKind(activeTab) : undefined
      }
      selectedCommitSha={
        activeTab ? selectedCommitSha(activeTab) : undefined
      }
      textHarness={pickTextHarness(active?.harness)}
      recents={recents}
      busyProjectPaths={busyProjectPaths}
      projectAlerts={projectAlerts}
      liveAgents={liveAgents}
      onSelectAgent={onSelectLiveAgent}
      onSelectProject={onSelectProject}
      onOpenProject={pickProject}
      onRemoveProject={onRemoveProject}
      irgats={sidebarIrgats}
      irgatViewActive={irgatCovers}
      artifactsPanel={artifactsPanel}
      artifactCount={projectArtifacts.artifacts.length}
      onOpenArtifacts={onOpenArtifacts}
      onNew={onNew}
      openSessions={openProjectSessions}
      onNewTerminal={onNewTerminal}
      onSearch={openSurface.search}
      onOpenInbox={openSurface.inbox}
      onOpenInboxItem={onOpenLinkedWorkItem}
      onOpenNotes={notesEnabled ? openSurface.notes : undefined}
      onOpenAutomations={openSurface.automations}
      onOpenKanban={openSurface.kanban}
      fleetPanel={
        <FleetView
          sidebar
          sessions={fleetSessions}
          unseenFinishedIds={unseenFinishedIds}
          interruptedSessionIds={interruptedSessionIds}
          actions={fleetActions}
          onClose={onLeaveFleet}
          onOpenSession={onOpenFleetSession}
          projects={pipelineProjectPaths}
          onOpenPipelineSettings={() => openSettings("code-pipeline")}
          onOpenMailDraft={onOpenMailDraft}
          onApproval={onApproval}
          onQuestionReply={onQuestionReply}
          onQuestionInteraction={onQuestionInteraction}
          habitApprovals={habitApprovals}
          onHabitApproval={answerHabitApproval}
        />
      }
      onOpenFleet={openSurface.fleet}
      onOpenMail={openSurface.mail}
      mailActive={mailViewOpen}
      onOpenIdeas={openSurface.ideas}
      ideasActive={ideasViewOpen}
      onOpenFeed={openSurface.feed}
      feedActive={feedViewOpen}
      onOpenChat={openSurface.chat}
      chatActive={chatViewOpen}
      chatIndicator={freeChatIndicator}
      chatShortcut={NEW_CHAT_SHORTCUT}
        chats={{
          rows: freeChatList,
          activeId: chatViewOpen ? freeChatId : undefined,
          boardIds: kanbanSessions.linkedIds,
          onSelect: openFreeChat,
          onNew: () => void onNewChat(),
          onRename: (id, title) => void onRenameFreeChat(id, title),
          onPin: (id, pinned) => void onPinFreeChat(id, pinned),
          onDelete: (id) => void onDeleteFreeChat(id),
          onBoard: (id) => void onFreeChatBoard(id),
          onOpenBeside: sidePaneKey
            ? (id) => void onOpenBeside(id)
            : undefined,
          onOpenInPanel: onOpenChatInPanel,
        }}
      fleetNeedsYou={fleetNeedsYouCount}
      onSessionBoard={onSessionBoard}
      onOpenSessionBeside={onOpenBeside}
      boardSessionIds={kanbanSessions.linkedIds}
      onGoToFile={onGoToFile}
      searchActive={searchViewOpen}
      inboxActive={inboxViewOpen}
      notesActive={notesViewOpen}
      automationsActive={automationsViewOpen}
      kanbanActive={kanbanViewOpen}
      fleetActive={fleetViewOpen}
      notesEnabled={notesEnabled}
      projectRailOpen={projectRailOpen}
      compactProjectRail={compactProjectRail}
      titleBarAbove={compactTitleBar}
      onToggleProjectRail={onToggleProjectRail}
      unseenFinishedIds={unseenFinishedIds}
      inboxUnseen={inboxUnseen}
      mailUnreadCount={mailUnreadCount}
      linkedSessionUpdateIds={linkedSessionUpdateIds}
      settingsOpen={settingsOpen}
      settingsSection={settingsSection}
      onOpenSettings={onOpenSettings}
      onOpenNotificationSettings={onOpenNotificationSettings}
      onSelectSettingsSection={onSelectSettingsSection}
      onCloseSettings={onCloseSettings}
      updateNotice={updateNotice}
      onOpenWhatsNew={onOpenWhatsNew}
      onDismissUpdate={onDismissUpdate}
    />
  );
}
