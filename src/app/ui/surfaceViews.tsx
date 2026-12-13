import type { ComponentProps } from "react";
import { decideHabitApproval } from "../../features/irgats/model/habitApprovals";
import type { Session } from "../../features/sessions/model/session";
import type { SettingsSectionId } from "../../features/settings/model/settings";
import type { SettingsAnchor } from "../../features/settings/ui/SettingsView";
import {
  AutomationsView,
  FeedView,
  FleetView,
  IdeasView,
  InboxView,
  KanbanView,
  MailView,
  NotesView,
  RemindersView,
  SearchView,
} from "../lazySurfaces";

type SearchProps = ComponentProps<typeof SearchView>;
type InboxProps = ComponentProps<typeof InboxView>;
type NotesProps = ComponentProps<typeof NotesView>;
type AutomationsProps = ComponentProps<typeof AutomationsView>;
type KanbanProps = ComponentProps<typeof KanbanView>;
type FleetProps = ComponentProps<typeof FleetView>;
type FeedProps = ComponentProps<typeof FeedView>;
type MailProps = ComponentProps<typeof MailView>;
type IdeasProps = ComponentProps<typeof IdeasView>;

/** The workspace pages drawn both full-size and in a docked panel. */
export type SurfaceViewKind =
  | "search"
  | "inbox"
  | "notes"
  | "automations"
  | "kanban"
  | "fleet"
  | "feed"
  | "mail"
  | "ideas"
  | "reminders";

/** Everything a page needs from the workspace, the same wherever it is drawn. */
export type SurfaceViewDeps = {
  gitCwd: SearchProps["cwd"];
  sidebarCwd: InboxProps["cwd"];
  projectCwd: NotesProps["cwd"];
  boardCwd: KanbanProps["cwd"];
  recents: SearchProps["recents"];
  projectHistory: SearchProps["history"];
  sessions: Session[];
  searchViewFocusToken: SearchProps["focusToken"];
  onOpenFile: SearchProps["onOpenFile"];
  requestTranscriptJump: (sessionId: string, blockId: string, query?: string) => void;
  onSelectHistorySession: (sessionId: string) => unknown;
  onSelectProject: SearchProps["onOpenProject"];
  onStartInboxItem: InboxProps["onStart"];
  onAskInboxItem: InboxProps["onAsk"];
  onRestartInboxAsk: InboxProps["onAskRestart"];
  setInboxAskPortal: InboxProps["onAskMount"];
  inboxRelatedSessions: InboxProps["sessions"];
  repairSessions: InboxProps["repairSessions"];
  onRepairChecks: InboxProps["onRepairChecks"];
  onOpenInboxSession: InboxProps["onOpenSession"];
  onOpenInboxIntegrations: InboxProps["onOpenIntegrations"];
  noteChatTargets: NotesProps["chatTargets"];
  launchAutomation: (
    ...args: [...Parameters<NonNullable<AutomationsProps["onLaunch"]>>, boolean]
  ) => ReturnType<NonNullable<AutomationsProps["onLaunch"]>>;
  onOpenAutomationSession: AutomationsProps["onOpenSession"] &
    KanbanProps["onOpenSession"];
  kanbanFocus: KanbanProps["focusRequest"];
  freeChatDir: KanbanProps["chatBoard"];
  kanbanLiveSessions: KanbanProps["liveSessions"];
  promptableSessions: KanbanProps["traceSessions"];
  onApproval: KanbanProps["onApproval"] & FleetProps["onApproval"];
  onShowTerminal: KanbanProps["onOpenTerminal"];
  onStartCardSession: KanbanProps["onStartSession"];
  onSendToCardSession: KanbanProps["onSendToSession"];
  onAskMainIrgat: KanbanProps["onAskMainIrgat"];
  onRunCardWithIrgat: KanbanProps["onRunCardWithIrgat"];
  fleetSessions: FleetProps["sessions"];
  unseenFinishedIds: FleetProps["unseenFinishedIds"];
  interruptedSessionIds: FleetProps["interruptedSessionIds"];
  fleetActions: FleetProps["actions"];
  onOpenFleetSession: FleetProps["onOpenSession"];
  pipelineProjectPaths: FleetProps["projects"];
  openSettings: (section?: SettingsSectionId, anchor?: SettingsAnchor) => void;
  onOpenMailDraft: FleetProps["onOpenMailDraft"];
  onRetryAgent: FleetProps["onRetryAgent"];
  onNewGoalChat: FleetProps["onNewGoalChat"];
  onOpenGoalChanges: FleetProps["onOpenGoalChanges"];
  orchestrationRuns: FleetProps["orchestrationRuns"];
  onUsageLimitResume: (sessionId: string) => void;
  onResumeInterrupted: (sessionId: string) => void;
  onUsageLimitResumeAtReset: FleetProps["onResumeGoalAtReset"];
  fleetGoalFocus: FleetProps["focusGoalId"];
  onQuestionReply: FleetProps["onQuestionReply"];
  onQuestionInteraction: FleetProps["onQuestionInteraction"];
  habitApprovals: FleetProps["habitApprovals"];
  onFeedAskIrgat: FeedProps["onAskIrgat"];
  describeMailChat: MailProps["describeChat"];
  onLoadMailChat: MailProps["onLoadChat"];
  onAskMail: MailProps["onAsk"];
  onOpenMailChat: MailProps["onOpenSession"] & IdeasProps["onOpenSession"];
  mailOpenTarget: MailProps["openTarget"];
  onResearchIdea: IdeasProps["onResearchIdea"];
};

/**
 * Where a page is drawn: full-size beside the rail, or in a docked panel,
 * which closes from its own header and leaves `compactRail` and the sidebar
 * toggle unset.
 */
export type SurfaceViewFrame = {
  besideRail: boolean;
  docked?: true;
  compactRail?: boolean;
  onToggleSidebar?: () => void;
  onClose: () => void;
};

/** Answers a habit approval from Fleet, logging a failure instead of throwing. */
export function answerHabitApproval(
  entry: { irgatId: string; habit: { id: string } },
  decision: Parameters<typeof decideHabitApproval>[2],
) {
  void decideHabitApproval(entry.irgatId, entry.habit.id, decision).catch(
    (error) => console.warn("Could not answer the habit", error),
  );
}

/** Draws one workspace page; a plain function so the element tree is unchanged. */
export function renderSurfaceView(
  kind: SurfaceViewKind,
  deps: SurfaceViewDeps,
  frame: SurfaceViewFrame,
) {
  const { besideRail, docked, compactRail, onToggleSidebar, onClose } = frame;
  switch (kind) {
    case "search":
      return (
        <SearchView
          open
          cwd={deps.gitCwd}
          recents={deps.recents}
          history={deps.projectHistory}
          sessions={deps.sessions.filter((session) => !session.inboxAsk)}
          focusToken={deps.searchViewFocusToken}
          besideRail={besideRail}
          compactRail={compactRail}
          onClose={onClose}
          onToggleSidebar={onToggleSidebar}
          onOpenFile={deps.onOpenFile}
          onOpenSession={(sessionId, blockId, query) => {
            if (blockId) deps.requestTranscriptJump(sessionId, blockId, query);
            void deps.onSelectHistorySession(sessionId);
          }}
          onOpenProject={deps.onSelectProject}
        />
      );
    case "inbox":
      return (
        <InboxView
          cwd={deps.sidebarCwd}
          recents={deps.recents}
          besideRail={besideRail}
          compactRail={compactRail}
          onClose={onClose}
          onToggleSidebar={onToggleSidebar}
          onStart={deps.onStartInboxItem}
          onAsk={deps.onAskInboxItem}
          onAskRestart={deps.onRestartInboxAsk}
          onAskMount={deps.setInboxAskPortal}
          sessions={deps.inboxRelatedSessions}
          repairSessions={deps.repairSessions}
          onRepairChecks={deps.onRepairChecks}
          onOpenSession={deps.onOpenInboxSession}
          onOpenIntegrations={deps.onOpenInboxIntegrations}
        />
      );
    case "notes":
      return (
        <NotesView
          besideRail={besideRail}
          docked={docked}
          compactRail={compactRail}
          cwd={deps.projectCwd}
          chatTargets={deps.noteChatTargets}
          recents={deps.recents}
          onClose={onClose}
          onToggleSidebar={onToggleSidebar}
        />
      );
    case "automations":
      return (
        <AutomationsView
          besideRail={besideRail}
          compactRail={compactRail}
          cwd={deps.projectCwd}
          recents={deps.recents}
          onClose={onClose}
          onToggleSidebar={onToggleSidebar}
          onLaunch={(automation, run) => deps.launchAutomation(automation, run, true)}
          onOpenSession={deps.onOpenAutomationSession}
        />
      );
    case "kanban":
      return (
        <KanbanView
          besideRail={besideRail}
          docked={docked}
          compactRail={compactRail}
          cwd={deps.boardCwd}
          recents={deps.recents}
          focusRequest={deps.kanbanFocus}
          chatBoard={deps.freeChatDir}
          liveSessions={deps.kanbanLiveSessions}
          traceSessions={deps.promptableSessions}
          onApproval={deps.onApproval}
          onOpenTerminal={deps.onShowTerminal}
          onStartSession={deps.onStartCardSession}
          onOpenSession={deps.onOpenAutomationSession}
          onSendToSession={deps.onSendToCardSession}
          onAskMainIrgat={deps.onAskMainIrgat}
          onRunCardWithIrgat={deps.onRunCardWithIrgat}
          openOnAllProjects
          onClose={onClose}
          onToggleSidebar={onToggleSidebar}
        />
      );
    case "fleet":
      return (
        <FleetView
          sessions={deps.fleetSessions}
          unseenFinishedIds={deps.unseenFinishedIds}
          interruptedSessionIds={deps.interruptedSessionIds}
          actions={deps.fleetActions}
          besideRail={besideRail}
          compactRail={compactRail}
          onClose={onClose}
          onToggleSidebar={onToggleSidebar}
          onOpenSession={deps.onOpenFleetSession}
          projects={deps.pipelineProjectPaths}
          onOpenPipelineSettings={() => deps.openSettings("code-pipeline")}
          onOpenMailDraft={deps.onOpenMailDraft}
          onRetryAgent={deps.onRetryAgent}
          onNewGoalChat={deps.onNewGoalChat}
          onOpenGoalChanges={deps.onOpenGoalChanges}
          orchestrationRuns={deps.orchestrationRuns}
          onResumeGoalSession={(sessionId, cause) =>
            cause === "limit"
              ? deps.onUsageLimitResume(sessionId)
              : deps.onResumeInterrupted(sessionId)
          }
          onResumeGoalAtReset={deps.onUsageLimitResumeAtReset}
          focusGoalId={deps.fleetGoalFocus}
          onApproval={deps.onApproval}
          onQuestionReply={deps.onQuestionReply}
          onQuestionInteraction={deps.onQuestionInteraction}
          habitApprovals={deps.habitApprovals}
          onHabitApproval={answerHabitApproval}
        />
      );
    case "feed":
      return (
        <FeedView
          besideRail={besideRail}
          docked={docked}
          compactRail={compactRail}
          onClose={onClose}
          onToggleSidebar={onToggleSidebar}
          onAskIrgat={deps.onFeedAskIrgat}
        />
      );
    case "mail":
      return (
        <MailView
          besideRail={besideRail}
          compactRail={compactRail}
          describeChat={deps.describeMailChat}
          onLoadChat={deps.onLoadMailChat}
          onAsk={deps.onAskMail}
          onOpenSession={deps.onOpenMailChat}
          openTarget={deps.mailOpenTarget}
          onClose={onClose}
          onToggleSidebar={onToggleSidebar}
        />
      );
    case "ideas":
      return (
        <IdeasView
          besideRail={besideRail}
          docked={docked}
          compactRail={compactRail}
          recents={deps.recents}
          onOpenSettings={() =>
            deps.openSettings("semantic-search", "semantic-search-service")
          }
          onResearchIdea={deps.onResearchIdea}
          onOpenSession={deps.onOpenMailChat}
          onClose={onClose}
          onToggleSidebar={onToggleSidebar}
        />
      );
    case "reminders":
      return (
        <RemindersView
          besideRail={besideRail}
          docked={docked}
          compactRail={compactRail}
          onOpenSession={deps.onOpenMailChat}
          onClose={onClose}
          onToggleSidebar={onToggleSidebar}
        />
      );
  }
}
