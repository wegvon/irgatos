import {
  respondSessionApproval,
  steerSessionTurn,
} from "../../features/local-engine/model/localEngineRouting";
import { isSilentAutoReview } from "../../features/code-pipeline/model/silentAutoReview";
import {
  type LocalEngineHarness,
  type LocalEngineUpdate,
  foldLocalEngineUpdates,
  localEngineTransport,
  mergeLocalEngineTurn,
  prepareLocalEngineResume,
  routesToLocalEngine,
} from "../../features/local-engine/model/localEngineTransport";
import {
  type LinkedWorkItemPanelState,
  currentWorkspace,
  filesInWorkspaceTabs,
  confirmDiscardUnsaved,
} from "./workspaceLayoutController";
import { message } from "@tauri-apps/plugin-dialog";
import {
  useEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  type WorkspaceTab,
  isFilesystemTab,
  leafIds,
  newTab,
  splitPane,
} from "../../features/workspace/model/layout";
import {
  type SubmissionAcceptance,
  submitAfterProjectSync,
} from "../model/submissionAcceptance";
import type { CiRepairRequest } from "../../features/inbox/model/ciRepair";
import {
  type ControlOutcome,
  orchestrator,
  shellPath,
} from "../../features/orchestration/model/orchestration";
import {
  type OrchestrationProposal,
  completeOrchestrationProposal,
  completeOrRepairOrchestrationProposal,
  orchestrationPlanningPrompt,
  orchestrationRepairPrompt,
  proposalBlock,
  withOrchestrationProposal,
} from "../../features/orchestration/model/orchestrationPlan";
import { homeDir, notifyGitChanged } from "../../platform/tauri/fs";
import { invalidateProjectFiles } from "../../features/files/model/fileIndex";
import {
  type HarnessEvent,
  appendUser,
  appendSteerUser,
  cancelHarnessTurn,
  canRewindHarnessLastTurn,
  canSteerHarness,
  rewindHarnessLastTurn,
  forgetHarnessSession,
  generateHarnessTitle,
  generateHarnessBranchName,
  migrateIrgatxSession,
  isLiveHarness,
  promoteLastAssistantToPlan,
  sendHarnessTurn,
  stopHarnessSession,
  stopStreaming,
  pickTextHarness,
  runHarnessTextPrompt,
  type ApprovalDecision,
  bindHarnessSession,
  applyHarnessEvent,
  canCompactHarnessContext,
  compactHarnessContext,
  attachHarnessTurn,
  canForkHarnessSession,
  forkHarnessSession,
} from "../../integrations/harness";
import {
  planComposerSwitch,
  type HandoffComposerCard,
  appendPreparingHandoff,
  chooseHandoffBrief,
  completeHandoff,
  consumeHandoff,
  handoffTurnCard,
  isPreparingHandoff,
  pendingHandoff,
  pendingComposerSwitch,
  shouldAskOutgoingAgent,
  userMessagesAfterHandoff,
  wrapHandoffPrompt,
  sessionChildHarnesses,
  buildDeterministicHandoff,
} from "../../features/sessions/model/handoff";
import { isEditTool } from "../../integrations/harness/core/preview";
import {
  captureSessionCheckpoint,
  notifyReviewChanged,
  prepareSessionCheckpoint,
  beginSessionTurn,
  finishSessionTurn,
  flushSessionCheckpoint,
} from "../../features/sessions/model/checkpoint";
import { notifyDirsChanged } from "../../features/files/model/fileTree";
import {
  invalidateWatchedFiles,
  nudgeWatchedFiles,
} from "../../features/files/model/fileWatch";
import {
  mergeModelSettings,
  resolveModel,
  saveRecentModelChoice,
  nativeModelId,
  preferredModelSettings,
  saveLastModelSettings,
} from "../../features/sessions/model/models";
import {
  resolveWorkspacePath,
  isEqualOrInside,
  pathKey,
  projectName,
} from "../../shared/lib/paths";
import {
  HARNESS_LABEL,
  formatSessionTitle,
  sessionDisplayTitle,
  type Attachment,
  type Block,
  type ComposerTurnOptions,
  type HarnessId,
  type PlanBuildTarget,
  type PlanStatus,
  type SecondOpinionMeta,
  type Session,
  canReplaceSessionTitle,
  sessionWorkCwd,
  titleFromPrompt,
  type QueuedMessage,
  HARNESS_TITLE,
  type BtwThread,
  newSession,
  type LinkedWorkItem,
  newDefaultSession,
  sessionDraftBlock,
} from "../../features/sessions/model/session";
import {
  holdAccountId,
  usageLimitRegistry,
} from "../../features/quotas/model/usageLimitStore";
import {
  queueHold,
  automationHoldId,
} from "../../features/quotas/model/usageLimitRegistry";
import { dropContextWindow } from "../../features/sessions/model/contextUsage";
import {
  noteCardMeta,
  type NoteComposerCard,
  composeNoteMessage,
} from "../../features/notes";
import {
  type FollowUpBehavior,
  loadFollowUpBehavior,
} from "../../features/settings/model/settings";
import {
  activeTurnSnapshotDue,
  persistDelay,
} from "../../features/sessions/model/persistSchedule";
import {
  persistFingerprint,
  replaceInFlightSessions,
  shouldPersistSession,
  upsertSession,
  type SessionSummary,
  flushSessionWrites,
  deleteSession,
  wholeSessionBlocks,
  setSessionLinkedWorkItem,
} from "../../features/sessions/data/sessionStore";
import {
  inFlightRefs,
  inFlightSnapshotKey,
  shouldWriteInFlightSnapshot,
  CONTINUE_PROMPT,
} from "../../features/sessions/model/inFlight";
import { VOICE_MODE_CONTEXT } from "../../features/voice/model/spokenReply";
import { followThroughNudge } from "../../features/irgats/model/irgatFollowThrough";
import {
  lastTurnMetrics,
  recordUsage,
  turnWeight,
} from "../../features/quotas/model/irgatUsageShare";
import {
  outsideActionsContextFor,
  outsideActionsIn,
  recordOutsideActions,
} from "../../features/irgats/model/outsideActions";
import { appWindowTokens } from "../../features/sessions/model/appWindows";
import {
  browserPageContext,
  browserToolsContext,
  claimBrowserPage,
  claimBrowserToolsHint,
  PAGE_EXCERPT_CHARS,
} from "../../features/browser/model/browserAgent";
import { browserPageExcerpt } from "../../platform/tauri/browser";
import {
  acknowledgeIrgatMessage,
  enqueueIrgatMessage,
  typedMessageWaits,
  queueStatusAfterStop,
} from "../../features/irgats/model/irgatMessaging";
import { takeIrgatReport } from "../../features/irgats/model/irgatSessionCompletion";
import { irgatMessagePrompt } from "../../features/irgats/model/irgatDirectMessages";
import { useWorkspaceNavigation } from "../hooks/useWorkspaceNavigation";
import { HarnessEventQueue } from "../model/harnessFlush";
import { invoke } from "@tauri-apps/api/core";
import {
  claimCodeSearchHint,
  codeSearchContext,
} from "../../features/settings/model/semanticSearch";
import { discoverOrchestrationSettings } from "../../features/orchestration/model/orchestrationCatalog";
import { flushSync } from "react-dom";
import {
  createWorktree,
  namedWorktreeBranch,
  renameWorktreeBranch,
  temporaryWorktreeBranchName,
  listWorktrees,
  worktreeSessionIds,
  detachSessionWorktree,
  removeWorktree,
} from "../../features/source-control/model/worktrees";
import {
  claimSecretsHint,
  secretsContext,
} from "../../features/secrets/model/secrets";
import { waitingOnUserContext } from "../../features/voice/model/waitingDesk";
import {
  displayAttachments,
  prepareAttachments,
} from "../../features/sessions/model/attachments";
import { requestOutgoingHandoff } from "../../features/sessions/model/handoffTurn";
import { saveHandoffTranscript } from "../../features/sessions/data/handoffTranscriptFile";
import { sessionEditPaths } from "../../features/sessions/model/checkpointEdits";
import {
  createEditedResendAttempt,
  createEditedResendCoordinator,
} from "../../features/sessions/model/editLastTurn";
import {
  buildPlanPrompt,
  isProviderFailureText,
  planTurnKey,
  planTurnPrompt,
} from "../../features/sessions/model/plan";
import { synchronizeProjectLocation } from "../../features/projects/model/projectLocation";
import {
  looksLikeProject,
  type RecentProject,
  rememberProject,
  sameProjectPath,
  normalizeProjectPath,
} from "../../features/projects/model/recents";
import {
  planGoalContext,
  recordGoalContext,
} from "../../features/goals/model/goalContext";
import { shouldGenerateSessionTitle } from "../../features/sessions/model/sessionTitle";
import { siblingThreadsContext } from "../../features/irgats/model/irgatThreads";
import {
  providerAccountExists,
  providerAccountLabel,
  selectedProviderAccountId,
  supportsProviderAccounts,
  DEFAULT_PROVIDER_ACCOUNT_ID,
  type ProviderAccountProvider,
} from "../../features/providers/model/providerAccounts";
import {
  canSteerQueuedHead,
  keepUnsentMessage,
  dequeueQueuedMessage,
  queuedMessageForSubmit,
  retryUnsentMessages,
  canDispatchQueuedHead,
} from "../../features/sessions/model/messageQueue";
import {
  deliverQueuedFollowUp,
  steerFollowUp,
} from "../../features/sessions/model/queuedFollowUp";
import { syncDockBadge } from "../../features/notifications/model/dockBadge";
import {
  completionGateStatus,
  createCompletionGateController,
  gateAppliesToTurn,
  loadProjectGate,
  loadSessionGate,
  resolveCompletionGate,
} from "../../features/sessions/model/completionGate";
import {
  autoReviewAppliesToTurn,
  type AutoReviewController,
} from "../../features/code-pipeline/model/autoReview";
import { announceSessionFinished } from "../../features/notifications/model/notifications";
import { preparePrompt } from "../../features/sessions/model/promptPreparation";
import {
  adhdEnabledFor,
  applyAdhdCommand,
  parseAdhdCommand,
  planAdhdContext,
  recordAdhdContext,
} from "../../features/adhd/model/adhdMode";
import {
  applyPonytailCommand,
  parsePonytailCommand,
  planPonytailContext,
  ponytailAppliesToSession,
  ponytailEnabledFor,
  ponytailLevelFor,
  recordPonytailContext,
} from "../../features/ponytail/model/ponytailMode";
import {
  planStandingPrompt,
  recordStandingPrompt,
} from "../../features/sessions/model/standingPrompt";
import {
  consumeOperatorCommand,
  operatorEnabledInThread,
} from "../../features/sessions/model/operatorCommand";
import {
  findIrgat,
  isIrgatSession,
  listIrgats,
  irgatForSession,
  irgatLook,
  irgatMailAccess,
  updateIrgat,
} from "../../features/irgats/model/irgat";
import {
  loadIrgatFiles,
  IRGAT_PROMPT_VERSION,
  planAgentContext,
  irgatContext,
  irgatTurn,
  recordAgentContext,
  editIrgatFile,
} from "../../features/irgats/model/irgatFiles";
import {
  ingestIrgatTurn,
  recallForIrgatTurn,
} from "../../features/irgats/model/memoryBear";
import {
  groupMemoryConversation,
  groupSeatOf,
} from "../../features/irgats/model/irgatGroupSeats";
import { placeGroupTurnContext } from "../../features/irgats/model/irgatGroupContext";
import { contextRatio } from "../../features/sessions/model/contextUsage";
import {
  claimMacToolsHint,
  installedMacTools,
  macToolsContext,
} from "../../features/macTools/model/macTools";
import {
  habitPostsContext,
  hiddenRunIrgat,
  isHiddenRun,
  unseenHabitPosts,
  takeRelayedApproval,
} from "../../features/irgats/model/irgatHabits";
import {
  liveTurnsContext,
  unseenLiveTurns,
} from "../../features/voice/live/liveTranscript";
import {
  loadIrgatRotation,
  planRotation,
  restartRotation,
  rotationReason,
  saveIrgatRotation,
} from "../../features/irgats/model/irgatRotation";
import { isNativeCommandPrompt } from "../../features/skills/model/skills";
import {
  SECOND_OPINION_TITLE,
  harnessForTurn,
} from "../../features/sessions/model/secondOpinion";
import {
  remoteSessionActions,
  submitWhenRemoteReady,
} from "../../features/connections/model/remoteSessionActions";
import { remoteProjectFor } from "../../features/connections/model/remoteProjects";
import {
  inboxAskPrompt,
  inboxAskKey,
} from "../../features/inbox/model/inboxAsk";
import {
  mailContext,
  markMailHintSent,
  peekMailHint,
  setSessionMailAccess,
} from "../../features/mail/model/mail";
import { bindIrgatSessionScope } from "../../features/irgats/model/irgatScope";
import { mainIrgatId } from "../../features/irgats/model/mainIrgat";
import {
  resolveLinkedWorkItem,
  linkedWorkItemFromAutomationEvent,
  linkedWorkItemFromInboxItem,
} from "../../features/sessions/model/sessionWorkItem";
import { isFreeChatSession } from "../../features/freechat/model/freeChat";
import { releaseOrchestrationWorker } from "../../features/orchestration/model/orchestrationWorkspace";
import type { SessionDeleteChoice } from "../../features/sessions/ui/DeleteSessionDialog";
import { confirmCloseTerminals } from "../../features/terminal/model/terminalClose";
import { createSessionRemover } from "../../features/sessions/model/sessionRemoval";
import { rememberLoadedSession } from "../../features/sessions/data/sessionCache";
import {
  mergeHistorySummary,
  summaryFromSession,
} from "../../features/sessions/data/sessionHistory";
import { forgetConversations } from "../../features/projects/model/lastConversation";
import {
  applyBtwHarnessEvent,
  buildBtwPrompt,
  sealBtwResponseBlocks,
  supportsBtwHarness,
  btwTurnHarness,
} from "../../features/sessions/model/btw";
import { submitWithSettlement } from "../model/managedSubmission";
import type { SidebarTabId } from "../../features/settings/model/appearance";
import {
  loadSessionFolders,
  placeSessionInFolder,
  saveSessionFolders,
} from "../../features/sessions/model/sessionFolders";
import {
  startAutomationRun,
  updateAutomationRun,
  type Automation,
  type AutomationRun,
} from "../../features/automations/model/automations";
import { previousConversation } from "../../features/automations/model/automationReuse";
import {
  type RemoteRunning,
  answerRemoteRunning,
  remoteRunningTarget,
} from "../../features/connections/model/remoteRunningSessions";
import { memoryDate } from "../../features/irgats/model/irgatMemory";
import { approveProjectAccess } from "../../features/irgats/model/irgatProjectAccess";
import {
  approveIrgatProposal,
  irgatProposalOutcome,
  withLearnedRule,
} from "../../features/irgats/model/irgatProposal";
import { bindResumedSessions } from "../model/appLifecycle";
import { acceptQuickLaunch } from "../model/quickLaunchSession";
import type { AppSessionPlacement } from "../../features/agent-app/model/agentApp";
import type { QuickLaunch } from "../../features/quick-composer/model/quickComposer";
import { updateSessionState } from "../model/sessionState";
import {
  createIrgatChildSession,
  migratedIrgatCwd,
  movedIrgatSession,
  resetIrgatSession,
  syncIrgatChildRemoval,
} from "../../features/irgats/model/irgatWorkspace";
import {
  irgatContextScope,
  owningIrgatId,
} from "../../features/irgats/model/irgatContextScope";
import { irgatToolsAccess } from "../../features/irgats/model/mainIrgat";
import {
  githubWorkItemThread,
  type InboxItem,
} from "../../features/inbox/model/githubTasks";
import {
  completeLinkedWorkItemUpdateCard,
  failLinkedWorkItemUpdateCard,
  pendingLinkedWorkItemUpdateCard,
  type LinkedWorkItemUpdateCard,
} from "../../features/inbox/model/linkedWorkItemActivity";
import type { LinkedSessionUpdate } from "../../features/inbox/model/linkedSessionUpdates";
import { inboxTrackerDescription } from "../../features/inbox/model/inboxContext";
import {
  gitlabWorkItemDetails,
  peekGitlabWorkItemDetails,
} from "../../features/inbox/model/gitlab";
import {
  azureDevOpsWorkItemDetails,
  peekAzureDevOpsWorkItemDetails,
} from "../../features/inbox/model/azureDevOps";
import { prepareTakeover } from "../../features/sessions/model/keptTurns";
import { resumeIrgatUsageLimit } from "../../features/irgats/model/irgatUsageLimit";
import { resumeUsageLimitedSession } from "../../features/sessions/model/usageLimit";
import {
  canForkSession,
  forkedSession,
  planFork,
} from "../../features/sessions/model/forkSession";
import { trackCiRepair } from "../../features/inbox/model/ciRepairTracking";

export type SubmitOptions = ComposerTurnOptions & {
  ciRepair?: CiRepairRequest;
  /** Saved alongside the user turn; does not replace the submitted prompt. */
  ciContext?: string;
  secondOpinion?: SecondOpinionMeta;
  followUpBehavior?: FollowUpBehavior;
  noteCard?: NoteComposerCard;
  handoffCard?: HandoffComposerCard;
  queuedMessageId?: string;
  planBlockId?: string;
  buildTarget?: PlanBuildTarget;
  managed?: boolean;
  orchestrationRetry?: OrchestrationProposal;
  appRequestId?: string;
  /** App-written continuation after a user approves project access. */
  internal?: boolean;
  irgatSessionCompletion?: Block["irgatSessionCompletion"];
  /** Another Irgat sent this message with app irgats.send. */
  fromIrgat?: Block["fromIrgat"];
  /** An automatic retry after the Completion Gate's validator failed. */
  completionGateBounce?: boolean;
  /** An automatic patch turn requested by per-chat Auto Review. */
  autoReviewBounce?: boolean;
  onSettled?: (outcome: ControlOutcome) => void;
  /** Generate a fresh title even when this is not the session's first turn. */
  refreshTitle?: boolean;
  /** Transcript recap for an interrupted chat whose thread is gone. */
  resumeContext?: string;
  /** Internal guard for the retry after resolving a renamed project. */
  projectLocationReady?: boolean;
};

export type Submit = (
  sessionId: string,
  text: string,
  attachments?: Attachment[],
  options?: SubmitOptions,
) => SubmissionAcceptance;

export function sessionProviderHold(session: Session) {
  return usageLimitRegistry.get(
    session.harness,
    holdAccountId(session.harness, session.providerAccountId, session.cwd),
  );
}

/** Its queued prompts wait for the reset, unless the user ran them anyway. */
export function providerOnHold(session: Session): boolean {
  return !!queueHold(sessionProviderHold(session), session.queueHoldOverride);
}

export function withPlanStatus(
  session: Session,
  blockId: string,
  status: PlanStatus,
): Session {
  return {
    ...session,
    blocks: session.blocks.map((block) =>
      block.id === blockId && block.role === "plan"
        ? {
            ...block,
            plan: { ...(block.plan ?? { status: "ready" }), status },
          }
        : block,
    ),
  };
}

export function lastAssistantTextInTurn(session: Session): string {
  for (let index = session.blocks.length - 1; index >= 0; index -= 1) {
    const block = session.blocks[index];
    if (session.queuedMessages?.some((message) => message.blockId === block.id))
      continue;
    if (block.role === "user") return "";
    if (block.role === "assistant" && block.text.trim()) return block.text;
  }
  return "";
}

export function setsEqual<T>(a: Set<T>, b: Set<T>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

export function userTurnCards(
  noteCard: NoteComposerCard | undefined,
  secondOpinion?: SecondOpinionMeta,
) {
  if (!noteCard && !secondOpinion) return undefined;
  return {
    ...(secondOpinion ? { secondOpinion } : {}),
    ...(noteCard ? { noteCard: noteCardMeta(noteCard) } : {}),
  };
}

export function withHarnessChoice(
  session: Session,
  harness: HarnessId,
  model: string,
  modelSettings: Record<string, string>,
): Session {
  return {
    ...session,
    harness,
    model,
    modelSettings,
    title:
      session.blocks.length === 0
        ? HARNESS_LABEL[harness]
        : formatSessionTitle(
            harness,
            sessionDisplayTitle(session.title, session.harness),
          ),
    ...(session.model === model
      ? {}
      : { context: dropContextWindow(session.context) }),
    ...(session.harness === harness
      ? {}
      : { providerSessionId: undefined, providerAccountId: undefined }),
  };
}

export function withPlanBuildTarget(
  session: Session,
  target: PlanBuildTarget,
): Session {
  const resolved = resolveModel(target.harness, target.model);
  const modelSettings = mergeModelSettings(resolved, target.modelSettings);
  const plan = planComposerSwitch(session, target.harness);
  const next = withHarnessChoice(
    session,
    target.harness,
    resolved.id,
    modelSettings,
  );

  if (plan.kind === "arm") {
    return { ...next, pendingSwitch: plan.pending };
  }
  if (plan.kind === "revert") {
    return {
      ...next,
      pendingSwitch: undefined,
      ...(plan.restoreProviderSessionId
        ? { providerSessionId: plan.restoreProviderSessionId }
        : { providerSessionId: undefined }),
      ...(plan.restoreProviderAccountId
        ? { providerAccountId: plan.restoreProviderAccountId }
        : { providerAccountId: undefined }),
    };
  }
  if (plan.kind === "empty") {
    return { ...next, pendingSwitch: undefined };
  }
  return next;
}

export function lastUserBlockId(session: Session): string | undefined {
  for (let i = session.blocks.length - 1; i >= 0; i--) {
    if (session.blocks[i]?.role === "user") return session.blocks[i]?.id;
  }
  return undefined;
}

export function providerSignInRequestKey(session: Session): string {
  const lastBlockId = session.blocks[session.blocks.length - 1]?.id;
  return `${session.id}:${lastUserBlockId(session) ?? lastBlockId ?? "auth"}`;
}

export function trackSessionEdits(
  sessionId: string,
  cwd: string,
  event: HarnessEvent,
) {
  if (event.type !== "tool.started" && event.type !== "tool.updated") return;
  if (!isEditTool(event.kind, event.title, event.preview)) return;
  const paths = [
    ...(event.paths ?? []),
    ...(event.preview?.path ? [event.preview.path] : []),
  ].filter((path, index, all) => all.indexOf(path) === index);
  if (paths.length === 0 || cwd === "~") return;
  const completed =
    event.type === "tool.updated" &&
    (event.status === "completed" || event.status === "success");
  if (!completed) {
    void prepareSessionCheckpoint(sessionId, cwd, paths).catch(() => undefined);
    return;
  }
  void captureSessionCheckpoint(sessionId, cwd, paths)
    .catch(() => undefined)
    .then(() => notifyReviewChanged(sessionId));
}

export function nudgeWorkspace(cwd?: string) {
  invalidateProjectFiles(cwd);
  notifyDirsChanged();
}

export function nudgeOpenEditors(event: HarnessEvent, cwd: string) {
  if (event.type !== "tool.updated") return;
  const completed = event.status === "completed" || event.status === "success";

  const kind = event.kind?.trim().toLowerCase();
  if (kind === "execute" || event.preview?.kind === "shell") {
    if (!completed) return;
    nudgeWatchedFiles();
    window.setTimeout(() => nudgeWatchedFiles(), 150);
    notifyGitChanged(cwd);
    nudgeWorkspace(cwd);
    window.setTimeout(() => nudgeWorkspace(cwd), 150);
    return;
  }

  if (!isEditTool(event.kind, event.title, event.preview)) return;
  const resolved = [
    ...(event.paths ?? []),
    ...(event.preview?.path ? [event.preview.path] : []),
  ]
    .map((path) => resolveWorkspacePath(path, cwd) ?? path)
    .filter((path, index, paths) => paths.indexOf(path) === index);
  if (completed) {
    // A successful edit is authoritative. Reload it even if a startup race or
    // coarse filesystem timestamp makes the mtime appear unchanged.
    invalidateWatchedFiles(resolved.length > 0 ? resolved : undefined);
  } else if (resolved.length > 0) {
    nudgeWatchedFiles(resolved);
  }
  if (completed) {
    window.setTimeout(
      () => nudgeWatchedFiles(resolved.length > 0 ? resolved : undefined),
      150,
    );
    notifyGitChanged(cwd);
    nudgeWorkspace(cwd);
  }
}

export function sameSettings(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined,
): boolean {
  const left = a ?? {};
  const right = b ?? {};
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (left[key] !== right[key]) return false;
  }
  return true;
}

/**
 * What has been saved of each open session, and what is waiting to be.
 * Edits are batched: a session is written once it settles, is parked out of
 * view, binds its provider thread or gets a new user turn; a running turn is
 * snapshotted every few seconds so a crash keeps what had streamed in.
 */
export class SessionPersistence {
  /** Fingerprint of the copy last written, per session. */
  readonly lastPersisted = new Map<string, string>();
  readonly lastBoundProvider = new Map<string, string>();
  readonly lastPersistedUserBlock = new Map<string, string>();
  readonly observed = new Map<string, Session>();
  readonly pending = new Map<string, Session>();
  pendingSince: number | undefined;
  readonly activeTurnSnapshots = new Map<string, number>();

  /** Sessions restored from disk or handed over by another window. */
  seed(imported: readonly Session[]) {
    for (const session of imported) {
      this.observed.set(session.id, session);
      this.lastPersisted.set(session.id, persistFingerprint(session));
      const userId = lastUserBlockId(session);
      if (userId) this.lastPersistedUserBlock.set(session.id, userId);
      if (session.providerSessionId) {
        this.lastBoundProvider.set(session.id, session.providerSessionId);
      }
    }
  }

  /** Writes the session unless this exact copy is already on disk. */
  async save(
    session: Session,
    onSaved: (summary: SessionSummary) => void,
  ): Promise<void> {
    const fingerprint = persistFingerprint(session);
    // Leaving a session flushes it. An unchanged one would still rewrite and
    // re-diff its whole transcript under the store lock, stalling the next load.
    if (this.lastPersisted.get(session.id) === fingerprint) return;
    const summary = await upsertSession(session).catch(() => null);
    if (!summary) return;
    this.lastPersisted.set(session.id, fingerprint);
    onSaved(summary);
  }

  /**
   * Notes what changed since the last render: writes what must go out now
   * through `persist`, queues the rest, and returns how long to wait before
   * flushing the queue, or undefined when nothing is queued.
   */
  observe(
    sessions: readonly Session[],
    {
      visibleIds,
      now,
      skip,
      persist,
      removed,
    }: {
      visibleIds: ReadonlySet<string>;
      now: number;
      skip: (sessionId: string) => boolean;
      persist: (session: Session) => void;
      /** A session that left the list, as it was last seen. */
      removed?: (session: Session) => void;
    },
  ): number | undefined {
    const liveIds = new Set(sessions.map((session) => session.id));
    for (const session of sessions) {
      if (skip(session.id)) continue;
      const previouslyObserved = this.observed.get(session.id);
      if (previouslyObserved === session) continue;
      this.observed.set(session.id, session);
      const queueChanged =
        previouslyObserved?.queuedMessages !== session.queuedMessages ||
        previouslyObserved?.queueStatus !== session.queueStatus;
      const parked = !visibleIds.has(session.id);
      const newlyBound =
        !!session.providerSessionId &&
        this.lastBoundProvider.get(session.id) !== session.providerSessionId;
      const lastUserId = lastUserBlockId(session);
      const newUserTurn =
        !!lastUserId &&
        this.lastPersistedUserBlock.get(session.id) !== lastUserId;
      if (newlyBound && session.providerSessionId) {
        this.lastBoundProvider.set(session.id, session.providerSessionId);
      }
      if (newUserTurn && lastUserId) {
        this.lastPersistedUserBlock.set(session.id, lastUserId);
      }
      if (
        (newlyBound || newUserTurn || queueChanged) &&
        shouldPersistSession(session)
      ) {
        persist(session);
      }
      if (
        shouldPersistSession(session) &&
        (!session.busy ||
          parked ||
          newlyBound ||
          newUserTurn ||
          !this.lastPersisted.has(session.id))
      ) {
        this.pending.set(session.id, session);
      } else if (shouldPersistSession(session)) {
        // A running turn is saved every few seconds, so a crash mid-reply
        // keeps what had streamed in.
        const pending = this.pending.has(session.id);
        const due = activeTurnSnapshotDue(
          this.activeTurnSnapshots.get(session.id),
          now,
        );
        if (due && !pending) this.activeTurnSnapshots.set(session.id, now);
        if (due || pending) this.pending.set(session.id, session);
      }
      if (!session.busy) this.activeTurnSnapshots.delete(session.id);
    }
    for (const [sessionId, last] of this.observed) {
      if (liveIds.has(sessionId)) continue;
      this.observed.delete(sessionId);
      this.pending.delete(sessionId);
      this.activeTurnSnapshots.delete(sessionId);
      // Reopening seeds these again; an unknown one costs one extra write.
      this.lastPersisted.delete(sessionId);
      this.lastBoundProvider.delete(sessionId);
      this.lastPersistedUserBlock.delete(sessionId);
      removed?.(last);
    }
    if (this.pending.size === 0) {
      this.pendingSince = undefined;
      return undefined;
    }
    this.pendingSince ??= now;
    return persistDelay(this.pendingSince, now);
  }

  /** Empties the queue, returning what was in it. */
  takePending(): Session[] {
    const dirty = [...this.pending.values()];
    this.pending.clear();
    this.pendingSince = undefined;
    return dirty;
  }
}

/** Keeps the store's list of sessions with a turn in flight up to date. */
export function useInFlightSessionSync(
  sessions: Session[],
  tabs: WorkspaceTab[],
): void {
  const inFlightSyncKey = useRef<string | null>(null);
  const sawInFlight = useRef(false);
  useEffect(() => {
    const refs = inFlightRefs(sessions, tabs);
    if (refs.length > 0) sawInFlight.current = true;
    const key = inFlightSnapshotKey(refs);
    if (
      !shouldWriteInFlightSnapshot(
        key,
        refs,
        inFlightSyncKey.current,
        sawInFlight.current,
      )
    ) {
      return;
    }
    inFlightSyncKey.current = key;
    void replaceInFlightSessions(refs).catch(() => undefined);
  }, [sessions, tabs]);
}

/** What a turn reads and changes while it starts, streams and settles. */
export type SessionTurnContext = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  /** Bumped per session when a turn starts or stops; stale callbacks bail. */
  turnGen: RefObject<Map<string, number>>;
  flushHarnessEvents: HarnessEventQueue["flush"];
  enqueueHarnessEvent: HarnessEventQueue["enqueue"];
  projectLocationSyncs: RefObject<
    Map<string, ReturnType<typeof synchronizeProjectLocation>>
  >;
  dismissNoticesForContinuedSession: (sessionId: string) => void;
  editedResends: ReturnType<typeof createEditedResendCoordinator>;
  completionGate: ReturnType<typeof createCompletionGateController>;
  autoReview?: AutoReviewController;
  removingSessionIds: RefObject<Set<string>>;
  removingWorktreePaths: RefObject<Set<string>>;
  switchingWorktrees: RefObject<Map<string, string>>;
  workspacePins: RefObject<Map<string, string>>;
  workspaceNavigation: Pick<
    ReturnType<typeof useWorkspaceNavigation>,
    "isSwitching"
  >;
  submitSessionRef: RefObject<Submit>;
  submitAfterProjectSyncRef: RefObject<Submit>;
  applyProjectLocationChange: (from: string, to: string) => Promise<void>;
  activeSessionIdRef: RefObject<string | undefined>;
};

/**
 * Starts a turn in the session: a remote one goes to its host, a local one
 * to its harness, with the queue, Completion Gate, worktree and project
 * location checks the composer expects. The result says whether the prompt
 * was taken, so the composer knows to clear.
 */
export function submitSessionTurn(
  ctx: SessionTurnContext,
  sessionId: string,
  text: string,
  attachments: Attachment[] = [],
  options?: SubmitOptions,
): SubmissionAcceptance {
  const {
    sessionsRef,
    setSessions,
    turnGen,
    flushHarnessEvents,
    enqueueHarnessEvent,
    projectLocationSyncs,
    dismissNoticesForContinuedSession,
    editedResends,
    completionGate,
    autoReview,
    removingSessionIds,
    removingWorktreePaths,
    switchingWorktrees,
    workspacePins,
    workspaceNavigation,
    submitSessionRef,
    submitAfterProjectSyncRef,
    applyProjectLocationChange,
    activeSessionIdRef,
  } = ctx;
  const remote = sessionsRef.current.find(
    (session) => session.id === sessionId,
  );
  if (remote && remoteProjectFor(remote.cwd)) {
    const remoteGen = (turnGen.current.get(sessionId) ?? 0) + 1;
    turnGen.current.set(sessionId, remoteGen);
    if (!options?.autoReviewBounce) autoReview?.noteUserTurn(sessionId);
    const wrappedOptions: SubmitOptions | undefined = autoReview
      ? {
          ...options,
          onSettled: (outcome) => {
            options?.onSettled?.(outcome);
            if (turnGen.current.get(sessionId) !== remoteGen) return;
            const ended = sessionsRef.current.find((s) => s.id === sessionId);
            if (
              ended &&
              autoReviewAppliesToTurn({
                completed: outcome.status === "completed",
                sessionId,
                ephemeral: !!ended.ephemeral,
                inboxAsk: !!ended.inboxAsk,
                habitRun: isHiddenRun(sessionId),
                managed: !!options?.managed,
                appRequest: !!options?.appRequestId,
                plan: (options?.intent ?? "default") === "plan",
                orchestration: (options?.intent ?? "default") === "orchestrate",
              })
            ) {
              void autoReview.afterTurn({
                sessionId,
                turn: remoteGen,
                projectCwd: ended.cwd,
                workCwd: sessionWorkCwd(ended),
                title: ended.title,
                bounce: !!options?.autoReviewBounce,
              });
            }
          },
        }
      : options;
    const pane = remoteSessionActions(sessionId);
    if (pane) return !!pane.submit(text, attachments, wrappedOptions);
    // Launched in the background: its pane has not mounted yet.
    return submitWhenRemoteReady(sessionId, (ready) =>
      ready.submit(text, attachments, wrappedOptions),
    );
  }
  if (editedResends.isActive(sessionId)) return false;
  // Output already received belongs before the submitted user message.
  // Flush before reading the session too, since pending errors can settle it.
  flushHarnessEvents();
  const adhdCommand =
    !options?.managed &&
    !options?.internal &&
    !options?.irgatSessionCompletion &&
    !options?.queuedMessageId &&
    !options?.resendEdited &&
    (options?.intent ?? "default") === "default" &&
    attachments.length === 0
      ? parseAdhdCommand(text)
      : null;
  const adhdReply = adhdCommand
    ? applyAdhdCommand(sessionId, adhdCommand)
    : null;
  if (adhdReply) {
    enqueueHarnessEvent(sessionId, { type: "status", text: adhdReply });
    flushHarnessEvents();
    return true;
  }
  const ponytailCommand =
    !options?.managed &&
    !options?.internal &&
    !options?.irgatSessionCompletion &&
    !options?.queuedMessageId &&
    !options?.resendEdited &&
    (options?.intent ?? "default") === "default" &&
    attachments.length === 0
      ? parsePonytailCommand(text)
      : null;
  const ponytailReply = ponytailCommand
    ? applyPonytailCommand(sessionId, ponytailCommand)
    : null;
  if (ponytailReply) {
    enqueueHarnessEvent(sessionId, { type: "status", text: ponytailReply });
    flushHarnessEvents();
    return true;
  }
  const controlError = orchestrator.submissionError(
    sessionId,
    options?.managed,
  );
  if (controlError) {
    enqueueHarnessEvent(sessionId, { type: "status", text: controlError });
    flushHarnessEvents();
    return false;
  }
  if (options?.managed) {
    const target = sessionsRef.current.find((s) => s.id === sessionId);
    if (
      !target ||
      target.busy ||
      target.pendingSwitch ||
      isPreparingHandoff(target) ||
      removingSessionIds.current.has(sessionId)
    ) {
      options.onSettled?.({
        status: "failed",
        text: "",
        error: "Session is unavailable or already running",
      });
      return false;
    }
  }
  if (
    removingSessionIds.current.has(sessionId) ||
    switchingWorktrees.current.has(sessionId) ||
    workspaceNavigation.isSwitching(sessionId)
  )
    return false;
  const storedCurrent = sessionsRef.current.find((s) => s.id === sessionId);
  if (options?.appRequestId && storedCurrent?.busy) return false;
  if (
    options?.ciRepair &&
    storedCurrent &&
    (storedCurrent.busy ||
      storedCurrent.pendingSwitch ||
      isPreparingHandoff(storedCurrent))
  )
    return false;
  if (
    !storedCurrent ||
    storedCurrent.worktreeRemoved ||
    [...removingWorktreePaths.current].some((path) =>
      isEqualOrInside(sessionWorkCwd(storedCurrent), path),
    )
  )
    return false;
  const draftBlock = options?.draftBlockId
    ? storedCurrent.blocks.find(
        (block) =>
          block.id === options.draftBlockId &&
          block.role === "user" &&
          block.draft,
      )
    : undefined;
  if (options?.draftBlockId && !draftBlock) return false;
  const draftCleared = draftBlock
    ? {
        ...storedCurrent,
        blocks: storedCurrent.blocks.filter(
          (block) => block.id !== draftBlock.id,
        ),
      }
    : storedCurrent;
  let current = options?.buildTarget
    ? withPlanBuildTarget(draftCleared, options.buildTarget)
    : draftCleared;
  const editedResend = options?.resendEdited
    ? createEditedResendAttempt(current, options.onResendRejected)
    : undefined;
  if (options?.resendEdited && !editedResend) return false;
  const editedProviderTurnId = editedResend?.providerTurnId;
  if (editedResend) {
    current = { ...current, blocks: editedResend.blocks };
  }
  const intent = options?.intent ?? "default";
  if (intent === "orchestrate") {
    try {
      const run = orchestrator.forSession(sessionId);
      if (run && ["active", "paused"].includes(run.status))
        throw new Error(
          "Stop the current orchestration run before preparing another proposal.",
        );
    } catch (error) {
      enqueueHarnessEvent(sessionId, {
        type: "status",
        text: error instanceof Error ? error.message : String(error),
      });
      flushHarnessEvents();
      return false;
    }
  }
  const approvedPlan = options?.planBlockId
    ? current.blocks.find(
        (block) => block.id === options.planBlockId && block.role === "plan",
      )
    : undefined;
  if (intent === "build" && !approvedPlan?.text.trim()) return false;
  if (options?.queuedMessageId) {
    const mode = options.followUpBehavior === "steer" ? "steer" : "dispatch";
    if (!queuedMessageForSubmit(current, options.queuedMessageId, mode)) {
      return false;
    }
  }
  const noteCard =
    options && "noteCard" in options ? options.noteCard : current.noteCard;
  const handoffCard =
    options && "handoffCard" in options
      ? options.handoffCard
      : current.handoffCard;
  if (!text.trim() && attachments.length === 0 && !noteCard && !handoffCard) {
    return false;
  }
  if (isPreparingHandoff(current)) return false;
  saveRecentModelChoice(current.harness, current.model);
  const initialWorkCwd = sessionWorkCwd(current);
  const createDraftWorktree =
    !current.worktreeCwd && current.workspaceMode === "worktree";
  const accountProvider = supportsProviderAccounts(current.harness)
    ? current.harness
    : undefined;
  const providerAccountId = accountProvider
    ? (current.providerAccountId ??
      selectedProviderAccountId(accountProvider, current.cwd))
    : undefined;
  const turnStartedAt = Date.now();
  if (
    accountProvider &&
    providerAccountId &&
    !providerAccountExists(accountProvider, providerAccountId)
  ) {
    enqueueHarnessEvent(sessionId, {
      type: "session.error",
      message:
        "This conversation uses a removed provider account. Switch accounts from the usage control to start a new conversation.",
    });
    flushHarnessEvents();
    return false;
  }
  const submittedText = intent === "build" ? "Build approved plan" : text;
  const operatorCommand = consumeOperatorCommand(submittedText);
  if (
    operatorCommand.matched &&
    (intent !== "default" ||
      current.orchestrationLeadId ||
      current.inboxAsk ||
      orchestrator.run(sessionId))
  ) {
    enqueueHarnessEvent(sessionId, {
      type: "status",
      text: "Use /operator from a regular session turn, outside an orchestration run.",
    });
    flushHarnessEvents();
    return false;
  }
  // The Irgat has app access in every turn, without the command.
  const irgat = isIrgatSession(sessionId);
  const queuedIrgatMessage =
    irgat && options?.queuedMessageId
      ? current.queuedMessages?.find(
          (message) => message.id === options.queuedMessageId,
        )
      : undefined;
  const operatorAccess =
    operatorCommand.matched || irgat || operatorEnabledInThread(current.blocks);
  const computerAccess = appWindowTokens(submittedText).length > 0;
  const irgatFirstTurn =
    irgat &&
    !current.blocks.some((block) => block.role === "user" && !block.draft);
  // A goal's first turn sets out its completion criteria.
  const goalFirstTurn = !current.blocks.some(
    (block) => block.role === "user" && !block.draft && !block.internal,
  );
  const promptText = operatorCommand.matched
    ? operatorCommand.text.trim() ||
      "Explain what you can do in Irgatos with the app CLI."
    : submittedText;
  const rawCommand =
    !operatorCommand.matched &&
    isNativeCommandPrompt(submittedText, current.harness);
  const ciContext = options?.ciRepair?.prompt ?? options?.ciContext;
  const harnessText =
    options?.ciRepair?.prompt ??
    (rawCommand
      ? submittedText
      : options?.fromIrgat
        ? irgatMessagePrompt(options.fromIrgat, promptText)
        : composeNoteMessage(noteCard, promptText));

  const pendingSwitch = pendingComposerSwitch(current);

  // A Irgat accepts consecutive messages before its provider is connected.
  // The pending head is delivered once ready; later messages cannot overtake it.
  if (irgat && !options?.queuedMessageId && typedMessageWaits(current)) {
    const next = sessionsRef.current.map((session) =>
      session.id === sessionId
        ? enqueueIrgatMessage(
            {
              ...session,
              inboxCard: rawCommand ? session.inboxCard : undefined,
              noteCard: rawCommand ? session.noteCard : undefined,
              handoffCard: rawCommand ? session.handoffCard : undefined,
            },
            {
              id: crypto.randomUUID(),
              text,
              attachments,
              noteCard,
              handoffCard,
              intent,
            },
            rawCommand ? undefined : userTurnCards(noteCard),
          )
        : session,
    );
    sessionsRef.current = next;
    setSessions(next);
    dismissNoticesForContinuedSession(sessionId);
    return true;
  }

  if (irgat && current.busy && options?.queuedMessageId) {
    const message = current.queuedMessages?.find(
      (entry) => entry.id === options.queuedMessageId,
    );
    if (
      !message ||
      !canSteerQueuedHead(current) ||
      !canSteerHarness(current.harness) ||
      operatorCommand.matched
    )
      return false;
    const gen = turnGen.current.get(sessionId);
    const change = (update: (session: Session) => Session) => {
      const next = sessionsRef.current.map((session) =>
        session.id === sessionId ? update(session) : session,
      );
      sessionsRef.current = next;
      setSessions(next);
    };
    return deliverQueuedFollowUp({
      message,
      current: () =>
        sessionsRef.current.find((session) => session.id === sessionId),
      isCurrentTurn: () => turnGen.current.get(sessionId) === gen,
      prepare: async () => {
        const latest = sessionsRef.current.find(
          (session) => session.id === sessionId,
        );
        if (latest) await upsertSession(latest);
        return {
          attachments: await prepareAttachments(attachments),
          text: await preparePrompt(harnessText, {
            harness: current.harness,
            sessionId,
            cwd: initialWorkCwd,
          }),
        };
      },
      steer: (prepared) =>
        steerSessionTurn({
          harness: current.harness,
          sessionId,
          cwd: initialWorkCwd,
          model: current.model,
          modelSettings: current.modelSettings,
          text: inboxAskPrompt(
            rawCommand ? undefined : current.inboxAsk,
            prepared.text,
          ),
          attachments: prepared.attachments,
        }),
      delivered: () => {
        change((session) =>
          acknowledgeIrgatMessage(session, message, {
            mode: "follow-up",
            text: submittedText,
            attachments: displayAttachments(attachments),
            cards: userTurnCards(noteCard),
          }),
        );
        flushHarnessEvents();
      },
      deferred: () => change((session) => ({ ...session, turnReady: false })),
      failed: (error) =>
        change((session) => ({
          ...session,
          queueStatus: "paused",
          queuedMessages: session.queuedMessages?.map((entry) =>
            entry.id === message.id ? { ...entry, error } : entry,
          ),
        })),
    });
  }

  if (current.busy && !pendingSwitch) {
    if (
      operatorCommand.matched &&
      options?.queuedMessageId &&
      options.followUpBehavior === "steer"
    ) {
      enqueueHarnessEvent(sessionId, {
        type: "status",
        text: "/operator starts a new turn after the current turn finishes.",
      });
      flushHarnessEvents();
      return false;
    }
    const steerable =
      isLiveHarness(current.harness) && canSteerHarness(current.harness);
    const followUpBehavior =
      current.worktreePreparing ||
      intent === "plan" ||
      intent === "orchestrate" ||
      operatorCommand.matched
        ? "queue"
        : // The agent has yielded and only background work is left, which
          // may never end (a dev server). Queuing would park the message
          // behind it, so hand it to the agent now.
          current.backgroundTasks?.length
          ? "steer"
          : // Messaging a Irgat mid-reply is like texting a friend twice:
            // it reads the new message now, or right after if it can't.
            irgat
            ? steerable
              ? "steer"
              : "queue"
            : (options?.followUpBehavior ?? loadFollowUpBehavior());
    if (followUpBehavior === "queue") {
      // A queued row is already in the queue; queuing it again duplicates it.
      if (options?.queuedMessageId) return false;
      setSessions((prev) =>
        prev.map((s) =>
          s.id === sessionId
            ? {
                ...s,
                inboxCard: rawCommand ? s.inboxCard : undefined,
                noteCard: rawCommand ? s.noteCard : undefined,
                handoffCard: rawCommand ? s.handoffCard : undefined,
                queuedMessages: [
                  ...(s.queuedMessages ?? []),
                  {
                    id: crypto.randomUUID(),
                    text,
                    attachments,
                    noteCard,
                    handoffCard,
                    intent,
                  },
                ],
                queueStatus: s.queueStatus === "paused" ? "paused" : "active",
              }
            : s,
        ),
      );
      dismissNoticesForContinuedSession(sessionId);
      return true;
    }
    if (!steerable) {
      // Harnesses that cannot steer (fx) used to drop the message on the
      // floor here, so a follow-up sent mid-turn just vanished. Say so.
      enqueueHarnessEvent(sessionId, {
        type: "status",
        text: `${current.harness} cannot take a follow-up mid-turn — wait for this turn to finish, or stop it first.`,
      });
      flushHarnessEvents();
      return false;
    }
    dismissNoticesForContinuedSession(sessionId);
    const visible = displayAttachments(attachments);
    const cards = userTurnCards(noteCard);
    // Bound to this turn and kept unsent until the provider accepts it.
    const gen = turnGen.current.get(sessionId);
    const queuedId = options?.queuedMessageId;
    const unsent: QueuedMessage = (queuedId &&
      current.queuedMessages?.find((entry) => entry.id === queuedId)) || {
      id: crypto.randomUUID(),
      text,
      attachments,
      noteCard,
      handoffCard,
      intent,
    };
    let steerBlockId: string | undefined;
    const change = (update: (session: Session) => Session) => {
      const next = sessionsRef.current.map((session) =>
        session.id === sessionId ? update(session) : session,
      );
      sessionsRef.current = next;
      setSessions(next);
    };
    change((s) => {
      const next: Session = {
        ...s,
        inboxCard: rawCommand ? s.inboxCard : undefined,
        noteCard: rawCommand ? s.noteCard : undefined,
        handoffCard: rawCommand ? s.handoffCard : undefined,
      };
      // A queued row stays in the queue, locked, until it is accepted.
      if (queuedId) return { ...next, sendingQueuedMessageId: queuedId };
      const shown = appendSteerUser(next, submittedText, visible, cards);
      steerBlockId = shown.blocks[shown.blocks.length - 1]?.id;
      return shown;
    });
    void steerFollowUp({
      isCurrentTurn: () => turnGen.current.get(sessionId) === gen,
      prepare: async () => ({
        attachments: await prepareAttachments(attachments),
        text: await preparePrompt(harnessText, {
          harness: current.harness,
          sessionId,
          cwd: initialWorkCwd,
        }),
      }),
      steer: (prepared) =>
        steerSessionTurn({
          harness: current.harness,
          sessionId,
          cwd: initialWorkCwd,
          model: current.model,
          modelSettings: current.modelSettings,
          text: inboxAskPrompt(
            rawCommand ? undefined : current.inboxAsk,
            prepared.text,
          ),
          attachments: prepared.attachments,
        }),
      delivered: () => {
        if (!queuedId) return;
        change((s) =>
          appendSteerUser(
            {
              ...dequeueQueuedMessage(s, queuedId),
              sendingQueuedMessageId:
                s.sendingQueuedMessageId === queuedId
                  ? undefined
                  : s.sendingQueuedMessageId,
            },
            submittedText,
            visible,
            cards,
          ),
        );
      },
      unsent: (error) => {
        change((s) => {
          // Removed from the queue while sending: the user let it go.
          if (queuedId && !s.queuedMessages?.some((m) => m.id === queuedId))
            return { ...s, sendingQueuedMessageId: undefined };
          const withoutBubble = steerBlockId
            ? {
                ...s,
                blocks: s.blocks.filter((block) => block.id !== steerBlockId),
              }
            : s;
          return keepUnsentMessage(withoutBubble, unsent, error);
        });
      },
    });
    return true;
  }

  if (
    !options?.projectLocationReady &&
    looksLikeProject(current.cwd) &&
    !current.worktreeCwd
  ) {
    const key = pathKey(current.cwd);
    let sync = projectLocationSyncs.current.get(key);
    if (!sync) {
      sync = synchronizeProjectLocation(current.cwd);
      projectLocationSyncs.current.set(key, sync);
      void sync.then(
        () => projectLocationSyncs.current.delete(key),
        () => projectLocationSyncs.current.delete(key),
      );
    }
    return submitAfterProjectSync({
      cwd: current.cwd,
      sync,
      applyLocationChange: applyProjectLocationChange,
      submit: async () => {
        const accepted = await submitAfterProjectSyncRef.current(
          sessionId,
          text,
          attachments,
          { ...options, projectLocationReady: true },
        );
        if (!accepted) {
          editedResend?.reject();
          options?.onSettled?.({
            status: "failed",
            text: "",
            error:
              "The chat became unavailable before the request could start. Try again when it is ready.",
          });
        }
        return accepted;
      },
      onError: (error: unknown) => {
        const message =
          error instanceof Error
            ? error.message
            : "The project folder could not be opened.";
        enqueueHarnessEvent(sessionId, {
          type: "session.error",
          message,
        });
        flushHarnessEvents();
        editedResend?.reject();
        options?.onSettled?.({
          status: "failed",
          text: "",
          error: message,
        });
      },
    });
  }

  // A Irgat's chat never ends, but the provider session behind it does:
  // once it fills most of the model's context window, this turn starts
  // a fresh one, briefed on where the conversation was.
  const irgatRotationReason =
    irgat && !pendingSwitch && !editedResend
      ? rotationReason(current)
      : undefined;
  let irgatRotation = irgatRotationReason
    ? planRotation(
        current.blocks,
        loadIrgatRotation(sessionId),
        irgatRotationReason,
        Date.now(),
      )
    : undefined;

  const gen = (turnGen.current.get(sessionId) ?? 0) + 1;
  turnGen.current.set(sessionId, gen);
  if (!options?.completionGateBounce) completionGate.noteUserTurn(sessionId);
  if (!options?.autoReviewBounce && !options?.completionGateBounce) {
    autoReview?.noteUserTurn(sessionId);
  }
  const proposalId = intent === "orchestrate" ? crypto.randomUUID() : undefined;
  let proposalDraft: OrchestrationProposal | undefined = proposalId
    ? {
        version: 1,
        leadId: sessionId,
        cwd: current.cwd,
        checkoutCwd: initialWorkCwd,
        request: harnessText,
        author: {
          harness: current.harness,
          model: current.model,
          name: resolveModel(current.harness, current.model).name,
        },
        settings: { choices: [], maxWorkers: 2 },
        status: "planning",
        title: "Orchestration plan",
        summary: "",
        tasks: [],
      }
    : undefined;
  const isFirstTurn = current.blocks.length === 0;
  const placeholderTitle =
    canReplaceSessionTitle(
      current.title,
      current.harness,
      HARNESS_LABEL[current.harness],
    ) || !!draftBlock;
  const titleSeed =
    isFirstTurn && !current.inboxCard && !current.noteCard && placeholderTitle
      ? titleFromPrompt(
          operatorCommand.matched ? promptText : submittedText,
          current.harness,
          attachments,
        )
      : current.title;
  const visible = displayAttachments(attachments);
  const card =
    options?.secondOpinion ??
    (handoffCard ? handoffTurnCard(handoffCard) : undefined);
  const visibleText = operatorCommand.matched
    ? promptText
    : card?.kind === "handoff"
      ? submittedText
      : card
        ? SECOND_OPINION_TITLE
        : submittedText;
  const cards = {
    ...(rawCommand ? undefined : userTurnCards(noteCard, card)),
    ...(ciContext ? { ciContext } : {}),
    ...(operatorCommand.matched ? { irgat: true } : {}),
    ...(intent === "plan" || intent === "orchestrate" ? { intent } : {}),
    ...(options?.appRequestId ? { appRequestId: options.appRequestId } : {}),
    // The orchestrator writes these turns, not the user; hide them.
    ...(options?.managed || options?.internal || options?.irgatSessionCompletion
      ? { internal: true }
      : {}),
    ...(options?.irgatSessionCompletion
      ? { irgatSessionCompletion: options.irgatSessionCompletion }
      : {}),
    ...(options?.fromIrgat ? { fromIrgat: options.fromIrgat } : {}),
  };
  const live = isLiveHarness(current.harness);
  const queuedHandoff = live && !pendingSwitch ? pendingHandoff(current) : null;

  if (pendingSwitch && current.busy) {
    void cancelHarnessTurn(pendingSwitch.from, sessionId);
  }

  dismissNoticesForContinuedSession(sessionId);
  const commitSubmittedTurn = () => {
    setSessions((prev) =>
      prev.map((s) => {
        if (s.id !== sessionId) return s;
        const draftRemoved = draftBlock
          ? {
              ...s,
              blocks: s.blocks.filter((block) => block.id !== draftBlock.id),
            }
          : s;
        const selected = options?.buildTarget
          ? withPlanBuildTarget(draftRemoved, options.buildTarget)
          : draftRemoved;
        const titled = isFirstTurn ? titleSeed : selected.title;
        let next: Session = {
          ...selected,
          providerAccountId,
          usageLimit: undefined,
          worktreePreparing: createDraftWorktree
            ? true
            : selected.worktreePreparing,
          inboxCard: rawCommand || options?.ciRepair ? s.inboxCard : undefined,
          noteCard: rawCommand || options?.ciRepair ? s.noteCard : undefined,
          handoffCard:
            rawCommand || options?.ciRepair ? s.handoffCard : undefined,
        };
        if (editedResend) {
          next = editedResend.replace(next);
        }
        if (approvedPlan && intent === "build") {
          next = {
            ...next,
            blocks: next.blocks.map((block) =>
              block.id === approvedPlan.id && block.role === "plan"
                ? {
                    ...block,
                    plan: {
                      ...(block.plan ?? { status: "ready" as const }),
                      status: "building" as const,
                      approvedText: block.text,
                    },
                  }
                : block,
            ),
          };
        }
        if (options?.queuedMessageId) {
          next = dequeueQueuedMessage(next, options.queuedMessageId);
        }
        if (!live) {
          return {
            ...next,
            title: titled,
            pendingSwitch: undefined,
            busy: false,
            blocks: [
              ...next.blocks,
              ...(queuedIrgatMessage?.blockId
                ? []
                : [
                    {
                      id: crypto.randomUUID(),
                      role: "user",
                      text: visibleText,
                      ...(visible.length > 0 ? { attachments: visible } : {}),
                      ...cards,
                    } as Block,
                  ]),
              {
                id: crypto.randomUUID(),
                role: "system",
                text: `${next.harness} is not connected yet — install and sign in to that provider, then retry.`,
                notice: "error",
              },
            ],
          };
        }
        if (pendingSwitch) {
          const sealed = stopStreaming({
            ...next,
            title: titled,
            pendingSwitch: undefined,
          });
          const prepared = appendPreparingHandoff(
            sealed,
            pendingSwitch.from,
            next.harness,
          );
          return queuedIrgatMessage
            ? acknowledgeIrgatMessage(prepared, queuedIrgatMessage, {
                mode: "new-turn",
                text: visibleText,
                attachments: visible,
                cards,
              })
            : appendUser(prepared, visibleText, visible, cards);
        }
        return queuedIrgatMessage
          ? acknowledgeIrgatMessage(
              { ...next, title: titled },
              queuedIrgatMessage,
              {
                mode: "new-turn",
                text: visibleText,
                attachments: visible,
                cards,
              },
            )
          : appendUser({ ...next, title: titled }, visibleText, visible, cards);
      }),
    );
  };
  if (!options?.resendEdited) {
    flushSync(commitSubmittedTurn);
  }

  const launchTitleGeneration = (workCwd: string) => {
    if (
      !live ||
      !shouldGenerateSessionTitle(
        isFirstTurn,
        placeholderTitle,
        options?.refreshTitle,
      )
    ) {
      return;
    }
    const titleMessage =
      harnessText || attachments.map((file) => file.name).join(", ");
    void generateHarnessTitle(current.harness, {
      sessionId,
      cwd: workCwd,
      message: titleMessage,
      providerAccountId,
    })
      .then(async (generated) => {
        if (
          options?.refreshTitle &&
          !isFirstTurn &&
          turnGen.current.get(sessionId) !== gen
        ) {
          return;
        }
        const linkedWorkItem = await resolveLinkedWorkItem(
          titleMessage,
          workCwd,
          generated?.workItem ?? null,
        );
        if (!generated && !linkedWorkItem) return;
        setSessions((prev) =>
          prev.map((s) => {
            if (s.id !== sessionId) return s;
            let next = s;
            if (
              generated &&
              (options?.refreshTitle ||
                canReplaceSessionTitle(s.title, s.harness, titleSeed))
            ) {
              next = {
                ...next,
                title: formatSessionTitle(s.harness, generated.title),
              };
            }
            if (linkedWorkItem && !next.linkedWorkItem) {
              next = { ...next, linkedWorkItem };
            }
            return next;
          }),
        );
      })
      .catch(() => undefined);
  };

  if (!live) {
    if (pendingSwitch) {
      void forgetHarnessSession(pendingSwitch.from, sessionId);
    }
    editedResend?.reject();
    options?.onSettled?.({
      status: "failed",
      text: "",
      error: "Harness is not connected",
    });
    return true;
  }
  if (editedResend && canRewindHarnessLastTurn(current.harness)) {
    editedResends.start(sessionId);
    const locked = sessionsRef.current.map((session) =>
      session.id === sessionId ? { ...session, busy: true } : session,
    );
    sessionsRef.current = locked;
    syncDockBadge(locked);
    setSessions(locked);
  }

  if (proposalId && proposalDraft) {
    const draft = proposalDraft;
    setSessions((prev) =>
      prev.map((session) =>
        session.id === sessionId
          ? {
              ...session,
              blocks: [...session.blocks, proposalBlock(proposalId, draft)],
            }
          : session,
      ),
    );
  }

  let controlOutcome: ControlOutcome = {
    status: "failed",
    text: "",
    error: "Turn did not complete",
  };
  let controlText = "";
  let proposalText = "";
  let nativeProposalText = "";
  let completedProposal: OrchestrationProposal | undefined;
  void (async () => {
    let workCwd = initialWorkCwd;
    if (createDraftWorktree) {
      const tree = await createWorktree(
        current.cwd,
        temporaryWorktreeBranchName(),
        current.worktreeBase || "HEAD",
        false,
      );
      workCwd = tree.path;
      workspacePins.current.set(sessionId, currentWorkspace(current.cwd));
      if (proposalDraft)
        proposalDraft = { ...proposalDraft, checkoutCwd: tree.path };
      setSessions((prev) =>
        prev.map((session) =>
          session.id === sessionId
            ? {
                ...session,
                worktreeCwd: tree.path,
                branch: tree.branch ?? undefined,
                workspaceMode: undefined,
                worktreeBase: undefined,
                worktreePreparing: undefined,
              }
            : session,
        ),
      );
      notifyReviewChanged(sessionId);

      const branchMessage =
        harnessText || attachments.map((file) => file.name).join(", ");
      void generateHarnessBranchName(
        pickTextHarness(current.harness),
        workCwd,
        branchMessage,
      )
        .then(async (fragment) => {
          const branch = fragment ? namedWorktreeBranch(fragment) : null;
          if (!branch) return;
          const renamed = await renameWorktreeBranch(
            current.cwd,
            tree.path,
            branch,
          );
          setSessions((prev) =>
            prev.map((session) =>
              session.id === sessionId &&
              pathKey(sessionWorkCwd(session)) === pathKey(tree.path)
                ? { ...session, branch: renamed.branch ?? undefined }
                : session,
            ),
          );
        })
        .catch(() => undefined);
    }
    // An Irgat chat made when Irgats ran in the home folder moves to its own
    // workspace; the app's transcript stays, the provider starts afresh there.
    const ownIrgat = irgat ? irgatForSession(sessionId) : undefined;
    const movedCwd =
      ownIrgat && !current.worktreeCwd
        ? await migratedIrgatCwd(
            ownIrgat.id,
            current.cwd,
            await homeDir().catch(() => ""),
          )
        : undefined;
    if (movedCwd) {
      workCwd = movedCwd;
      // Said once in the chat: the agent starts afresh there and no longer
      // sees files it was working on in the home folder.
      const note: Block = {
        id: crypto.randomUUID(),
        role: "system",
        text: "This Irgat now works in its own folder instead of your home folder. Its chat history is kept; the agent starts a fresh conversation there.",
      };
      const moved = (session: Session) =>
        session.id === sessionId
          ? movedIrgatSession(session, movedCwd, note)
          : session;
      if (current.providerSessionId)
        await forgetHarnessSession(current.harness, sessionId);
      current = moved(current);
      sessionsRef.current = sessionsRef.current.map(moved);
      setSessions((prev) => prev.map(moved));
    }
    // An Irgat chat with no provider session (just moved, or reset earlier)
    // starts a fresh one briefed on the chat, never a blank one.
    if (irgat && !pendingSwitch && !editedResend && !irgatRotation)
      irgatRotation = restartRotation(
        current,
        loadIrgatRotation(sessionId),
        Date.now(),
      );
    launchTitleGeneration(workCwd);
    if (turnGen.current.get(sessionId) !== gen) return;
    if (proposalDraft && proposalId) {
      const settings = await discoverOrchestrationSettings();
      if (turnGen.current.get(sessionId) !== gen) return;
      proposalDraft = { ...proposalDraft, settings };
      const discovering = proposalDraft;
      setSessions((prev) =>
        prev.map((session) =>
          session.id === sessionId
            ? withOrchestrationProposal(session, proposalId, discovering)
            : session,
        ),
      );
    }
    let wrap = handoffCard
      ? {
          from: handoffCard.from,
          to: current.harness,
          text: handoffCard.brief,
        }
      : queuedHandoff;
    if (pendingSwitch) {
      let agentText = "";
      if (
        shouldAskOutgoingAgent(current) &&
        isLiveHarness(pendingSwitch.from)
      ) {
        try {
          agentText = await requestOutgoingHandoff({
            harness: pendingSwitch.from,
            sessionId,
            cwd: workCwd,
            model: pendingSwitch.fromModel,
            modelSettings: pendingSwitch.fromSettings,
            providerAccountId: pendingSwitch.fromProviderAccountId,
            userRequest: text,
          });
        } catch {
          agentText = "";
        }
      }
      if (turnGen.current.get(sessionId) !== gen) return;
      const latest = sessionsRef.current.find((s) => s.id === sessionId);
      const brief = chooseHandoffBrief(agentText, latest ?? current, text);
      await forgetHarnessSession(pendingSwitch.from, sessionId);
      if (turnGen.current.get(sessionId) !== gen) return;
      wrap = { from: pendingSwitch.from, to: current.harness, text: brief };
    }

    const revealHandoff = (brief: string) => {
      setSessions((prev) =>
        prev.map((s) => {
          if (s.id !== sessionId || !isPreparingHandoff(s)) return s;
          return { ...completeHandoff(s, brief), busy: true };
        }),
      );
    };

    const planEventKey = planTurnKey(gen);
    let nativePlanSeen = false;
    let providerFailureSeen = false;
    const routePlanEvent = (event: HarnessEvent): HarnessEvent | null => {
      if (event.type === "session.error") providerFailureSeen = true;
      if (proposalDraft) {
        if (event.type === "message.delta") {
          proposalText = (proposalText + event.text).slice(-200_000);
          return null;
        }
        if (event.type === "message.completed") {
          proposalText += "\n";
          return null;
        }
        if (event.type === "plan") {
          nativeProposalText = event.append
            ? nativeProposalText + event.text
            : event.text;
          return null;
        }
      }
      if (intent !== "plan") return event;
      if (event.type === "plan") {
        nativePlanSeen = true;
        return {
          ...event,
          key: planEventKey,
        };
      }
      return event;
    };

    const pendingEditedEvents: HarnessEvent[] = [];
    const applyTurnEvent = (event: HarnessEvent) => {
      orchestrator.observe(sessionId, event);
      if (options?.onSettled && event.type === "message.delta")
        controlText = (controlText + event.text).slice(-20_000);
      if (options?.onSettled && event.type === "message.completed")
        controlText += "\n";
      if (event.type === "session.error") controlOutcome.error = event.message;
      if (
        wrap &&
        (event.type === "session.started" ||
          event.type === "session.providerBound")
      ) {
        revealHandoff(wrap.text);
      }
      nudgeOpenEditors(event, workCwd);
      if (!orchestrator.forSession(sessionId))
        trackSessionEdits(sessionId, workCwd, event);
      const routed = routePlanEvent(event);
      if (routed) enqueueHarnessEvent(sessionId, routed);
    };
    const routeTurnEvent = (event: HarnessEvent) => {
      if (turnGen.current.get(sessionId) !== gen) return;
      if (editedResend && !editedResend.isAccepted()) {
        pendingEditedEvents.push(event);
        return;
      }
      applyTurnEvent(event);
    };
    const acceptEditedResend = () => {
      if (!editedResend || editedResend.isAccepted()) return;
      flushSync(commitSubmittedTurn);
      editedResend.markAccepted();
      for (const event of pendingEditedEvents) applyTurnEvent(event);
      pendingEditedEvents.length = 0;
    };
    const recoverEditedResend = () => {
      if (!editedResend || editedResend.isAccepted()) return;
      pendingEditedEvents.length = 0;
      const previous = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      const recovered = previous
        ? editedResend.recoverAfterFailure(previous)
        : undefined;
      flushSync(() => {
        setSessions((prev) =>
          prev.map((session) =>
            session.id === sessionId && recovered ? recovered : session,
          ),
        );
      });
    };

    const checkpointTurnId =
      !current.inboxAsk && !orchestrator.forSession(sessionId)
        ? await beginSessionTurn(
            sessionId,
            workCwd,
            sessionEditPaths(current.blocks),
          )
        : undefined;
    if (turnGen.current.get(sessionId) !== gen) {
      if (checkpointTurnId) {
        await finishSessionTurn(sessionId, workCwd, {
          turnId: checkpointTurnId,
        });
      }
      return;
    }
    let buildSucceeded = false;
    // The Irgat whose MemoryBear memory this turn is written into once it settles.
    let memoryBearIrgat:
      | { id: string; name: string; conversationId: string; userText: string }
      | undefined;
    try {
      const prepared = await prepareAttachments(attachments);
      // A Claude, Antigravity or Vibe chat runs in the desktop's local engine
      // when it is on. Turns that need this window's app access, a provider
      // rewind or orchestration stay with the in-window adapters.
      const engineTurn =
        routesToLocalEngine(current) &&
        !editedResend &&
        !irgat &&
        !irgatRotation &&
        !operatorAccess &&
        !computerAccess &&
        !orchestrator.forSession(sessionId) &&
        orchestrator.run(sessionId)?.status !== "active";
      // A chat this window last ran in the engine goes back to its adapter
      // bound to the conversation the engine moved on, so no context is lost.
      if (!engineTurn && localEngineTransport().handBack(sessionId)) {
        const moved =
          sessionsRef.current.find((session) => session.id === sessionId)
            ?.providerSessionId ?? current.providerSessionId;
        if (moved)
          bindHarnessSession(
            current.harness,
            sessionId,
            moved,
            workCwd,
            providerAccountId,
          );
      }
      const prompt =
        intent === "build" && approvedPlan
          ? buildPlanPrompt(approvedPlan.text)
          : await preparePrompt(harnessText, {
              harness: current.harness,
              sessionId,
              cwd: workCwd,
            });
      const turnPrompt = proposalDraft
        ? options?.orchestrationRetry?.response
          ? orchestrationRepairPrompt({
              ...proposalDraft,
              error: options.orchestrationRetry.error,
              response: options.orchestrationRetry.response,
            })
          : orchestrationPlanningPrompt(
              prompt,
              proposalDraft.settings,
              proposalDraft.checkoutCwd ?? proposalDraft.cwd,
            )
        : intent === "plan" && !rawCommand
          ? planTurnPrompt(prompt)
          : prompt;
      const earlier = queuedHandoff ? userMessagesAfterHandoff(current) : [];
      if (editedResend && canRewindHarnessLastTurn(current.harness)) {
        try {
          await rewindHarnessLastTurn({
            harness: current.harness,
            sessionId,
            cwd: workCwd,
            model: current.model,
            modelSettings: current.modelSettings,
            providerAccountId,
            runtimeMode: current.runtimeMode,
            ephemeral: current.ephemeral === true,
            codexStore: irgat ? "irgat" : undefined,
            controlsAgents:
              operatorAccess ||
              computerAccess ||
              orchestrator.run(sessionId)?.status === "active",
            ...(editedProviderTurnId
              ? { providerTurnId: editedProviderTurnId }
              : {}),
            onEvent: (event) => {
              if (turnGen.current.get(sessionId) !== gen) return;
              enqueueHarnessEvent(sessionId, event);
            },
          });
        } catch (error) {
          flushHarnessEvents();
          editedResend.reject();
          throw error;
        }
        editedResend.markProviderRewound();
        flushHarnessEvents();
        if (turnGen.current.get(sessionId) !== gen) {
          const latest = sessionsRef.current.find(
            (session) => session.id === sessionId,
          );
          if (
            !latest ||
            (!latest.busy &&
              latest.providerSessionId === current.providerSessionId)
          ) {
            await forgetHarnessSession(current.harness, sessionId);
            if (latest) {
              setSessions((prev) =>
                prev.map((session) =>
                  session.id === sessionId &&
                  session.providerSessionId === current.providerSessionId
                    ? { ...session, providerSessionId: undefined }
                    : session,
                ),
              );
            }
          }
          recoverEditedResend();
          return;
        }
      }
      // An off-screen silent reviewer's pushes, folded into one update.
      let heldEngineUpdate: LocalEngineUpdate | undefined;
      const applyEngineUpdate = (update: LocalEngineUpdate) => {
        const merged = foldLocalEngineUpdates(heldEngineUpdate, update);
        heldEngineUpdate = undefined;
        setSessions((prev) =>
          prev.map((session) =>
            session.id === sessionId
              ? mergeLocalEngineTurn(session, merged)
              : session,
          ),
        );
      };
      const sendTurn = (
        text: string,
        turnAttachments = prepared,
        freshSessionText?: () => string | undefined,
      ) =>
        engineTurn
          ? localEngineTransport()
              .runTurn({
                sessionId,
                projectCwd: current.cwd,
                cwd: workCwd,
                harness: current.harness as LocalEngineHarness,
                model: current.model,
                modelSettings: current.modelSettings,
                runtimeMode: current.runtimeMode,
                providerAccountId,
                providerSessionId:
                  sessionsRef.current.find(
                    (session) => session.id === sessionId,
                  )?.providerSessionId ?? current.providerSessionId,
                text,
                attachments: turnAttachments,
                intent: intent === "orchestrate" ? "plan" : intent,
                onEvent: routeTurnEvent,
                onUpdate: (update) => {
                  if (turnGen.current.get(sessionId) !== gen) return;
                  // A headless Auto Review off screen renders once, at turn end.
                  if (
                    isSilentAutoReview(sessionId) &&
                    sessionId !== activeSessionIdRef.current
                  ) {
                    heldEngineUpdate = foldLocalEngineUpdates(
                      heldEngineUpdate,
                      update,
                    );
                    return;
                  }
                  flushHarnessEvents();
                  applyEngineUpdate(update);
                },
              })
              .then(({ text: reply }) => {
                // The reply arrives as blocks, not deltas: a delegating caller
                // still gets its text.
                if (options?.onSettled && reply)
                  controlText = (controlText + reply + "\n").slice(-20_000);
              })
              .finally(() => {
                if (!heldEngineUpdate) return;
                flushHarnessEvents();
                const held = heldEngineUpdate;
                heldEngineUpdate = undefined;
                applyEngineUpdate(held);
              })
          : sendHarnessTurn({
              harness: current.harness,
              sessionId,
              cwd: workCwd,
              model: current.model,
              modelSettings: current.modelSettings,
              providerAccountId,
              runtimeMode: current.runtimeMode,
              ephemeral: current.ephemeral === true,
              codexStore: irgat ? "irgat" : undefined,
              intent: intent === "orchestrate" ? "plan" : intent,
              // A /operator user turn enables app access for this thread;
              // orchestration leads retain their separate control access.
              controlsAgents:
                operatorAccess ||
                computerAccess ||
                orchestrator.run(sessionId)?.status === "active",
              appAccess: operatorAccess || computerAccess,
              text,
              attachments: turnAttachments,
              ...(editedResend ? { onAccepted: acceptEditedResend } : {}),
              ...(freshSessionText ? { freshSessionText } : {}),
              onEvent: routeTurnEvent,
            });
      const handoffTranscript =
        wrap && !rawCommand
          ? await saveHandoffTranscript({
              session:
                sessionsRef.current.find((s) => s.id === sessionId) ?? current,
              from: wrap.from,
              to: current.harness,
              cwd: workCwd,
            })
          : undefined;
      let sendText = orchestrator.prompt(
        sessionId,
        inboxAskPrompt(
          rawCommand ? undefined : current.inboxAsk,
          wrap && !rawCommand
            ? wrapHandoffPrompt(
                wrap.text,
                wrap.from,
                turnPrompt.trim() || CONTINUE_PROMPT,
                earlier,
                handoffTranscript,
              )
            : turnPrompt,
        ),
      );
      if (irgatRotation) {
        if (current.harness === "codex" && current.providerSessionId) {
          await migrateIrgatxSession({
            sessionId,
            threadId: current.providerSessionId,
            cwd: workCwd,
            providerAccountId,
          });
        }
        await forgetHarnessSession(current.harness, sessionId);
        const fresh = (session: Session) =>
          session.id === sessionId
            ? {
                ...session,
                providerSessionId: undefined,
                context: undefined,
              }
            : session;
        current = fresh(current);
        sessionsRef.current = sessionsRef.current.map(fresh);
        setSessions((prev) => prev.map(fresh));
        saveIrgatRotation(sessionId, irgatRotation.rotation);
      }
      // The agent's soul and memory live in its folder. A native session
      // is handed them once, and memory again only when it changes.
      const irgatRecord = irgat ? irgatForSession(sessionId) : undefined;
      const agentLook = irgatRecord ? irgatLook(irgatRecord) : undefined;
      // A group seat speaks as its Irgat, so it recalls and remembers too:
      // for the room's own words, not the wrapped prompt the seat is sent.
      const groupSeat = groupSeatOf(sessionId);
      const memoryOwner =
        irgatRecord ?? (groupSeat ? findIrgat(groupSeat.irgatId) : undefined);
      const memoryQuery = groupSeat ? (groupSeat.query ?? "") : promptText;
      // Long-term recall runs while the turn is put together; a slow or
      // offline MemoryBear costs at most its short timeout and adds nothing.
      const recallsMemory =
        !!memoryOwner &&
        !rawCommand &&
        !proposalDraft &&
        !options?.internal &&
        !options?.irgatSessionCompletion;
      const memoryRecall =
        recallsMemory && memoryOwner
          ? recallForIrgatTurn({
              irgatId: memoryOwner.id,
              irgatName: irgatLook(memoryOwner).name,
              query: memoryQuery,
            })
          : Promise.resolve(null);
      if (recallsMemory && memoryOwner)
        memoryBearIrgat = {
          id: memoryOwner.id,
          name: irgatLook(memoryOwner).name,
          conversationId: groupSeat
            ? groupMemoryConversation(groupSeat.groupId)
            : sessionId,
          // Another Irgat's irgats.send is not the user speaking.
          userText: options?.fromIrgat
            ? `[Message from Irgat ${options.fromIrgat.name}]: ${memoryQuery}`
            : memoryQuery,
        };
      const agentFiles = irgatRecord
        ? await loadIrgatFiles(irgatRecord.id).catch(() => undefined)
        : undefined;
      // Who it is counts as part of its soul: a rename or a change to its
      // projects is handed over too, and so is a change to the fixed rules.
      const otherIrgats = irgatRecord
        ? listIrgats()
            .filter((other) => other.id !== irgatRecord.id)
            .map((other) => irgatLook(other).name)
        : [];
      const handedFiles = agentFiles &&
        agentLook && {
          ...agentFiles,
          soulHash: `${agentFiles.soulHash}:${agentLook.name}:${agentLook.projects
            .map((project) => project.path)
            .join(
              "|",
            )}:${otherIrgats.join("|")}:${IRGAT_PROMPT_VERSION}:${JSON.stringify(
            [
              agentLook.mailAccess ?? null,
              agentLook.abilities ?? [],
              irgatRecord ? irgatToolsAccess(irgatRecord) : null,
            ],
          )}`,
        };
      let agentPlan = handedFiles
        ? planAgentContext(sessionId, current.providerSessionId, handedFiles, {
            contextRatio: contextRatio(current.context),
          })
        : undefined;
      const handAgent = agentPlan ? agentPlan.soul : irgatFirstTurn;
      // What the app adds to the user's message rather than them.
      const appContext: string[] = [];
      let agentContextAt = -1;
      if (options?.resumeContext) appContext.push(options.resumeContext);
      if (irgatRotation) {
        appContext.push(irgatRotation.brief(sessionId));
      }
      // Habit posts land in the chat outside any turn, so the Irgat's
      // session has not seen them; the next message carries them once.
      const habitPosts = irgat ? unseenHabitPosts(current.blocks) : [];
      if (habitPosts.length) {
        appContext.push(habitPostsContext(habitPosts));
      }
      // Likewise what was said in a Live voice call since the last turn.
      const liveTurns = unseenLiveTurns(current.blocks);
      if (liveTurns.length) appContext.push(liveTurnsContext(liveTurns));
      if (options?.readAloud) appContext.push(VOICE_MODE_CONTEXT);
      // What other agents already asked the user, so this one does not ask again.
      if (
        irgat &&
        !options?.internal &&
        !options?.irgatSessionCompletion &&
        !options?.fromIrgat
      ) {
        // A specialist hears only about its own chats and projects.
        const scope = irgatRecord ? irgatContextScope(irgatRecord) : undefined;
        const waiting = waitingOnUserContext(
          sessionId,
          undefined,
          scope &&
            ((session) => scope({ sessionId: session.id, cwd: session.cwd })),
        );
        if (waiting) appContext.push(waiting);
        const outside = outsideActionsContextFor(sessionId, undefined, scope);
        if (outside) appContext.push(outside);
      }
      // What its other chats just did, so it is never a blind clone of them.
      if (irgatRecord && !rawCommand && !proposalDraft && !options?.internal) {
        const threads = siblingThreadsContext(
          irgatRecord,
          sessionId,
          sessionsRef.current,
          Date.now(),
        );
        if (threads) appContext.push(threads);
      }
      if (
        agentFiles &&
        agentLook &&
        agentPlan &&
        (agentPlan.soul || agentPlan.memory || agentPlan.state)
      ) {
        const context = irgatContext(
          agentLook,
          agentFiles,
          agentPlan,
          otherIrgats,
        );
        if (context) {
          agentContextAt = appContext.length;
          appContext.push(context);
        }
      }
      const recalled = await memoryRecall;
      if (recalled) appContext.push(recalled);
      // A command owns its arguments, and a plan proposal has a fixed shape.
      const adhdPlan =
        rawCommand || proposalDraft
          ? {}
          : planAdhdContext(
              sessionId,
              current.providerSessionId,
              adhdEnabledFor(sessionId),
              { force: !!editedResend },
            );
      if (adhdPlan.context) appContext.push(adhdPlan.context);
      const ponytailPlan =
        rawCommand ||
        proposalDraft ||
        !ponytailAppliesToSession(current, { isIrgat: irgat })
          ? {}
          : planPonytailContext(
              sessionId,
              current.providerSessionId,
              ponytailEnabledFor(sessionId),
              ponytailLevelFor(sessionId),
              { force: !!editedResend },
            );
      if (ponytailPlan.context) appContext.push(ponytailPlan.context);
      // The user's standing prompt from Settings > Chat, once per conversation.
      const standingPlan =
        rawCommand || proposalDraft
          ? {}
          : planStandingPrompt(sessionId, current.providerSessionId, {
              force: !!editedResend,
            });
      if (standingPlan.context) appContext.push(standingPlan.context);
      // The goal this chat works on: what done means, and how to report it.
      const goalPlan =
        rawCommand ||
        proposalDraft ||
        irgat ||
        current.ephemeral ||
        current.inboxAsk ||
        isFreeChatSession(current) ||
        orchestrator.forSession(sessionId)
          ? {}
          : planGoalContext(sessionId, goalFirstTurn);
      if (goalPlan.context) appContext.push(goalPlan.context);
      if (operatorCommand.matched || handAgent) {
        const cli = `${shellPath(await invoke<string>("app_cli_path"))} app`;
        appContext.push(
          `<irgat_app>\n${handAgent ? "App access is always enabled in this thread." : "The user's Operator command enables app access in this thread, including later turns without the command."} You can start session tabs or split session panes right or down, list and create project worktrees, choose a new session's checkout, read, continue, stop, archive or delete other project sessions, save unsent drafts, organize session folders, and read or write saved notes through its local CLI. Run \`${cli} --help\` when you need the exact commands and JSON fields. When reading another session, start with its latest two or three user/assistant exchanges. Request older exchanges with nextBefore or a larger excerpt only if needed. The CLI uses a session credential already in your environment; never print it. New sessions inherit this session's permission mode unless runtimeMode is set explicitly. For a new session with a draft, call sessions.start with its prompt and draft:true; do not submit a seed prompt. The returned ID can be used as besideSessionId to split its pane again or moved into a folder immediately. A normal sessions.start submits its prompt but returns after acceptance, so do not wait for that agent to finish before organizing it.\n</irgat_app>`,
        );
      }
      // Orchestration sessions carry no app credential, so only ordinary
      // sessions hear about code search, once each, in indexed projects.
      if (
        !rawCommand &&
        !orchestrator.forSession(sessionId) &&
        (await claimCodeSearchHint(sessionId, workCwd))
      ) {
        const cli = `${shellPath(await invoke<string>("app_cli_path"))} app`;
        appContext.push(codeSearchContext(cli));
      }
      // Any chat can ask for a secret without seeing it; it hears how once.
      if (
        !rawCommand &&
        !orchestrator.forSession(sessionId) &&
        claimSecretsHint(sessionId)
      ) {
        const cli = `${shellPath(await invoke<string>("app_cli_path"))} app`;
        appContext.push(secretsContext(cli));
      }
      // Any chat can see and use the Browser; it hears how once, and
      // hears about the page beside it whenever that page changes.
      if (!rawCommand && !orchestrator.forSession(sessionId)) {
        if (claimBrowserToolsHint(sessionId)) {
          const cli = `${shellPath(await invoke<string>("app_cli_path"))} app`;
          appContext.push(browserToolsContext(cli));
        }
        // Only the chat on screen is beside the page; a hidden run never is.
        const browserPage =
          !current.ephemeral &&
          !isHiddenRun(sessionId) &&
          sessionId === activeSessionIdRef.current
            ? claimBrowserPage(sessionId)
            : null;
        if (browserPage) {
          // A slow page only costs the excerpt, never the message.
          const excerpt = await Promise.race([
            browserPageExcerpt(PAGE_EXCERPT_CHARS).catch(() => null),
            new Promise<null>((resolve) => setTimeout(resolve, 1500, null)),
          ]);
          appContext.push(browserPageContext(browserPage, excerpt));
        }
      }
      // Any chat can read with the user's own command-line tools; it
      // hears which are installed, once.
      // An Irgat (its runs, seats and the chats it starts too) hears of
      // them only with Tools access.
      const toolsOwner =
        irgatRecord ?? findIrgat(owningIrgatId(sessionId) ?? "");
      if (
        !rawCommand &&
        !orchestrator.forSession(sessionId) &&
        (!toolsOwner || irgatToolsAccess(toolsOwner) === "all") &&
        claimMacToolsHint(sessionId)
      ) {
        const tools = macToolsContext(
          `${shellPath(await invoke<string>("app_cli_path"))} app`,
          await installedMacTools(),
        );
        if (tools) appContext.push(tools);
      }
      // A chat started from the Mail page hears about its thread once per
      // provider conversation, and only once this turn was dispatched.
      const mailHintProvider = current.providerSessionId;
      const mailLink =
        rawCommand || orchestrator.forSession(sessionId)
          ? null
          : await peekMailHint(sessionId, mailHintProvider);
      if (mailLink) {
        const cli = `${shellPath(await invoke<string>("app_cli_path"))} app`;
        appContext.push(mailContext(cli, mailLink));
      }
      // A Irgat reads who it is ahead of the message, so it never takes it
      // for something the user pasted. A command must stay first.
      const baseText = sendText;
      if (irgat && !rawCommand) sendText = irgatTurn(sendText, appContext);
      // A group seat's turn ends on what it is asked; the context goes before.
      else if (groupSeat)
        sendText = placeGroupTurnContext(sendText, appContext);
      else if (appContext.length) sendText += `\n\n${appContext.join("\n\n")}`;
      // Stopped while the turn was being put together (memory recall, files,
      // the browser page): it must not reach the provider at all.
      if (turnGen.current.get(sessionId) !== gen) {
        memoryBearIrgat = undefined;
        recoverEditedResend();
        return;
      }
      // Rust holds the mailboxes this chat may reach, for every turn: the
      // policy its Irgat has now, whatever changed since the last one.
      const mailOwner =
        irgatRecord ?? findIrgat(hiddenRunIrgat(sessionId) ?? "");
      if (mailOwner) {
        await setSessionMailAccess(sessionId, irgatMailAccess(mailOwner));
        // And the projects and app areas it may reach (irgat_scope.rs).
        await bindIrgatSessionScope(sessionId, mailOwner, mainIrgatId());
      }
      // Claude may find the resumed conversation gone and retry in a fresh
      // one: that one gets the whole soul and the chat so far, not just this
      // message. A turn that already starts fresh never needs it.
      const freshText =
        rawCommand || irgatRotation
          ? undefined
          : () => {
              const context = [...appContext];
              if (agentFiles && agentLook && agentPlan && !agentPlan.soul) {
                const full = { soul: true, memory: true, state: true };
                const whole = irgatContext(
                  agentLook,
                  agentFiles,
                  full,
                  otherIrgats,
                );
                if (whole) {
                  if (agentContextAt >= 0) context[agentContextAt] = whole;
                  else context.push(whole);
                  agentPlan = full;
                }
              }
              const restart = restartRotation(
                { blocks: current.blocks },
                irgat ? loadIrgatRotation(sessionId) : undefined,
                Date.now(),
              );
              if (restart && irgat)
                saveIrgatRotation(sessionId, restart.rotation);
              const brief = restart?.brief(irgat ? sessionId : undefined);
              if (irgat)
                return irgatTurn(
                  baseText,
                  brief ? [brief, ...context] : context,
                );
              if (groupSeat)
                return placeGroupTurnContext(
                  baseText,
                  brief ? [brief, ...context] : context,
                );
              return [brief, baseText, ...context].filter(Boolean).join("\n\n");
            };
      await sendTurn(sendText, prepared, freshText);
      if (mailLink) markMailHintSent(sessionId, mailHintProvider);
      if (adhdPlan.state && !providerFailureSeen) {
        recordAdhdContext(
          sessionId,
          sessionsRef.current.find((session) => session.id === sessionId)
            ?.providerSessionId ?? current.providerSessionId,
          adhdPlan.state,
        );
      }
      if (ponytailPlan.state && !providerFailureSeen) {
        recordPonytailContext(
          sessionId,
          sessionsRef.current.find((session) => session.id === sessionId)
            ?.providerSessionId ?? current.providerSessionId,
          ponytailPlan.state,
          ponytailPlan.level,
        );
      }
      if (goalPlan.version && !providerFailureSeen)
        recordGoalContext(sessionId, goalPlan.version);
      if (standingPlan.version && !providerFailureSeen) {
        recordStandingPrompt(
          sessionId,
          sessionsRef.current.find((session) => session.id === sessionId)
            ?.providerSessionId ?? current.providerSessionId,
          standingPlan.version,
        );
      }
      if (agentFiles) {
        recordAgentContext(
          sessionId,
          sessionsRef.current.find((session) => session.id === sessionId)
            ?.providerSessionId ?? current.providerSessionId,
          handedFiles ?? agentFiles,
          agentPlan,
        );
      }
      acceptEditedResend();
      if (proposalDraft && !providerFailureSeen) {
        completedProposal = await completeOrRepairOrchestrationProposal(
          proposalDraft,
          nativeProposalText || proposalText,
          async (repairPrompt) => {
            proposalText = "";
            nativeProposalText = "";
            await sendTurn(repairPrompt, []);
            if (providerFailureSeen)
              throw new Error(
                controlOutcome.error ??
                  "The lead could not repair the proposal.",
              );
            return nativeProposalText || proposalText;
          },
          () =>
            turnGen.current.get(sessionId) === gen &&
            !isProviderFailureText(nativeProposalText || proposalText),
        );
      }
      if (turnGen.current.get(sessionId) !== gen) return;
      if (wrap) {
        setSessions((prev) =>
          prev.map((s) => {
            if (s.id !== sessionId) return s;
            const ready = isPreparingHandoff(s)
              ? completeHandoff(s, wrap.text)
              : s;
            // A command owns its arguments; deliver the recap with the next chat prompt.
            // A failed turn keeps it pending so the retry still carries it.
            return rawCommand || providerFailureSeen
              ? ready
              : consumeHandoff(ready);
          }),
        );
      }
      buildSucceeded = true;
    } catch (error: unknown) {
      recoverEditedResend();
      if (turnGen.current.get(sessionId) !== gen) return;
      if (wrap) revealHandoff(wrap.text);
      const message =
        error instanceof Error
          ? error.message
          : String(error) || `${current.harness} adapter failed`;
      controlOutcome.error = message;
      if (!providerFailureSeen) {
        enqueueHarnessEvent(sessionId, {
          type: "session.error",
          message,
        });
      }
      providerFailureSeen = true;
    } finally {
      // A failed provider can leave its process writing after the event
      // stream ends. Stop it before recording the final workspace state.
      if (providerFailureSeen && turnGen.current.get(sessionId) === gen) {
        await stopHarnessSession(current.harness, sessionId).catch(
          () => undefined,
        );
      }
      if (checkpointTurnId) {
        await finishSessionTurn(sessionId, workCwd, {
          turnId: checkpointTurnId,
        });
      }
      if (turnGen.current.get(sessionId) !== gen) return;
      flushHarnessEvents();
      controlOutcome = {
        status:
          providerFailureSeen ||
          isProviderFailureText(controlText) ||
          !buildSucceeded
            ? "failed"
            : "completed",
        text: controlText.trim(),
        ...(providerFailureSeen ? { error: controlOutcome.error } : {}),
      };
      // The provider answered in full, so whatever held it is over.
      if (controlOutcome.status === "completed")
        usageLimitRegistry.noteSuccess(
          current.harness,
          providerAccountId,
          turnStartedAt,
        );
      await flushSessionCheckpoint(sessionId);
      setSessions((prev) =>
        prev.map((s) => {
          if (s.id !== sessionId) return s;
          const stopped = stopStreaming(s);
          const providerFailed =
            providerFailureSeen ||
            isProviderFailureText(lastAssistantTextInTurn(stopped));
          const finalized =
            proposalDraft && proposalId
              ? withOrchestrationProposal(
                  stopped,
                  proposalId,
                  completedProposal && !providerFailed && buildSucceeded
                    ? completedProposal
                    : completeOrchestrationProposal(
                        proposalDraft,
                        nativeProposalText || proposalText,
                        providerFailed || !buildSucceeded
                          ? (controlOutcome.error ??
                              "The lead could not finish planning.")
                          : undefined,
                      ),
                )
              : intent === "plan" && !nativePlanSeen && !providerFailed
                ? promoteLastAssistantToPlan(stopped, planEventKey)
                : stopped;
          return approvedPlan && intent === "build"
            ? withPlanStatus(
                finalized,
                approvedPlan.id,
                buildSucceeded && !providerFailed ? "built" : "ready",
              )
            : finalized;
        }),
      );
      // Next tick: the flush above has rendered by then, so the banner
      // quotes the reply's final text rather than the previous batch.
      window.setTimeout(() => {
        const finished = sessionsRef.current.find((s) => s.id === sessionId);
        const visible = sessionId === activeSessionIdRef.current;
        // A habit's hidden run speaks through its Irgat's chat instead,
        // and so does a session whose result its Irgat reports.
        const irgatReports = takeIrgatReport(sessionId);
        if (finished && !isHiddenRun(sessionId) && !irgatReports)
          void announceSessionFinished(finished, visible);
        // Remembered in the background; the next turn never waits on it.
        // A newer turn already owns the transcript: its reply is not this prompt's.
        if (
          finished &&
          memoryBearIrgat &&
          controlOutcome.status === "completed" &&
          turnGen.current.get(sessionId) === gen
        )
          void ingestIrgatTurn({
            irgatId: memoryBearIrgat.id,
            irgatName: memoryBearIrgat.name,
            sessionId: memoryBearIrgat.conversationId,
            userText: memoryBearIrgat.userText,
            assistantText: lastAssistantTextInTurn(finished),
          });
      }, 0);
      notifyReviewChanged(sessionId);
      notifyGitChanged(workCwd);
      nudgeWorkspace(workCwd);
      nudgeWatchedFiles();
      window.setTimeout(() => nudgeWatchedFiles(), 150);
    }
  })()
    .catch((error: unknown) => {
      controlOutcome = {
        status: "failed",
        text: controlText,
        error: error instanceof Error ? error.message : String(error),
      };
      if (turnGen.current.get(sessionId) === gen) {
        enqueueHarnessEvent(sessionId, {
          type: "session.error",
          message: controlOutcome.error!,
        });
        flushHarnessEvents();
        setSessions((prev) =>
          prev.map((session) => {
            if (session.id !== sessionId) return session;
            const stopped = {
              ...stopStreaming(session),
              worktreePreparing: undefined,
            };
            return proposalId && proposalDraft
              ? withOrchestrationProposal(
                  stopped,
                  proposalId,
                  completeOrchestrationProposal(
                    proposalDraft,
                    "",
                    controlOutcome.error,
                  ),
                )
              : stopped;
          }),
        );
      }
    })
    .finally(() => {
      editedResend?.reject();
      if (editedResend) editedResends.finish(sessionId);
      options?.onSettled?.(
        turnGen.current.get(sessionId) !== gen
          ? { status: "cancelled", text: controlText }
          : controlOutcome,
      );
      if (turnGen.current.get(sessionId) !== gen) return;
      const ended = sessionsRef.current.find((s) => s.id === sessionId);
      const gate = ended
        ? resolveCompletionGate(
            loadProjectGate(ended.cwd),
            loadSessionGate(sessionId),
          )
        : null;
      const shouldAutoReview =
        !!ended &&
        !!autoReview &&
        autoReviewAppliesToTurn({
          completed: controlOutcome.status === "completed",
          sessionId,
          ephemeral: !!ended.ephemeral,
          inboxAsk: !!ended.inboxAsk,
          habitRun: isHiddenRun(sessionId),
          managed: !!options?.managed,
          appRequest: !!options?.appRequestId,
          plan: intent === "plan",
          orchestration: !!proposalId,
        });
      if (
        ended &&
        gate &&
        gateAppliesToTurn({
          completed: controlOutcome.status === "completed",
          remote: false,
          ephemeral: !!ended.ephemeral,
          inboxAsk: !!ended.inboxAsk,
          habitRun: isHiddenRun(sessionId),
          managed: !!options?.managed,
          appRequest: !!options?.appRequestId,
          plan: intent === "plan",
          orchestration: !!proposalId,
        })
      ) {
        void completionGate
          .afterTurn({
            sessionId,
            turn: gen,
            cwd: sessionWorkCwd(ended),
            gate,
            bounce: !!options?.completionGateBounce,
          })
          .then(() => {
            if (
              shouldAutoReview &&
              turnGen.current.get(sessionId) === gen &&
              completionGateStatus(sessionId)?.state === "verified"
            ) {
              void autoReview?.afterTurn({
                sessionId,
                turn: gen,
                projectCwd: ended.cwd,
                workCwd: sessionWorkCwd(ended),
                title: ended.title,
                bounce: !!options?.autoReviewBounce,
              });
            }
          });
      } else {
        if (options?.completionGateBounce) {
          completionGate.clear(sessionId);
        }
        if (shouldAutoReview && ended) {
          void autoReview?.afterTurn({
            sessionId,
            turn: gen,
            projectCwd: ended.cwd,
            workCwd: sessionWorkCwd(ended),
            title: ended.title,
            bounce: !!options?.autoReviewBounce,
          });
        }
      }
      // Remember what this turn did outside the Mac, for every Irgat to see.
      if (ended && controlOutcome.status !== "cancelled") {
        let start = ended.blocks.length;
        for (let i = ended.blocks.length - 1; i >= 0; i--) {
          const block = ended.blocks[i];
          if (block.role === "user" && !block.internal) {
            start = i + 1;
            break;
          }
        }
        const owner =
          irgatForSession(sessionId) ??
          findIrgat(hiddenRunIrgat(sessionId) ?? "");
        // Who spent this turn, for each Irgat's share of the plan.
        recordUsage({
          at: Date.now(),
          harness: ended.harness,
          accountId: holdAccountId(
            ended.harness,
            ended.providerAccountId,
            ended.cwd,
          ),
          ...(owner ? { irgatId: owner.id } : {}),
          name: owner ? irgatLook(owner).name : ended.title || "Chats",
          weight: turnWeight(lastTurnMetrics(ended.blocks)),
        });
        recordOutsideActions(
          outsideActionsIn(
            ended.blocks.slice(start),
            owner ? irgatLook(owner).name : ended.title || "A chat",
            sessionId,
            sessionWorkCwd(ended),
            undefined,
            owner?.id ?? owningIrgatId(sessionId),
          ),
        );
      }
      // An Irgat that ended on "I'll check…" gets one hidden nudge.
      if (
        ended &&
        controlOutcome.status === "completed" &&
        !ended.ephemeral &&
        !isHiddenRun(sessionId) &&
        !options?.managed &&
        !options?.appRequestId &&
        isIrgatSession(sessionId)
      ) {
        const nudge = followThroughNudge(ended.blocks);
        if (nudge)
          void Promise.resolve(
            submitSessionRef.current(sessionId, nudge, [], { internal: true }),
          ).catch(() => undefined);
      }
    });
  return true;
}

export type RemoveHistorySessionContext = {
  removingSessionIds: RefObject<Set<string>>;
  switchingWorktrees: RefObject<Map<string, string>>;
  deleteConfirmationPending: RefObject<boolean>;
  sessionsRef: RefObject<Session[]>;
  history: SessionSummary[];
  setSessionDeleteDialog: Dispatch<
    SetStateAction<
      | {
          title: string;
          unusedWorktree?: string;
          resolve: (choice: SessionDeleteChoice) => void;
        }
      | undefined
    >
  >;
  invalidateLoadedSession: (sessionId: string) => void;
  persistence: RefObject<SessionPersistence>;
  tabCloseScope: "project";
  sidebarCwd: string;
  tabsRef: RefObject<WorkspaceTab[]>;
  activeTabIdRef: RefObject<string>;
  dirtyFilesRef: RefObject<Set<string>>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  loadedSessionCache: RefObject<Map<string, Session>>;
  sessionLoads: RefObject<Map<string, Promise<Session | null>>>;
  setHistory: Dispatch<SetStateAction<SessionSummary[]>>;
  setStoredLinkedSessions: Dispatch<SetStateAction<SessionSummary[]>>;
  setDirtyFiles: Dispatch<SetStateAction<Set<string>>>;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
  activateTab: (
    id: string,
    paneId?: string,
    reason?: "session" | "workspace",
  ) => void;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
  refreshHistory: (cwd: string) => Promise<void>;
  stopSessionForRemoval: (sessionId: string) => Promise<Session | undefined>;
  onRemoveWorktree: (
    cwd: string,
    path: string,
    force: boolean,
    keepSessions?: boolean,
  ) => Promise<void>;
};

export async function removeHistorySession(
  ctx: RemoveHistorySessionContext,
  sessionId: string,
  mode: "archive" | "delete",
  skipDeleteConfirm = false,
  origin: "ui" | "cli" = "ui",
): Promise<boolean> {
  const {
    removingSessionIds,
    switchingWorktrees,
    deleteConfirmationPending,
    sessionsRef,
    history,
    setSessionDeleteDialog,
    invalidateLoadedSession,
    persistence,
    tabCloseScope,
    sidebarCwd,
    tabsRef,
    activeTabIdRef,
    dirtyFilesRef,
    setSessions,
    loadedSessionCache,
    sessionLoads,
    setHistory,
    setStoredLinkedSessions,
    setDirtyFiles,
    setTabs,
    activateTab,
    setComposerFocused,
    refreshHistory,
    stopSessionForRemoval,
    onRemoveWorktree,
  } = ctx;
  if (
    removingSessionIds.current.has(sessionId) ||
    switchingWorktrees.current.has(sessionId) ||
    deleteConfirmationPending.current
  )
    return false;
  const open = sessionsRef.current.find((session) => session.id === sessionId);
  const summary = history.find((entry) => entry.id === sessionId);
  const seed = open ?? summary;
  const label = seed
    ? sessionDisplayTitle(seed.title, seed.harness)
    : "this session";
  removingSessionIds.current.add(sessionId);
  let deleteWorktreePath: string | undefined;
  if (mode === "delete" && !skipDeleteConfirm) {
    deleteConfirmationPending.current = true;
    let unusedWorktree: string | undefined;
    if (seed?.worktreeCwd) {
      try {
        const { worktrees } = await listWorktrees(seed.cwd);
        const tree = worktrees.find(
          (entry) => pathKey(entry.path) === pathKey(seed.worktreeCwd!),
        );
        if (
          tree &&
          !tree.isMain &&
          !tree.locked &&
          tree.branch &&
          worktreeSessionIds(tree, sessionsRef.current).every(
            (id) => id === sessionId,
          )
        )
          unusedWorktree = tree.path;
      } catch {
        // A failed lookup must never offer filesystem cleanup.
      }
    }
    // Deleting can't be undone, so it always asks, like chats and Irgats.
    const choice = await new Promise<SessionDeleteChoice>((resolve) => {
      setSessionDeleteDialog({ title: label, unusedWorktree, resolve });
    });
    deleteConfirmationPending.current = false;
    if (!choice.confirmed) {
      removingSessionIds.current.delete(sessionId);
      return false;
    }
    if (choice.deleteWorktree) deleteWorktreePath = unusedWorktree;
  }
  invalidateLoadedSession(sessionId);
  persistence.current.pending.delete(sessionId);
  try {
    const remover = createSessionRemover({
      mode,
      preserveOpenFiles: origin === "cli",
      scope: tabCloseScope,
      replacement: {
        harness: seed?.harness ?? "cursor",
        cwd: seed?.cwd ?? sidebarCwd,
        model: seed?.model,
        runtimeMode: seed?.runtimeMode,
        modelSettings: open?.modelSettings,
      },
      workspace: {
        snapshot: () => ({
          tabs: tabsRef.current,
          sessions: sessionsRef.current,
          activeTabId: activeTabIdRef.current,
          dirtyFiles: dirtyFilesRef.current,
        }),
        apply: (change) => {
          if (change.type === "stopped") {
            const next = sessionsRef.current.map((session) =>
              session.id === sessionId ? change.session : session,
            );
            sessionsRef.current = next;
            setSessions(next);
            return;
          }

          if (change.type === "orchestrationReleased") {
            const released = sessionsRef.current.map((session) =>
              releaseOrchestrationWorker(session, change.leadId),
            );
            sessionsRef.current = released;
            setSessions(released);
            for (const [id, cached] of loadedSessionCache.current) {
              if (releaseOrchestrationWorker(cached, change.leadId) !== cached)
                invalidateLoadedSession(id);
            }
            // Pending reads may still carry the deleted lead's ownership.
            for (const id of sessionLoads.current.keys()) {
              invalidateLoadedSession(id);
            }
            for (const [id, pending] of persistence.current.pending) {
              persistence.current.pending.set(
                id,
                releaseOrchestrationWorker(pending, change.leadId),
              );
            }
            const releaseSummary = (entry: SessionSummary) =>
              entry.orchestrationLeadId === change.leadId
                ? { ...entry, orchestrationLeadId: undefined }
                : entry;
            setHistory((current) => current.map(releaseSummary));
            setStoredLinkedSessions((current) => current.map(releaseSummary));
            return;
          }

          const { removal } = change;
          persistence.current.lastPersisted.delete(sessionId);
          persistence.current.pending.delete(sessionId);
          const closingFiles = filesInWorkspaceTabs(removal.closedTabs);
          setDirtyFiles((current) => {
            const next = new Set(current);
            for (const file of closingFiles) next.delete(file.id);
            return next;
          });
          sessionsRef.current = removal.sessions;
          tabsRef.current = removal.tabs;
          setSessions(removal.sessions);
          setTabs(removal.tabs);
          if (removal.activeTabId !== activeTabIdRef.current) {
            activateTab(removal.activeTabId);
          }
          const activeTab = removal.tabs.find(
            (tab) => tab.id === removal.activeTabId,
          );
          setComposerFocused(
            removal.sessions.some(
              (session) => session.id === activeTab?.focusedId,
            ),
          );
          if (change.mode === "archive") {
            if (change.session && shouldPersistSession(change.session)) {
              rememberLoadedSession(loadedSessionCache.current, change.session);
            }
            const archived =
              change.savedSummary ??
              summary ??
              (change.session && summaryFromSession(change.session));
            if (archived) {
              setHistory((current) =>
                mergeHistorySummary(current, {
                  ...archived,
                  archived: true,
                }),
              );
            }
          } else {
            setHistory((current) =>
              current.filter((entry) => entry.id !== sessionId),
            );
            void refreshHistory(sidebarCwd);
          }
        },
      },
      confirm: async (closedTabs, removalMode) => {
        if (origin === "cli") return true;
        const files = filesInWorkspaceTabs(closedTabs);
        const unsaved = files.some(
          (file) => isFilesystemTab(file) && dirtyFilesRef.current.has(file.id),
        );
        if (
          unsaved &&
          !(await confirmDiscardUnsaved(
            `${removalMode === "archive" ? "Archive" : "Delete"} this conversation with unsaved files?`,
          ))
        )
          return false;
        const terminals = files.filter((file) => file.terminal);
        return (
          terminals.length === 0 || (await confirmCloseTerminals(terminals))
        );
      },
      stop: stopSessionForRemoval,
    });
    const removed = await remover.remove(sessionId);
    if (removed) forgetConversations([sessionId]);
    // An Irgat's child chat leaves (or moves within) its rail list too.
    if (removed) syncIrgatChildRemoval(sessionId, mode);
    if (removed && deleteWorktreePath && seed) {
      try {
        await onRemoveWorktree(seed.cwd, deleteWorktreePath, false);
      } catch (error) {
        void message(
          `The session was deleted. Its worktree was kept.\n\n${String(error)}\n\nYou can manage it in Settings → Worktrees.`,
          { title: "Irgatos", kind: "warning" },
        );
      }
    }
    return removed;
  } catch (error) {
    if (origin === "cli") throw error;
    const detail = error instanceof Error ? error.message : String(error);
    void message(`Could not ${mode} this conversation.\n\n${detail}`, {
      title: "Irgatos",
      kind: "error",
    });
    return false;
  } finally {
    removingSessionIds.current.delete(sessionId);
  }
}

export type RunSideQuestionContext = {
  updateBtwThread: (
    sessionId: string,
    userBlockId: string,
    threadId: string,
    update: (thread: BtwThread | undefined) => BtwThread | undefined,
  ) => Session | undefined;
  btwRequestsRef: RefObject<
    Map<string, { sessionId: string; controller: AbortController }>
  >;
};

export function runSideQuestion(
  ctx: RunSideQuestionContext,
  input: {
    sessionId: string;
    userBlockId: string;
    source: Session;
    thread: BtwThread;
    harness: HarnessId;
  },
) {
  const { updateBtwThread, btwRequestsRef } = ctx;
  const harness = input.harness;
  if (!supportsBtwHarness(harness)) return;
  const cwd = sessionWorkCwd(input.source);
  const model = nativeModelId(input.thread.model ?? input.source.model).trim();
  if (!cwd || cwd === "~") {
    updateBtwThread(
      input.sessionId,
      input.userBlockId,
      input.thread.id,
      (thread) =>
        thread
          ? {
              ...thread,
              status: "error",
              updatedAt: Date.now(),
              error:
                "A project working directory is required for this question.",
            }
          : undefined,
    );
    return;
  }
  if (!model && harness === "codex") {
    updateBtwThread(
      input.sessionId,
      input.userBlockId,
      input.thread.id,
      (thread) =>
        thread
          ? {
              ...thread,
              status: "error",
              updatedAt: Date.now(),
              error: "The selected Codex model is unavailable.",
            }
          : undefined,
    );
    return;
  }

  let prompt: string;
  try {
    prompt = buildBtwPrompt({
      blocks: input.source.blocks,
      thread: input.thread,
      cwd,
    });
  } catch (error) {
    updateBtwThread(
      input.sessionId,
      input.userBlockId,
      input.thread.id,
      (thread) =>
        thread
          ? {
              ...thread,
              status: "error",
              updatedAt: Date.now(),
              error:
                error instanceof Error
                  ? error.message
                  : "The completed turn is no longer available.",
            }
          : undefined,
    );
    return;
  }

  const key = `${input.sessionId}:${input.thread.id}`;
  btwRequestsRef.current.get(key)?.controller.abort();
  const controller = new AbortController();
  btwRequestsRef.current.set(key, {
    sessionId: input.sessionId,
    controller,
  });

  const userMessageId =
    input.thread.messages[input.thread.messages.length - 1]?.id ??
    input.thread.id;
  const responseModel = model || input.source.model;

  void runHarnessTextPrompt({
    harness,
    cwd,
    providerAccountId: input.source.providerAccountId,
    model: model || undefined,
    modelSettings: input.thread.modelSettings ?? input.source.modelSettings,
    ephemeral: false,
    codexStore: isIrgatSession(input.source.id) ? "irgat" : undefined,
    threadId: input.thread.providerThreadId,
    onThreadId: (providerThreadId) => {
      if (controller.signal.aborted) return;
      updateBtwThread(
        input.sessionId,
        input.userBlockId,
        input.thread.id,
        (thread) =>
          thread && thread.providerThreadId !== providerThreadId
            ? {
                ...thread,
                providerThreadId,
                updatedAt: Date.now(),
              }
            : thread,
      );
    },
    onEvent: (event) => {
      if (controller.signal.aborted) return;
      updateBtwThread(
        input.sessionId,
        input.userBlockId,
        input.thread.id,
        (thread) =>
          thread?.status === "running"
            ? {
                ...thread,
                updatedAt: Date.now(),
                pendingBlocks: applyBtwHarnessEvent(
                  thread.pendingBlocks ?? [],
                  event,
                  harness,
                  responseModel,
                  userMessageId,
                ),
              }
            : undefined,
      );
    },
    intent: "plan",
    prompt,
    signal: controller.signal,
  })
    .then((output) => {
      if (controller.signal.aborted) return;
      const text = output.trim();
      if (!text) {
        throw new Error(
          `${HARNESS_TITLE[harness]} returned an empty side answer.`,
        );
      }
      updateBtwThread(
        input.sessionId,
        input.userBlockId,
        input.thread.id,
        (thread) => {
          if (!thread) return undefined;
          const pendingBlocks = thread.pendingBlocks ?? [];
          const blocks =
            pendingBlocks.length > 0
              ? sealBtwResponseBlocks(
                  pendingBlocks,
                  harness,
                  responseModel,
                  userMessageId,
                )
              : undefined;
          return {
            ...thread,
            status: "ready",
            updatedAt: Date.now(),
            pendingBlocks: undefined,
            messages: [
              ...thread.messages,
              {
                id: crypto.randomUUID(),
                role: "assistant",
                text,
                createdAt: Date.now(),
                ...(blocks?.length ? { blocks } : {}),
              },
            ],
            error: undefined,
          };
        },
      );
    })
    .catch((error: unknown) => {
      if (controller.signal.aborted) return;
      const message =
        error instanceof Error
          ? error.message
          : `${HARNESS_TITLE[harness]} could not answer this side question.`;
      updateBtwThread(
        input.sessionId,
        input.userBlockId,
        input.thread.id,
        (thread) =>
          thread
            ? {
                ...thread,
                status: "error",
                updatedAt: Date.now(),
                pendingBlocks: undefined,
                error: message,
              }
            : undefined,
      );
    })
    .finally(() => {
      if (btwRequestsRef.current.get(key)?.controller === controller) {
        btwRequestsRef.current.delete(key);
      }
    });
}

export type LaunchAutomationRunContext = {
  heldAutomationRuns: RefObject<
    Map<
      string,
      {
        automation: Automation;
        run: AutomationRun;
        prompt: string;
        sourceWorkItem?: LinkedWorkItem;
      }
    >
  >;
  automationSessionReservations: RefObject<Set<string>>;
  ensureOpenSession: (sessionId: string) => Promise<Session | null>;
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  appendTab: (tab: WorkspaceTab, cwd?: string) => void;
  setActiveTabId: (id: string) => void;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
  tabsRef: RefObject<WorkspaceTab[]>;
  focusOpenSession: (sessionId: string) => boolean;
  setSearchViewOpen: Dispatch<SetStateAction<boolean>>;
  setInboxViewOpen: Dispatch<SetStateAction<boolean>>;
  setNotesViewOpen: Dispatch<SetStateAction<boolean>>;
  setAutomationsViewOpen: Dispatch<SetStateAction<boolean>>;
  setKanbanViewOpen: Dispatch<SetStateAction<boolean>>;
  setFleetViewOpen: (open: boolean) => void;
  setSidebarTab: (tab: SidebarTabId, project?: string) => void;
  submitSession: (
    sessionId: string,
    text: string,
    attachments?: Attachment[],
    options?: SubmitOptions,
  ) => SubmissionAcceptance;
};

export async function launchAutomationRun(
  ctx: LaunchAutomationRunContext,
  automation: Automation,
  run: AutomationRun,
  reveal = false,
  prompt = run.prompt ?? automation.prompt,
  sourceWorkItem?: LinkedWorkItem,
  force = false,
) {
  const {
    heldAutomationRuns,
    automationSessionReservations,
    ensureOpenSession,
    sessionsRef,
    setSessions,
    appendTab,
    setActiveTabId,
    setComposerFocused,
    tabsRef,
    focusOpenSession,
    setSearchViewOpen,
    setInboxViewOpen,
    setNotesViewOpen,
    setAutomationsViewOpen,
    setKanbanViewOpen,
    setFleetViewOpen,
    setSidebarTab,
    submitSession,
  } = ctx;
  // A scheduled run whose provider is out of quota waits, still pending,
  // for the reset instead of failing. A manual run is the user's call.
  if (!force && run.trigger !== "manual") {
    const accountId = holdAccountId(
      automation.harness,
      undefined,
      automation.cwd,
    );
    if (usageLimitRegistry.get(automation.harness, accountId)) {
      const id = automationHoldId(run.id);
      heldAutomationRuns.current.set(id, {
        automation,
        run,
        prompt,
        ...(sourceWorkItem ? { sourceWorkItem } : {}),
      });
      usageLimitRegistry.holdWork({
        id,
        kind: "automation",
        harness: automation.harness,
        accountId,
        label: automation.name,
        ownerId: automation.id,
      });
      return;
    }
  }
  let reservationId: string | undefined;
  let releaseAfterSettle = false;
  const releaseReservation = () => {
    if (!reservationId) return;
    automationSessionReservations.current.delete(reservationId);
    reservationId = undefined;
  };
  try {
    // Claim it: one window executes a run, and only while its automation
    // still exists and is on. A run that waited starts with the
    // automation's current settings; an Inbox event run keeps its own
    // prompt, written for that event.
    const started = await startAutomationRun(run.id);
    if (!started) return;
    automation = started.automation;
    if (run.trigger !== "event") prompt = automation.prompt;
    run = started.run;
    const eventRun = run.trigger === "event";
    const linkedWorkItem =
      sourceWorkItem ?? linkedWorkItemFromAutomationEvent(run);
    // Continue the last run: from history when its tab was closed.
    const previous =
      automation.reuseSession &&
      automation.lastSessionId &&
      automation.workspaceMode !== "worktree"
        ? await ensureOpenSession(automation.lastSessionId).catch(() => null)
        : undefined;
    const continuing = previousConversation(
      automation,
      previous,
      automationSessionReservations.current,
    );
    if (continuing.kind === "busy") {
      await updateAutomationRun(run.id, "skipped", {
        error: continuing.reason,
      });
      return;
    }
    const startNote = continuing.kind === "new" ? continuing.note : undefined;
    let session = continuing.kind === "reuse" ? continuing.session : undefined;

    if (!session) {
      session = {
        ...newSession(
          automation.harness,
          automation.cwd,
          automation.model,
          automation.runtimeMode,
          automation.modelSettings,
        ),
        title: eventRun
          ? HARNESS_LABEL[automation.harness]
          : formatSessionTitle(automation.harness, automation.name),
        automationId: automation.id,
        ...(linkedWorkItem ? { linkedWorkItem } : {}),
        ...(automation.workspaceMode === "worktree"
          ? { workspaceMode: "worktree" as const, worktreeBase: "HEAD" }
          : automation.workspaceMode === "existing" && automation.worktreeCwd
            ? { worktreeCwd: automation.worktreeCwd }
            : {}),
      };
      const nextSessions = [...sessionsRef.current, session];
      sessionsRef.current = nextSessions;
      setSessions(nextSessions);
      const tab = newTab(session.id);
      appendTab(tab, automation.cwd);
      if (reveal) {
        setActiveTabId(tab.id);
        setComposerFocused(false);
      }
    } else {
      const stamped = {
        ...session,
        automationId: automation.id,
        model: automation.model,
        modelSettings: automation.modelSettings ?? {},
        runtimeMode: automation.runtimeMode,
        ...(linkedWorkItem ? { linkedWorkItem } : {}),
      };
      session = stamped;
      const nextSessions = sessionsRef.current.map((entry) =>
        entry.id === stamped.id ? stamped : entry,
      );
      sessionsRef.current = nextSessions;
      setSessions(nextSessions);
      const reusedId = session.id;
      if (
        !tabsRef.current.some((tab) => leafIds(tab.layout).includes(reusedId))
      ) {
        const tab = newTab(reusedId);
        appendTab(tab, automation.cwd);
        if (reveal) {
          setActiveTabId(tab.id);
          setComposerFocused(false);
        }
      } else if (reveal) {
        focusOpenSession(session.id);
      }
    }

    reservationId = session.id;
    automationSessionReservations.current.add(session.id);

    if (automation.sessionFolderId && looksLikeProject(automation.cwd)) {
      saveSessionFolders(
        automation.cwd,
        placeSessionInFolder(loadSessionFolders(automation.cwd), session.id, {
          kind: "existing",
          folderId: automation.sessionFolderId,
        }),
      );
    }

    if (reveal) {
      setSearchViewOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setKanbanViewOpen(false);
      setFleetViewOpen(false);
      setSidebarTab("sessions", session.cwd);
    }

    await updateAutomationRun(run.id, "running", {
      sessionId: session.id,
    });
    // From here the settlement callback owns reservation cleanup, including
    // a rejected submission that never starts an agent turn.
    releaseAfterSettle = true;
    await submitWithSettlement({
      submit: (onSettled) =>
        submitSession(session.id, prompt, [], {
          refreshTitle: eventRun,
          onSettled,
        }),
      rejectionMessage: "The selected agent session could not start this run.",
      onSettled: (outcome) => {
        const status =
          outcome.status === "completed"
            ? "succeeded"
            : outcome.status === "cancelled"
              ? "cancelled"
              : "failed";
        const error = outcome.error ?? startNote;
        void updateAutomationRun(run.id, status, {
          sessionId: session.id,
          ...(error ? { error } : {}),
        })
          .catch(() => undefined)
          .finally(releaseReservation);
      },
    });
  } catch (reason: unknown) {
    await updateAutomationRun(run.id, "failed", {
      error: reason instanceof Error ? reason.message : String(reason),
    }).catch(() => undefined);
    throw reason;
  } finally {
    if (!releaseAfterSettle) releaseReservation();
  }
}

export type AnswerApprovalContext = {
  remoteRunningRef: RefObject<RemoteRunning>;
  sessionsRef: RefObject<Session[]>;
  decideIrgatBlockRef: RefObject<
    (
      irgatId: string,
      blockId: string,
      decided: "allow" | "deny" | "cancelled",
    ) => void
  >;
  appendLiveRef: RefObject<
    (
      irgatId: string,
      block: Block,
      then?: (irgat: Session) => void,
      attempt?: number,
    ) => void
  >;
  submitSessionRef: RefObject<
    (
      sessionId: string,
      text: string,
      attachments?: Attachment[],
      options?: SubmitOptions,
    ) => SubmissionAcceptance
  >;
};

export function answerApproval(
  ctx: AnswerApprovalContext,
  sessionId: string,
  requestId: number,
  decision: ApprovalDecision,
) {
  const {
    remoteRunningRef,
    sessionsRef,
    decideIrgatBlockRef,
    appendLiveRef,
    submitSessionRef,
  } = ctx;
  // A request on another machine with no tab here is answered there.
  if (remoteRunningTarget(sessionId)) {
    void answerRemoteRunning(remoteRunningRef.current, sessionId, {
      type: "approve",
      requestId,
      decision,
    }).catch(() => {});
    return;
  }
  const session = sessionsRef.current.find((s) => s.id === sessionId);
  if (!session || session.worktreeRemoved) return;
  const projectRequest = session.blocks.find(
    (block) =>
      block.irgatProjectAccess && block.approval?.requestId === requestId,
  );
  if (projectRequest) {
    if (projectRequest.approval?.decided) return;
    const granted =
      decision === "allow" && approveProjectAccess(session, projectRequest);
    decideIrgatBlockRef.current(
      sessionId,
      projectRequest.id,
      granted ? "allow" : decision === "deny" ? "deny" : "cancelled",
    );
    if (granted) {
      const project = projectRequest.irgatProjectAccess!.project;
      appendLiveRef.current(
        sessionId,
        {
          id: crypto.randomUUID(),
          role: "system",
          text: `${projectName(project)} projesine erişim onaylandı.`,
        },
        (latest) => {
          // A newer user request supersedes the work this approval was for.
          if (
            latest.blocks
              .slice()
              .reverse()
              .find((block) => block.role === "user")?.id !==
            projectRequest.irgatProjectAccess?.userTurnId
          )
            return;
          void submitSessionRef.current(
            sessionId,
            `Irgatos: The user approved your access to ${JSON.stringify(project)}. It is now assigned to you. Continue the user's pending request using app sessions.start for requested project agents; do not substitute provider-native subagents.`,
            [],
            { internal: true },
          );
        },
      );
    }
    return;
  }
  const proposalRequest = session.blocks.find(
    (block) => block.irgatProposal && block.approval?.requestId === requestId,
  );
  if (proposalRequest) {
    if (proposalRequest.approval?.decided) return;
    const request = proposalRequest.irgatProposal!;
    // A rule for another Irgat's standing instructions, not a new Irgat.
    if (request.ruleFor) {
      const target = request.ruleFor;
      decideIrgatBlockRef.current(
        sessionId,
        proposalRequest.id,
        decision === "allow"
          ? "allow"
          : decision === "deny"
            ? "deny"
            : "cancelled",
      );
      const finish = (added: boolean, note: string) =>
        appendLiveRef.current(
          sessionId,
          { id: crypto.randomUUID(), role: "system", text: note },
          (latest) => {
            if (
              latest.blocks
                .slice()
                .reverse()
                .find((block) => block.role === "user")?.id !==
              request.userTurnId
            )
              return;
            void submitSessionRef.current(
              sessionId,
              irgatProposalOutcome(request, added),
              [],
              { internal: true },
            );
          },
        );
      if (decision !== "allow" || !findIrgat(target)) {
        finish(false, `${request.name} için kural eklenmedi.`);
        return;
      }
      void editIrgatFile(target, "soul", (soul) =>
        withLearnedRule(soul, request.instructions, memoryDate()),
      ).then(
        () => finish(true, `Kural ${request.name}'ın talimatlarına eklendi.`),
        () =>
          finish(
            false,
            `${request.name}'ın talimatları kaydedilemedi; kural eklenmedi.`,
          ),
      );
      return;
    }
    const created =
      decision === "allow"
        ? approveIrgatProposal(session, proposalRequest)
        : undefined;
    decideIrgatBlockRef.current(
      sessionId,
      proposalRequest.id,
      created ? "allow" : decision === "deny" ? "deny" : "cancelled",
    );
    appendLiveRef.current(
      sessionId,
      {
        id: crypto.randomUUID(),
        role: "system",
        text: created
          ? `${request.name} kuruldu; Irgat listesinde.`
          : decision === "allow"
            ? `${request.name} kurulamadı: bu adda bir Irgat zaten var ya da istek geçersiz.`
            : `${request.name} kurulmadı.`,
      },
      (latest) => {
        // A newer user request supersedes the work this proposal was for.
        if (
          latest.blocks
            .slice()
            .reverse()
            .find((block) => block.role === "user")?.id !== request.userTurnId
        )
          return;
        void submitSessionRef.current(
          sessionId,
          irgatProposalOutcome(request, !!created),
          [],
          { internal: true },
        );
      },
    );
    return;
  }
  // An approval a habit's hidden run asked for, put to the user in the
  // Irgat's chat: answer the run, and settle the question in the chat.
  if (isIrgatSession(sessionId)) {
    // The one still waiting; an older one the chat keeps may share its id.
    const asked = session.blocks.find(
      (block) =>
        block.irgatHabit &&
        block.approval?.requestId === requestId &&
        !block.approval.decided,
    );
    if (asked) {
      const relay = takeRelayedApproval(sessionId, requestId);
      const run = relay
        ? sessionsRef.current.find((s) => s.id === relay.runId)
        : undefined;
      if (relay && run)
        respondSessionApproval(run.harness, run.id, relay.requestId, decision);
      decideIrgatBlockRef.current(
        sessionId,
        relay?.blockId ?? asked.id,
        relay && run ? (decision === "deny" ? "deny" : "allow") : "cancelled",
      );
      return;
    }
  }
  if (remoteProjectFor(session.cwd)) {
    remoteSessionActions(sessionId)?.approve(requestId, decision);
    return;
  }
  respondSessionApproval(session.harness, sessionId, requestId, decision);
}

export type RemoveSessionWorktreeContext = {
  removingWorktreePaths: RefObject<Set<string>>;
  switchingWorktrees: RefObject<Map<string, string>>;
  onCheckWorktreeRemoval: (
    cwd: string,
    path: string,
    force: boolean,
  ) => Promise<void>;
  sessionsRef: RefObject<Session[]>;
  removingSessionIds: RefObject<Set<string>>;
  persistence: RefObject<SessionPersistence>;
  invalidateLoadedSession: (sessionId: string) => void;
  stopSessionForRemoval: (sessionId: string) => Promise<Session | undefined>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  checkOpenWorktreeFiles: (path: string) => void;
  projectCwdRef: RefObject<string>;
  setProjectCwd: Dispatch<SetStateAction<string>>;
  setRecents: Dispatch<SetStateAction<RecentProject[]>>;
  setHistory: Dispatch<SetStateAction<SessionSummary[]>>;
  setStoredLinkedSessions: Dispatch<SetStateAction<SessionSummary[]>>;
};

export async function removeSessionWorktree(
  ctx: RemoveSessionWorktreeContext,
  cwd: string,
  path: string,
  force: boolean,
  keepSessions = false,
) {
  const {
    removingWorktreePaths,
    switchingWorktrees,
    onCheckWorktreeRemoval,
    sessionsRef,
    removingSessionIds,
    persistence,
    invalidateLoadedSession,
    stopSessionForRemoval,
    setSessions,
    checkOpenWorktreeFiles,
    projectCwdRef,
    setProjectCwd,
    setRecents,
    setHistory,
    setStoredLinkedSessions,
  } = ctx;
  if (removingWorktreePaths.current.has(path)) {
    throw new Error("This worktree is already being deleted.");
  }
  removingWorktreePaths.current.add(path);
  const lockedIds = new Set<string>();
  const forgottenIds = new Set<string>();
  try {
    if (
      [...switchingWorktrees.current.values()].some((target) =>
        isEqualOrInside(target, path),
      )
    ) {
      throw new Error(
        "A session is selecting this worktree. Try deleting it again once selection finishes.",
      );
    }
    await onCheckWorktreeRemoval(cwd, path, force);
    const listed = await listWorktrees(cwd);
    const tree = listed.worktrees.find(
      (entry) => pathKey(entry.path) === pathKey(path),
    );
    if (!tree) throw new Error("This worktree is no longer available.");
    const ids = worktreeSessionIds(tree, sessionsRef.current);
    if (!keepSessions && ids.length) {
      throw new Error("Move or delete the sessions using this worktree first.");
    }
    if (
      ids.some(
        (id) =>
          removingSessionIds.current.has(id) ||
          switchingWorktrees.current.has(id),
      )
    ) {
      throw new Error(
        "Wait for these sessions to finish changing before deleting the worktree.",
      );
    }
    for (const id of ids) {
      removingSessionIds.current.add(id);
      lockedIds.add(id);
      persistence.current.pending.delete(id);
      invalidateLoadedSession(id);
    }
    for (const id of ids) {
      await stopSessionForRemoval(id);
      const session = sessionsRef.current.find((entry) => entry.id === id);
      if (!session) continue;
      await flushSessionCheckpoint(id);
      forgottenIds.add(id);
      for (const harness of sessionChildHarnesses(session)) {
        await forgetHarnessSession(harness, id);
      }
      const latest = sessionsRef.current.find((entry) => entry.id === id);
      if (!latest) continue;
      const stopped = {
        ...stopStreaming(latest),
        busy: false,
        queueStatus: "paused" as const,
        pendingQuestion: undefined,
      };
      sessionsRef.current = sessionsRef.current.map((entry) =>
        entry.id === id ? stopped : entry,
      );
      setSessions(sessionsRef.current);
      if (shouldPersistSession(stopped)) await upsertSession(stopped);
    }
    await flushSessionWrites();
    checkOpenWorktreeFiles(path);
    const removed = await removeWorktree(cwd, path, force, keepSessions);
    const affected = new Set([...ids, ...removed.sessionIds]);
    if (isEqualOrInside(projectCwdRef.current, path)) {
      setProjectCwd(removed.projectCwd);
      setRecents(rememberProject(removed.projectCwd));
    }
    for (const id of affected) {
      invalidateLoadedSession(id);
      persistence.current.pending.delete(id);
      persistence.current.lastPersisted.delete(id);
    }
    sessionsRef.current = sessionsRef.current.map((session) =>
      affected.has(session.id)
        ? detachSessionWorktree(session, removed.projectCwd, path)
        : session,
    );
    setSessions(sessionsRef.current);
    const patchSummary = (entry: SessionSummary) =>
      affected.has(entry.id)
        ? detachSessionWorktree(entry, removed.projectCwd, path)
        : entry;
    setHistory((current) => current.map(patchSummary));
    setStoredLinkedSessions((current) => current.map(patchSummary));
    for (const id of affected) notifyReviewChanged(id);
  } catch (error) {
    // Removal may fail after idle agent processes were stopped. Rebind
    // their saved threads so the unchanged working copy can still resume.
    const kept = sessionsRef.current.filter(
      (session) => forgottenIds.has(session.id) && !session.worktreeRemoved,
    );
    bindResumedSessions(kept);
    for (const session of kept) {
      const pending = session.pendingSwitch;
      if (pending?.fromProviderSessionId) {
        bindHarnessSession(
          pending.from,
          session.id,
          pending.fromProviderSessionId,
          sessionWorkCwd(session),
          pending.fromProviderAccountId,
          session.blocks,
        );
      }
    }
    throw error;
  } finally {
    removingWorktreePaths.current.delete(path);
    for (const id of lockedIds) removingSessionIds.current.delete(id);
  }
}

export type SubmitSideQuestionContext = {
  sessionsRef: RefObject<Session[]>;
  updateBtwThread: (
    sessionId: string,
    userBlockId: string,
    threadId: string,
    update: (thread: BtwThread | undefined) => BtwThread | undefined,
  ) => Session | undefined;
  runBtwRequest: (input: {
    sessionId: string;
    userBlockId: string;
    source: Session;
    thread: BtwThread;
    harness: HarnessId;
  }) => void;
};

export function submitSideQuestion(
  ctx: SubmitSideQuestionContext,
  sessionId: string,
  turn: Block[],
  threadId: string,
  messageId: string,
  text: string,
  model?: string,
  modelSettings?: Record<string, string>,
) {
  const { sessionsRef, updateBtwThread, runBtwRequest } = ctx;
  const source = sessionsRef.current.find(
    (session) => session.id === sessionId,
  );
  const sourceUserId = turn.find((block) => block.role === "user")?.id;
  const sourceEndBlockId = turn[turn.length - 1]?.id;
  const turnHarness = source
    ? harnessForTurn(source.blocks, turn, source.harness)
    : undefined;
  const turnModel = turn.find((block) => block.role === "user")?.turnModel?.id;
  const sourceBlockEarly = source?.blocks.find(
    (block) => block.id === sourceUserId && block.role === "user",
  );
  const existingEarly = sourceBlockEarly?.btwThreads?.find(
    (thread) => thread.id === threadId,
  );
  const requestHarness = source
    ? supportsBtwHarness(turnHarness)
      ? turnHarness
      : (existingEarly?.harness ??
        btwTurnHarness(source.blocks, turn, source.harness))
    : undefined;
  if (
    !source ||
    !supportsBtwHarness(requestHarness) ||
    source.worktreeRemoved ||
    !sourceUserId ||
    !sourceEndBlockId
  ) {
    return false;
  }
  const sourceBlock = sourceBlockEarly;
  if (!sourceBlock) return false;
  const existing = existingEarly;
  const selectedModel =
    model?.trim() ||
    existing?.model ||
    turnModel ||
    nativeModelId(source.model).trim();
  const selectedModelSettings =
    modelSettings ??
    existing?.modelSettings ??
    preferredModelSettings(
      resolveModel(requestHarness!, selectedModel || source.model),
      source.modelSettings,
    );
  if (existing?.status === "running") return false;
  if (existing && existing.sourceEndBlockId !== sourceEndBlockId) {
    return false;
  }
  const now = Date.now();
  const thread: BtwThread = existing
    ? {
        ...existing,
        harness: existing.harness ?? turnHarness,
        model: selectedModel || undefined,
        modelSettings: selectedModelSettings,
        status: "running",
        updatedAt: now,
        error: undefined,
        pendingBlocks: [],
        messages: [
          ...existing.messages,
          { id: messageId, role: "user", text, createdAt: now },
        ],
      }
    : {
        id: threadId,
        sourceEndBlockId,
        createdAt: now,
        updatedAt: now,
        status: "running",
        pendingBlocks: [],
        harness: requestHarness,
        ...(selectedModel ? { model: selectedModel } : {}),
        modelSettings: selectedModelSettings,
        messages: [{ id: messageId, role: "user", text, createdAt: now }],
      };
  const updated = updateBtwThread(
    sessionId,
    sourceUserId,
    threadId,
    () => thread,
  );
  if (!updated) return false;
  runBtwRequest({
    sessionId,
    userBlockId: sourceUserId,
    source,
    thread,
    harness: thread.harness ?? requestHarness!,
  });
  return true;
}

export type CompactSessionContextContext = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  turnGen: RefObject<Map<string, number>>;
  enqueueHarnessEvent: (sessionId: string, event: HarnessEvent) => void;
  flushHarnessEvents: () => void;
};

export function compactSessionContext(
  ctx: CompactSessionContextContext,
  sessionId: string,
) {
  const {
    sessionsRef,
    setSessions,
    turnGen,
    enqueueHarnessEvent,
    flushHarnessEvents,
  } = ctx;
  const current = sessionsRef.current.find(
    (session) => session.id === sessionId,
  );
  if (current && remoteProjectFor(current.cwd))
    return remoteSessionActions(sessionId)?.compact() ?? false;
  if (!current || current.busy || current.worktreeRemoved) return false;
  if (!canCompactHarnessContext(current.harness)) {
    const unsupported = sessionsRef.current.map((session) =>
      session.id === sessionId
        ? applyHarnessEvent(session, {
            type: "status",
            text: `${HARNESS_TITLE[current.harness]} does not support manual context compaction.`,
          })
        : session,
    );
    sessionsRef.current = unsupported;
    syncDockBadge(unsupported);
    setSessions(unsupported);
    return true;
  }

  const gen = (turnGen.current.get(sessionId) ?? 0) + 1;
  turnGen.current.set(sessionId, gen);
  const workCwd = sessionWorkCwd(current);
  const started = sessionsRef.current.map((session) =>
    session.id === sessionId
      ? applyHarnessEvent(
          { ...session, busy: true },
          { type: "status", text: "Compacting context…" },
        )
      : session,
  );
  sessionsRef.current = started;
  syncDockBadge(started);
  setSessions(started);

  void (async () => {
    try {
      await compactHarnessContext({
        harness: current.harness,
        sessionId,
        cwd: workCwd,
        model: current.model,
        modelSettings: current.modelSettings,
        providerAccountId: supportsProviderAccounts(current.harness)
          ? (current.providerAccountId ??
            selectedProviderAccountId(current.harness, current.cwd))
          : undefined,
        runtimeMode: current.runtimeMode,
        ephemeral: current.ephemeral === true,
        codexStore: isIrgatSession(sessionId) ? "irgat" : undefined,
        controlsAgents:
          isIrgatSession(sessionId) ||
          operatorEnabledInThread(current.blocks) ||
          orchestrator.run(sessionId)?.status === "active",
        onEvent: (event) => {
          if (turnGen.current.get(sessionId) !== gen) return;
          enqueueHarnessEvent(sessionId, event);
        },
      });
      if (turnGen.current.get(sessionId) !== gen) return;
      enqueueHarnessEvent(sessionId, {
        type: "status",
        text: "Compacted context",
      });
    } catch (error: unknown) {
      if (turnGen.current.get(sessionId) !== gen) return;
      enqueueHarnessEvent(sessionId, {
        type: "session.error",
        message:
          error instanceof Error
            ? error.message
            : `${current.harness} could not compact this context`,
      });
    } finally {
      if (turnGen.current.get(sessionId) !== gen) return;
      flushHarnessEvents();
      const finished = sessionsRef.current.map((session) =>
        session.id === sessionId ? { ...session, busy: false } : session,
      );
      sessionsRef.current = finished;
      syncDockBadge(finished);
      setSessions(finished);
    }
  })();
  return true;
}

export type LaunchQuickComposerSessionContext = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  appendTab: (tab: WorkspaceTab, cwd?: string) => void;
  tabsRef: RefObject<WorkspaceTab[]>;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
  setProjectCwd: Dispatch<SetStateAction<string>>;
  setRecents: Dispatch<SetStateAction<RecentProject[]>>;
  setActiveTabId: (id: string) => void;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
  setSearchViewOpen: Dispatch<SetStateAction<boolean>>;
  setInboxViewOpen: Dispatch<SetStateAction<boolean>>;
  setNotesViewOpen: Dispatch<SetStateAction<boolean>>;
  setAutomationsViewOpen: Dispatch<SetStateAction<boolean>>;
  setKanbanViewOpen: Dispatch<SetStateAction<boolean>>;
  setFleetViewOpen: (open: boolean) => void;
  setSidebarTab: (tab: SidebarTabId, project?: string) => void;
  submitSession: (
    sessionId: string,
    text: string,
    attachments?: Attachment[],
    options?: SubmitOptions,
  ) => SubmissionAcceptance;
  onSaveDraft: (
    sessionId: string,
    text: string,
    attachments?: Attachment[],
    appRequestId?: string,
  ) => boolean;
};

export function launchQuickComposerSession(
  ctx: LaunchQuickComposerSessionContext,
  launch: QuickLaunch,
  deliveryId: string,
  placement?: AppSessionPlacement,
  onSettled?: (outcome: ControlOutcome) => void,
  openTab?: boolean,
) {
  const {
    sessionsRef,
    setSessions,
    appendTab,
    tabsRef,
    setTabs,
    setProjectCwd,
    setRecents,
    setActiveTabId,
    setComposerFocused,
    setSearchViewOpen,
    setInboxViewOpen,
    setNotesViewOpen,
    setAutomationsViewOpen,
    setKanbanViewOpen,
    setFleetViewOpen,
    setSidebarTab,
    submitSession,
    onSaveDraft,
  } = ctx;
  return acceptQuickLaunch(
    launch,
    deliveryId,
    {
      getSessions: () => sessionsRef.current,
      updateSessions: (update) => {
        sessionsRef.current = update(sessionsRef.current);
        // Compose with submission's queued transcript updates.
        setSessions(update);
      },
      appendTab,
      placeSession: (sessionId, target, cwd) => {
        const anchor = sessionsRef.current.find(
          (session) => session.id === target.besideSessionId,
        );
        const tab = tabsRef.current.find((entry) =>
          leafIds(entry.layout).includes(target.besideSessionId),
        );
        if (!anchor || !sameProjectPath(anchor.cwd, cwd) || !tab)
          throw new Error("The target session must be open in this project");
        const nextTabs = tabsRef.current.map((entry) =>
          entry.id === tab.id
            ? {
                ...entry,
                layout: splitPane(
                  entry.layout,
                  target.besideSessionId,
                  target.direction,
                  sessionId,
                ),
                focusedId: launch.reveal ? sessionId : entry.focusedId,
                diffFocused: launch.reveal ? false : entry.diffFocused,
              }
            : entry,
        );
        tabsRef.current = nextTabs;
        setTabs(nextTabs);
        return tab.id;
      },
      setProjectCwd,
      setRecents,
      revealTab: (id, cwd) => {
        setActiveTabId(id);
        setComposerFocused(false);
        setSearchViewOpen(false);
        setInboxViewOpen(false);
        setNotesViewOpen(false);
        setAutomationsViewOpen(false);
        setKanbanViewOpen(false);
        setFleetViewOpen(false);
        setSidebarTab("sessions", cwd);
      },
      submit: (id, text, attachments, options) =>
        onSettled
          ? submitWithSettlement({
              submit: (settle) =>
                submitSession(id, text, attachments, {
                  ...options,
                  appRequestId: deliveryId,
                  onSettled: settle,
                }),
              onSettled,
              rejectionMessage: "The monitored session could not start.",
            })
          : submitSession(id, text, attachments, options),
      saveDraft: (id, prompt, attachments, requestId) =>
        flushSync(() => onSaveDraft(id, prompt, attachments, requestId)),
    },
    placement,
    openTab,
  );
}

export type SelectProviderAccountContext = {
  sessionsRef: RefObject<Session[]>;
  activeSessionIdRef: RefObject<string | undefined>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  onOpenIrgat: (irgatId: string, childId?: string) => Promise<void>;
  openFreeChat: (id?: string) => void;
  appendTab: (tab: WorkspaceTab, cwd?: string) => void;
  setActiveTabId: (id: string) => void;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
};

export function selectProviderAccount(
  ctx: SelectProviderAccountContext,
  provider: ProviderAccountProvider,
  accountId: string,
  sessionId?: string,
) {
  const {
    sessionsRef,
    activeSessionIdRef,
    setSessions,
    onOpenIrgat,
    openFreeChat,
    appendTab,
    setActiveTabId,
    setComposerFocused,
  } = ctx;
  const current = sessionsRef.current.find(
    (session) => session.id === (sessionId ?? activeSessionIdRef.current),
  );
  if (!current || current.harness !== provider) return;

  if (current.blocks.length === 0 && !current.busy) {
    if (current.providerAccountId === accountId) return;
    updateSessionState(sessionsRef, setSessions, (sessions) =>
      sessions.map((session) =>
        session.id === current.id
          ? { ...session, providerAccountId: accountId }
          : session,
      ),
    );
    return;
  }

  const currentId = current.providerAccountId ?? DEFAULT_PROVIDER_ACCOUNT_ID;
  if (currentId === accountId) return;

  // Provider thread ids are account-owned. Keep the current conversation
  // pinned to its account and open a clean one for the selected profile.
  const owner = irgatForSession(current.id);
  const session = {
    ...(owner
      ? createIrgatChildSession(
          owner.id,
          current,
          (id) => sessionsRef.current.find((entry) => entry.id === id)?.title,
          {
            // "Coolify (Work)", not "Coolify (Home) (Work)" on a second switch.
            title: `${current.title.replace(/\s*\([^()]*\)$/, "")} (${providerAccountLabel(provider, accountId)})`,
            keepParentModel: true,
          },
        )
      : newSession(
          current.harness,
          current.cwd,
          current.model,
          current.runtimeMode,
          current.modelSettings,
        )),
    providerAccountId: accountId,
  };
  const tab = newTab(session.id);
  updateSessionState(sessionsRef, setSessions, (sessions) => [
    ...sessions,
    session,
  ]);
  if (owner) {
    // Like New chat: the roster lists this child, so store it before
    // opening, or a restart leaves a row with nothing behind it.
    void upsertSession(session).then(
      () => onOpenIrgat(owner.id, session.id),
      (error) => {
        updateIrgat(owner.id, (irgat) => ({
          ...irgat,
          childSessionIds: irgat.childSessionIds?.filter(
            (id) => id !== session.id,
          ),
        }));
        updateSessionState(sessionsRef, setSessions, (sessions) =>
          sessions.filter((entry) => entry.id !== session.id),
        );
        void message(String(error), {
          title: "Could not open a chat for this account",
          kind: "error",
        });
      },
    );
  } else if (isFreeChatSession(current)) openFreeChat(session.id);
  else {
    appendTab(tab, current.cwd);
    setActiveTabId(tab.id);
  }
  setComposerFocused(true);
}

export type RevealLinkedUpdateContext = {
  sessionsRef: RefObject<Session[]>;
  linkedWorkItemActivityFetches: RefObject<Map<string, number>>;
  setLinkedWorkItemUpdateCard: (
    sessionId: string,
    update: (
      card: LinkedWorkItemUpdateCard | undefined,
    ) => LinkedWorkItemUpdateCard | undefined,
  ) => void;
  linkedSessionUpdatesRef: RefObject<ReadonlyMap<string, LinkedSessionUpdate>>;
};

export function revealLinkedUpdate(
  ctx: RevealLinkedUpdateContext,
  sessionId: string,
  update: LinkedSessionUpdate,
) {
  const {
    sessionsRef,
    linkedWorkItemActivityFetches,
    setLinkedWorkItemUpdateCard,
    linkedSessionUpdatesRef,
  } = ctx;
  const session = sessionsRef.current.find((entry) => entry.id === sessionId);
  if (!session?.linkedWorkItem) return;
  if (
    session.linkedWorkItemUpdateCard?.updatedAt === update.updatedAt &&
    session.linkedWorkItemUpdateCard.status !== "error"
  ) {
    return;
  }
  if (
    linkedWorkItemActivityFetches.current.get(sessionId) === update.updatedAt
  ) {
    return;
  }
  const pending = pendingLinkedWorkItemUpdateCard(update);
  linkedWorkItemActivityFetches.current.set(sessionId, update.updatedAt);
  // A stale/error card should not remain visible while fresh details load.
  // The session itself is already open; this request stays fully detached
  // from the navigation path.
  setLinkedWorkItemUpdateCard(sessionId, (current) =>
    current?.updatedAt === update.updatedAt && current.status === "ready"
      ? current
      : undefined,
  );

  void githubWorkItemThread(
    session.cwd,
    session.linkedWorkItem.repo,
    session.linkedWorkItem.kind,
    session.linkedWorkItem.number,
    { force: true },
  ).then(
    (thread) => {
      if (
        linkedWorkItemActivityFetches.current.get(sessionId) !==
        pending.updatedAt
      ) {
        return;
      }
      linkedWorkItemActivityFetches.current.delete(sessionId);
      if (
        linkedSessionUpdatesRef.current.get(sessionId)?.updatedAt !==
        pending.updatedAt
      ) {
        return;
      }
      setLinkedWorkItemUpdateCard(sessionId, () =>
        completeLinkedWorkItemUpdateCard(pending, thread),
      );
    },
    () => {
      if (
        linkedWorkItemActivityFetches.current.get(sessionId) !==
        pending.updatedAt
      ) {
        return;
      }
      linkedWorkItemActivityFetches.current.delete(sessionId);
      if (
        linkedSessionUpdatesRef.current.get(sessionId)?.updatedAt !==
        pending.updatedAt
      ) {
        return;
      }
      setLinkedWorkItemUpdateCard(sessionId, () =>
        failLinkedWorkItemUpdateCard(pending),
      );
    },
  );
}

export type ResetIrgatChatContext = {
  sessionsRef: RefObject<Session[]>;
  removingSessionIds: RefObject<Set<string>>;
  persistence: RefObject<SessionPersistence>;
  invalidateLoadedSession: (sessionId: string) => void;
  stopSessionForRemoval: (sessionId: string) => Promise<Session | undefined>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  setHistory: Dispatch<SetStateAction<SessionSummary[]>>;
  setStoredLinkedSessions: Dispatch<SetStateAction<SessionSummary[]>>;
  irgatViewIdRef: RefObject<string | null>;
  irgatViewRequest: RefObject<number>;
  setIrgatViewId: Dispatch<SetStateAction<string | null>>;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
  setComposerFocusToken: Dispatch<SetStateAction<number>>;
};

export async function resetIrgatChat(
  ctx: ResetIrgatChatContext,
  sessionId: string,
): Promise<void> {
  const {
    sessionsRef,
    removingSessionIds,
    persistence,
    invalidateLoadedSession,
    stopSessionForRemoval,
    setSessions,
    setHistory,
    setStoredLinkedSessions,
    irgatViewIdRef,
    irgatViewRequest,
    setIrgatViewId,
    setComposerFocused,
    setComposerFocusToken,
  } = ctx;
  const current = sessionsRef.current.find(
    (session) => session.id === sessionId,
  );
  if (!current || !isIrgatSession(sessionId))
    throw new Error("This Irgat's conversation is no longer available.");
  if (removingSessionIds.current.has(sessionId))
    throw new Error("This conversation is already being reset.");

  removingSessionIds.current.add(sessionId);
  persistence.current.pending.delete(sessionId);
  invalidateLoadedSession(sessionId);
  try {
    await resetIrgatSession(current, {
      stop: async (id) => {
        const latest = (await stopSessionForRemoval(id)) ?? current;
        const stopped = {
          ...stopStreaming(latest),
          queueStatus: "paused" as const,
        };
        sessionsRef.current = sessionsRef.current.map((session) =>
          session.id === id ? stopped : session,
        );
        setSessions(sessionsRef.current);
        return stopped;
      },
      remove: async (stopped) => {
        await Promise.all(
          sessionChildHarnesses(stopped).map((harness) =>
            forgetHarnessSession(harness, sessionId),
          ),
        );
        await flushSessionCheckpoint(sessionId);
        const imagePaths = stopped.blocks.flatMap((block) =>
          block.role === "image" && block.image ? [block.image.path] : [],
        );
        await orchestrator.deleteSession(sessionId, () =>
          deleteSession(sessionId, imagePaths),
        );
      },
      replace: (fresh) => {
        persistence.current.pending.delete(sessionId);
        persistence.current.lastPersisted.delete(sessionId);
        persistence.current.lastPersistedUserBlock.delete(sessionId);
        persistence.current.lastBoundProvider.delete(sessionId);
        invalidateLoadedSession(sessionId);
        sessionsRef.current = sessionsRef.current.map((session) =>
          session.id === sessionId ? fresh : session,
        );
        setSessions(sessionsRef.current);
        setHistory((history) =>
          history.filter((entry) => entry.id !== sessionId),
        );
        setStoredLinkedSessions((history) =>
          history.filter((entry) => entry.id !== sessionId),
        );
        if (irgatViewIdRef.current === sessionId) {
          irgatViewRequest.current += 1;
          irgatViewIdRef.current = fresh.id;
          setIrgatViewId(fresh.id);
          setComposerFocused(true);
          setComposerFocusToken((token) => token + 1);
        }
      },
    });
  } finally {
    removingSessionIds.current.delete(sessionId);
  }
}

export type AskAboutInboxItemContext = {
  openingInboxSessions: RefObject<Map<string, Promise<string>>>;
  sessionsRef: RefObject<Session[]>;
  sidebarCwd: string;
  setSessions: Dispatch<SetStateAction<Session[]>>;
};

export function askAboutInboxItem(
  ctx: AskAboutInboxItemContext,
  item: InboxItem,
): Promise<string> {
  const { openingInboxSessions, sessionsRef, sidebarCwd, setSessions } = ctx;
  const key = inboxAskKey(item);
  const pending = openingInboxSessions.current.get(key);
  if (pending) return pending;
  const opening = (async () => {
    let session = sessionsRef.current.find(
      (entry) => entry.inboxAsk?.key === key,
    );
    if (!session) {
      const candidate = item.projectPath || sidebarCwd;
      const cwd =
        candidate && candidate !== "~"
          ? candidate
          : await invoke<string>("default_cwd");
      const description =
        item.provider === "linear" || item.provider === "jira"
          ? await inboxTrackerDescription(item)
          : item.provider === "gitlab" &&
              (item.kind === "issue" || item.kind === "pr")
            ? (
                peekGitlabWorkItemDetails(item.repo, item.kind, item.number) ??
                (await gitlabWorkItemDetails(item.repo, item.kind, item.number))
              ).body
            : item.provider === "azuredevops" &&
                (item.kind === "issue" || item.kind === "pr")
              ? (
                  peekAzureDevOpsWorkItemDetails(
                    item.repo,
                    item.kind,
                    item.number,
                  ) ??
                  (await azureDevOpsWorkItemDetails(
                    item.repo,
                    item.kind,
                    item.number,
                  ))
                ).body
              : undefined;
      session = {
        ...newDefaultSession(cwd),
        title: `Ask · ${item.title}`,
        inboxAsk: {
          key,
          title: item.title,
          url: item.url,
          provider: item.provider,
          description,
        },
      };
      sessionsRef.current = [...sessionsRef.current, session];
      setSessions(sessionsRef.current);
    }
    return session.id;
  })();
  openingInboxSessions.current.set(key, opening);
  void opening.then(
    () => openingInboxSessions.current.delete(key),
    () => openingInboxSessions.current.delete(key),
  );
  return opening;
}

export type StopSessionTurnContext = {
  sessionsRef: RefObject<Session[]>;
  turnGen: RefObject<Map<string, number>>;
  flushHarnessEvents: () => void;
  setSessions: Dispatch<SetStateAction<Session[]>>;
};

export function stopSessionTurn(
  ctx: StopSessionTurnContext,
  sessionId: string,
  managed = false,
) {
  const { sessionsRef, turnGen, flushHarnessEvents, setSessions } = ctx;
  void invoke("computer_use_revoke", { sessionId }).catch(console.error);
  const remote = sessionsRef.current.find((s) => s.id === sessionId);
  if (remote && remoteProjectFor(remote.cwd)) {
    remoteSessionActions(sessionId)?.stop();
    return;
  }
  if (!managed) {
    const stopping = orchestrator.stopForSession(sessionId);
    if (stopping) {
      void stopping.catch(console.error);
      return stopping;
    }
  }
  const session = sessionsRef.current.find((s) => s.id === sessionId);
  turnGen.current.set(sessionId, (turnGen.current.get(sessionId) ?? 0) + 1);
  flushHarnessEvents();
  // A turn the local engine runs is stopped there; its in-window adapters
  // are idle, so stopping them below changes nothing.
  localEngineTransport().cancel(sessionId);
  const cancelling = Promise.all(
    (session ? sessionChildHarnesses(session) : []).map(async (id) => {
      try {
        await cancelHarnessTurn(id, sessionId);
      } finally {
        await stopHarnessSession(id, sessionId);
      }
    }),
  );
  const checkpointFinished = session
    ? finishSessionTurn(sessionId, sessionWorkCwd(session), {
        after: cancelling.catch(() => undefined),
      })
    : Promise.resolve();
  void cancelling.catch(console.error);
  setSessions((prev) =>
    prev.map((s) => {
      if (s.id !== sessionId) return s;
      const stopped = stopStreaming(s);
      const completed = isPreparingHandoff(stopped)
        ? completeHandoff(stopped, buildDeterministicHandoff(stopped))
        : stopped;
      const ready = { ...completed, worktreePreparing: undefined };
      return ready.queuedMessages?.length
        ? {
            ...ready,
            queueStatus: queueStatusAfterStop(s, !!irgatForSession(sessionId)),
          }
        : ready;
    }),
  );
  if (session) {
    notifyReviewChanged(sessionId);
    nudgeWorkspace(sessionWorkCwd(session));
    notifyGitChanged(sessionWorkCwd(session));
    nudgeWatchedFiles();
    window.setTimeout(() => nudgeWatchedFiles(), 150);
  } else {
    notifyReviewChanged(sessionId);
  }
  return Promise.all([cancelling, checkpointFinished]);
}

export type TakeOverKeptSessionTurnContext = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  turnGen: RefObject<Map<string, number>>;
  enqueueHarnessEvent: (sessionId: string, event: HarnessEvent) => void;
  flushHarnessEvents: () => void;
  activeSessionIdRef: RefObject<string | undefined>;
};

export async function takeOverKeptSessionTurn(
  ctx: TakeOverKeptSessionTurnContext,
  sessionId: string,
) {
  const {
    sessionsRef,
    setSessions,
    turnGen,
    enqueueHarnessEvent,
    flushHarnessEvents,
    activeSessionIdRef,
  } = ctx;
  const before = sessionsRef.current.find((s) => s.id === sessionId);
  if (!before) return;
  const prepared = prepareTakeover(before);
  sessionsRef.current = sessionsRef.current.map((s) =>
    s.id === sessionId ? prepared : s,
  );
  setSessions((prev) =>
    prev.map((s) => (s.id === sessionId ? prepareTakeover(s) : s)),
  );
  const gen = (turnGen.current.get(sessionId) ?? 0) + 1;
  turnGen.current.set(sessionId, gen);
  const workCwd = sessionWorkCwd(prepared);
  try {
    await attachHarnessTurn({
      harness: prepared.harness,
      sessionId,
      cwd: workCwd,
      model: prepared.model,
      modelSettings: prepared.modelSettings,
      providerAccountId: prepared.providerAccountId,
      runtimeMode: prepared.runtimeMode,
      onEvent: (event) => {
        if (turnGen.current.get(sessionId) !== gen) return;
        nudgeOpenEditors(event, workCwd);
        trackSessionEdits(sessionId, workCwd, event);
        enqueueHarnessEvent(sessionId, event);
      },
    });
  } catch (error) {
    if (turnGen.current.get(sessionId) === gen)
      enqueueHarnessEvent(sessionId, {
        type: "session.error",
        message: error instanceof Error ? error.message : String(error),
      });
  } finally {
    if (turnGen.current.get(sessionId) === gen) {
      flushHarnessEvents();
      await flushSessionCheckpoint(sessionId);
      setSessions((prev) =>
        prev.map((s) => (s.id === sessionId ? stopStreaming(s) : s)),
      );
      window.setTimeout(() => {
        const finished = sessionsRef.current.find((s) => s.id === sessionId);
        const visible = sessionId === activeSessionIdRef.current;
        const irgatReports = takeIrgatReport(sessionId);
        if (finished && !isHiddenRun(sessionId) && !irgatReports)
          void announceSessionFinished(finished, visible);
      }, 0);
      notifyReviewChanged(sessionId);
      notifyGitChanged(workCwd);
      nudgeWorkspace(workCwd);
      nudgeWatchedFiles();
    }
  }
}

/**
 * Follow a turn the local engine kept running while this chat's window was
 * closed: what it produced is shown again from the engine, then live, and the
 * turn ends like any other. Resolves false when the engine has no running
 * turn for the chat.
 */
export async function takeOverLocalEngineTurn(
  ctx: TakeOverKeptSessionTurnContext,
  sessionId: string,
): Promise<boolean> {
  const {
    sessionsRef,
    setSessions,
    turnGen,
    enqueueHarnessEvent,
    flushHarnessEvents,
    activeSessionIdRef,
  } = ctx;
  const session = sessionsRef.current.find((s) => s.id === sessionId);
  if (!session || session.busy || !routesToLocalEngine(session)) return false;
  const gen = (turnGen.current.get(sessionId) ?? 0) + 1;
  const workCwd = sessionWorkCwd(session);
  let attached = false;
  try {
    return await localEngineTransport().resume(session, {
      onAttached: () => {
        attached = true;
        turnGen.current.set(sessionId, gen);
        sessionsRef.current = sessionsRef.current.map((s) =>
          s.id === sessionId ? prepareLocalEngineResume(s) : s,
        );
        setSessions((prev) =>
          prev.map((s) =>
            s.id === sessionId ? prepareLocalEngineResume(s) : s,
          ),
        );
      },
      onEvent: (event) => {
        if (turnGen.current.get(sessionId) === gen)
          enqueueHarnessEvent(sessionId, event);
      },
      onUpdate: (update) => {
        if (turnGen.current.get(sessionId) !== gen) return;
        flushHarnessEvents();
        setSessions((prev) =>
          prev.map((s) =>
            s.id === sessionId ? mergeLocalEngineTurn(s, update) : s,
          ),
        );
      },
    });
  } catch (error) {
    if (attached && turnGen.current.get(sessionId) === gen)
      enqueueHarnessEvent(sessionId, {
        type: "session.error",
        message: error instanceof Error ? error.message : String(error),
      });
    return attached;
  } finally {
    if (attached && turnGen.current.get(sessionId) === gen) {
      flushHarnessEvents();
      await flushSessionCheckpoint(sessionId);
      setSessions((prev) =>
        prev.map((s) => (s.id === sessionId ? stopStreaming(s) : s)),
      );
      window.setTimeout(() => {
        const finished = sessionsRef.current.find((s) => s.id === sessionId);
        if (finished && !isHiddenRun(sessionId))
          void announceSessionFinished(
            finished,
            sessionId === activeSessionIdRef.current,
          );
      }, 0);
      notifyReviewChanged(sessionId);
      notifyGitChanged(workCwd);
      nudgeWorkspace(workCwd);
      nudgeWatchedFiles();
    }
  }
}

export type SaveSessionDraftContext = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
};

export function saveSessionDraft(
  ctx: SaveSessionDraftContext,
  sessionId: string,
  text: string,
  attachments: Attachment[] = [],
  appRequestId?: string,
) {
  const { sessionsRef, setSessions } = ctx;
  const current = sessionsRef.current.find(
    (session) => session.id === sessionId,
  );
  if (current && remoteProjectFor(current.cwd))
    return !!remoteSessionActions(sessionId)?.saveDraft(text, attachments);
  if (
    !current ||
    current.busy ||
    sessionDraftBlock(current) ||
    current.inboxAsk ||
    current.worktreeRemoved ||
    (!text.trim() && attachments.length === 0)
  ) {
    return false;
  }
  const placeholderTitle = canReplaceSessionTitle(
    current.title,
    current.harness,
    HARNESS_LABEL[current.harness],
  );
  const title = placeholderTitle
    ? titleFromPrompt(text, current.harness, attachments)
    : current.title;
  setSessions((prev) =>
    prev.map((session) =>
      session.id === sessionId && !sessionDraftBlock(session)
        ? {
            ...session,
            title,
            blocks: [
              ...session.blocks,
              {
                id: crypto.randomUUID(),
                role: "user",
                text,
                ...(attachments.length > 0 ? { attachments } : {}),
                draft: true,
                ...(appRequestId ? { appRequestId } : {}),
              },
            ],
          }
        : session,
    ),
  );
  return true;
}

export type RetrySideQuestionContext = {
  sessionsRef: RefObject<Session[]>;
  updateBtwThread: (
    sessionId: string,
    userBlockId: string,
    threadId: string,
    update: (thread: BtwThread | undefined) => BtwThread | undefined,
  ) => Session | undefined;
  runBtwRequest: (input: {
    sessionId: string;
    userBlockId: string;
    source: Session;
    thread: BtwThread;
    harness: HarnessId;
  }) => void;
};

export function retrySideQuestion(
  ctx: RetrySideQuestionContext,
  sessionId: string,
  turn: Block[],
  threadId: string,
) {
  const { sessionsRef, updateBtwThread, runBtwRequest } = ctx;
  const source = sessionsRef.current.find(
    (session) => session.id === sessionId,
  );
  const sourceUserId = turn.find((block) => block.role === "user")?.id;
  const turnHarness = source
    ? harnessForTurn(source.blocks, turn, source.harness)
    : undefined;
  const sourceBlock = source?.blocks.find(
    (block) => block.id === sourceUserId && block.role === "user",
  );
  const existing = sourceBlock?.btwThreads?.find(
    (thread) => thread.id === threadId,
  );
  const threadHarness = source
    ? (existing?.harness ??
      btwTurnHarness(source.blocks, turn, source.harness) ??
      turnHarness)
    : undefined;
  if (
    !source ||
    !supportsBtwHarness(threadHarness) ||
    source.worktreeRemoved ||
    !sourceUserId
  ) {
    return;
  }
  if (!sourceBlock || !existing || existing.status !== "error") return;
  const thread: BtwThread = {
    ...existing,
    status: "running",
    updatedAt: Date.now(),
    error: undefined,
    pendingBlocks: [],
  };
  const updated = updateBtwThread(
    sessionId,
    sourceUserId,
    threadId,
    () => thread,
  );
  if (!updated) return;
  runBtwRequest({
    sessionId,
    userBlockId: sourceUserId,
    source: updated,
    thread,
    harness: thread.harness ?? threadHarness!,
  });
}

export type ResumeSessionQueueContext = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  onSubmit: (
    sessionId: string,
    text: string,
    attachments?: Attachment[] | undefined,
    options?: SubmitOptions | undefined,
  ) => boolean;
};

export function resumeSessionQueue(
  ctx: ResumeSessionQueueContext,
  sessionId: string,
) {
  const { sessionsRef, setSessions, onSubmit } = ctx;
  const session = sessionsRef.current.find((entry) => entry.id === sessionId);
  if (
    !session ||
    (session.busy &&
      !irgatForSession(sessionId) &&
      !session.queuedMessages?.some((message) => message.error)) ||
    session.queueStatus !== "paused" ||
    !session.queuedMessages?.length
  ) {
    return;
  }
  if (irgatForSession(sessionId)) {
    setSessions((prev) =>
      prev.map((entry) =>
        entry.id === sessionId
          ? entry.usageLimit
            ? resumeIrgatUsageLimit(entry)
            : {
                ...entry,
                queueStatus: "active",
                queuedMessages: entry.queuedMessages?.map((message) => ({
                  ...message,
                  error: undefined,
                })),
              }
          : entry,
      ),
    );
    return;
  }
  // A message the provider never accepted: Retry sends it, not a continue.
  if (session.queuedMessages.some((message) => message.error)) {
    setSessions((prev) =>
      prev.map((entry) =>
        entry.id === sessionId ? retryUnsentMessages(entry) : entry,
      ),
    );
    return;
  }
  setSessions((prev) =>
    prev.map((entry) =>
      entry.id === sessionId ? { ...entry, queueStatus: "resuming" } : entry,
    ),
  );
  onSubmit(sessionId, CONTINUE_PROMPT, [], {
    followUpBehavior: "steer",
  });
}

export type ChangeSessionModelContext = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
};

export function changeSessionModel(
  ctx: ChangeSessionModelContext,
  sessionId: string,
  harness: HarnessId,
  model: string,
) {
  const { sessionsRef, setSessions } = ctx;
  const current = sessionsRef.current.find((s) => s.id === sessionId);
  if (!current) return;
  if (isPreparingHandoff(current)) return;
  const resolved = resolveModel(harness, model);
  saveRecentModelChoice(resolved.harness, resolved.id);
  if (current.modelSettings) {
    saveLastModelSettings(current.modelSettings, "fill");
  }
  const modelSettings = preferredModelSettings(resolved, current.modelSettings);
  const plan = planComposerSwitch(current, harness);
  const recoverLimit =
    !current.busy &&
    !!current.usageLimit &&
    (current.harness !== harness || current.model !== resolved.id);
  if (plan.kind === "empty") {
    void forgetHarnessSession(plan.forget, sessionId);
  }
  setSessions((prev) =>
    prev.map((s) => {
      if (s.id !== sessionId) return s;
      let next = withHarnessChoice(s, harness, resolved.id, modelSettings);
      if (plan.kind === "arm") {
        next = { ...next, pendingSwitch: plan.pending };
      } else if (plan.kind === "revert") {
        next = {
          ...next,
          pendingSwitch: undefined,
          ...(plan.restoreProviderSessionId
            ? { providerSessionId: plan.restoreProviderSessionId }
            : { providerSessionId: undefined }),
          ...(plan.restoreProviderAccountId
            ? { providerAccountId: plan.restoreProviderAccountId }
            : { providerAccountId: undefined }),
        };
      } else if (plan.kind === "empty") {
        next = { ...next, pendingSwitch: undefined };
      }
      return recoverLimit
        ? isIrgatSession(sessionId)
          ? resumeIrgatUsageLimit(next)
          : resumeUsageLimitedSession(next)
        : next;
    }),
  );
}

export type ForkSessionAtContext = {
  sessionsRef: RefObject<Session[]>;
  enqueueHarnessEvent: (sessionId: string, event: HarnessEvent) => void;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  onOpenIrgat: (irgatId: string, childId?: string) => Promise<void>;
  openFreeChat: (id?: string) => void;
  appendTab: (tab: WorkspaceTab, cwd?: string) => void;
  setActiveTabId: (id: string) => void;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
};

export async function forkSessionAt(
  ctx: ForkSessionAtContext,
  sourceId: string,
  turn?: Block[],
  reveal = true,
): Promise<Session | undefined> {
  const {
    sessionsRef,
    enqueueHarnessEvent,
    setSessions,
    onOpenIrgat,
    openFreeChat,
    appendTab,
    setActiveTabId,
    setComposerFocused,
  } = ctx;
  const loaded = sessionsRef.current.find((session) => session.id === sourceId);
  if (!loaded || !canForkSession(loaded)) return undefined;
  const source = loaded.irgatTranscript
    ? { ...loaded, blocks: await wholeSessionBlocks(loaded) }
    : loaded;
  const plan = planFork(source, turn);
  // The end of a running turn is not a place to cut yet.
  if (!plan || (source.busy && plan.nextPrompt == null)) return undefined;
  const owner = irgatForSession(source.id);
  const cwd = sessionWorkCwd(source);
  let providerSessionId: string | null = null;
  if (
    source.providerSessionId &&
    canForkHarnessSession(source.harness) &&
    (!source.busy || source.harness === "claude")
  ) {
    providerSessionId = await forkHarnessSession({
      harness: source.harness,
      sessionId: source.id,
      cwd,
      model: source.model,
      modelSettings: source.modelSettings,
      providerAccountId: source.providerAccountId,
      runtimeMode: source.runtimeMode,
      ephemeral: source.ephemeral === true,
      codexStore: owner ? "irgat" : undefined,
      providerSessionId: source.providerSessionId,
      keepTurns: plan.keepTurns,
      ...(plan.nextPrompt != null ? { nextPrompt: plan.nextPrompt } : {}),
      ...(plan.throughProviderTurnId
        ? { throughProviderTurnId: plan.throughProviderTurnId }
        : {}),
      onEvent: (event) => enqueueHarnessEvent(source.id, event),
    }).catch(() => null);
  }
  const fresh = owner
    ? createIrgatChildSession(
        owner.id,
        source,
        (id) => sessionsRef.current.find((entry) => entry.id === id)?.title,
      )
    : newSession(
        source.harness,
        source.cwd,
        source.model,
        source.runtimeMode,
        source.modelSettings,
      );
  const session = forkedSession({
    source,
    plan,
    fresh,
    dividerId: crypto.randomUUID(),
    providerSessionId,
  });
  if (providerSessionId) {
    bindHarnessSession(
      session.harness,
      session.id,
      providerSessionId,
      cwd,
      session.providerAccountId,
    );
  }
  updateSessionState(sessionsRef, setSessions, (sessions) => [
    ...sessions,
    session,
  ]);
  if (owner) {
    // Like New chat: the roster lists this child, so store it first.
    try {
      await upsertSession(session);
    } catch (error) {
      updateIrgat(owner.id, (irgat) => ({
        ...irgat,
        childSessionIds: irgat.childSessionIds?.filter(
          (id) => id !== session.id,
        ),
      }));
      updateSessionState(sessionsRef, setSessions, (sessions) =>
        sessions.filter((entry) => entry.id !== session.id),
      );
      throw error;
    }
    if (reveal) await onOpenIrgat(owner.id, session.id);
  }
  if (!reveal) return session;
  if (owner) {
    // Opened on its Irgat's page above.
  } else if (isFreeChatSession(source)) openFreeChat(session.id);
  else {
    const tab = newTab(session.id);
    appendTab(tab, source.cwd);
    setActiveTabId(tab.id);
  }
  setComposerFocused(true);
  return session;
}

export type LinkSessionWorkItemContext = {
  sessionsRef: RefObject<Session[]>;
  history: SessionSummary[];
  invalidateLoadedSession: (sessionId: string) => void;
  loadedSessionCache: RefObject<Map<string, Session>>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  setHistory: Dispatch<SetStateAction<SessionSummary[]>>;
  setStoredLinkedSessions: Dispatch<SetStateAction<SessionSummary[]>>;
  setLinkedWorkItemPanels: Dispatch<
    SetStateAction<ReadonlyMap<string, LinkedWorkItemPanelState>>
  >;
  refreshHistory: (cwd: string) => Promise<void>;
  sidebarCwd: string;
};

export function linkSessionWorkItem(
  ctx: LinkSessionWorkItemContext,
  sessionId: string,
  linkedWorkItem: LinkedWorkItem | undefined,
) {
  const {
    sessionsRef,
    history,
    invalidateLoadedSession,
    loadedSessionCache,
    setSessions,
    setHistory,
    setStoredLinkedSessions,
    setLinkedWorkItemPanels,
    refreshHistory,
    sidebarCwd,
  } = ctx;
  const previousLinkedWorkItem =
    sessionsRef.current.find((session) => session.id === sessionId)
      ?.linkedWorkItem ??
    history.find((session) => session.id === sessionId)?.linkedWorkItem;
  invalidateLoadedSession(sessionId);
  loadedSessionCache.current.delete(sessionId);

  const nextSessions = sessionsRef.current.map((session) =>
    session.id === sessionId ? { ...session, linkedWorkItem } : session,
  );
  sessionsRef.current = nextSessions;
  setSessions(nextSessions);
  setHistory((current) =>
    current.map((session) =>
      session.id === sessionId ? { ...session, linkedWorkItem } : session,
    ),
  );
  setStoredLinkedSessions((current) =>
    linkedWorkItem
      ? current.map((session) =>
          session.id === sessionId ? { ...session, linkedWorkItem } : session,
        )
      : current.filter((session) => session.id !== sessionId),
  );
  setLinkedWorkItemPanels((current) => {
    if (!current.has(sessionId)) return current;
    const next = new Map(current);
    next.delete(sessionId);
    return next;
  });

  void setSessionLinkedWorkItem(sessionId, linkedWorkItem).catch((error) => {
    const rolledBackSessions = sessionsRef.current.map((session) =>
      session.id === sessionId && session.linkedWorkItem === linkedWorkItem
        ? { ...session, linkedWorkItem: previousLinkedWorkItem }
        : session,
    );
    sessionsRef.current = rolledBackSessions;
    setSessions(rolledBackSessions);
    setHistory((current) =>
      current.map((session) =>
        session.id === sessionId && session.linkedWorkItem === linkedWorkItem
          ? { ...session, linkedWorkItem: previousLinkedWorkItem }
          : session,
      ),
    );
    setStoredLinkedSessions((current) =>
      previousLinkedWorkItem
        ? current.map((session) =>
            session.id === sessionId
              ? {
                  ...session,
                  linkedWorkItem: previousLinkedWorkItem,
                }
              : session,
          )
        : current.filter((session) => session.id !== sessionId),
    );
    void refreshHistory(sidebarCwd);
    void message(
      `Could not update this conversation's GitHub link.\n\n${String(error)}`,
      { title: "Irgatos", kind: "error" },
    );
  });
}

export type DispatchQueuedMessagesContext = {
  sessions: Session[];
  setSessions: Dispatch<SetStateAction<Session[]>>;
  queueDispatchingRef: RefObject<Set<string>>;
  sessionsRef: RefObject<Session[]>;
  submitSession: (
    sessionId: string,
    text: string,
    attachments?: Attachment[],
    options?: SubmitOptions,
  ) => SubmissionAcceptance;
  setQueueDispatchVersion: Dispatch<SetStateAction<number>>;
};

/** Sends each idle session's next queued message, or steers a running Irgat turn with it. */
export function dispatchQueuedMessages(ctx: DispatchQueuedMessagesContext) {
  const {
    sessions,
    setSessions,
    queueDispatchingRef,
    sessionsRef,
    submitSession,
    setQueueDispatchVersion,
  } = ctx;
  const timers: number[] = [];
  const scheduled = new Set<string>();
  for (const session of sessions) {
    const queued = session.queuedMessages ?? [];
    if (queued.length === 0) continue;

    if (!session.busy && session.queueStatus === "resuming") {
      setSessions((prev) =>
        prev.map((entry) =>
          entry.id === session.id ? { ...entry, queueStatus: "active" } : entry,
        ),
      );
      continue;
    }
    // Its provider is out of quota: the prompt waits for the reset.
    if (!session.busy && providerOnHold(session)) continue;
    if (
      !(
        canDispatchQueuedHead(session) ||
        (irgatForSession(session.id) &&
          canSteerQueuedHead(session) &&
          canSteerHarness(session.harness) &&
          !consumeOperatorCommand(queued[0].text).matched)
      ) ||
      queueDispatchingRef.current.has(session.id)
    ) {
      continue;
    }

    const next = queued[0];
    if (!next) continue;
    queueDispatchingRef.current.add(session.id);
    scheduled.add(session.id);
    timers.push(
      window.setTimeout(async () => {
        scheduled.delete(session.id);
        const latest = sessionsRef.current.find(
          (entry) => entry.id === session.id,
        );
        const head = latest?.queuedMessages?.[0];
        if (
          !latest ||
          !head ||
          head.id !== next.id ||
          (!latest.busy && providerOnHold(latest)) ||
          !(
            canDispatchQueuedHead(latest) ||
            (irgatForSession(latest.id) &&
              canSteerQueuedHead(latest) &&
              canSteerHarness(latest.harness) &&
              !consumeOperatorCommand(head.text).matched)
          )
        ) {
          queueDispatchingRef.current.delete(session.id);
          return;
        }
        const steering = latest.busy;
        if (steering)
          setSessions((prev) =>
            prev.map((entry) =>
              entry.id === session.id
                ? { ...entry, sendingQueuedMessageId: head.id }
                : entry,
            ),
          );
        try {
          const accepted = await submitSession(
            session.id,
            head.text,
            head.attachments,
            {
              queuedMessageId: head.id,
              followUpBehavior: steering ? "steer" : undefined,
              noteCard: head.noteCard,
              handoffCard: head.handoffCard,
              intent: head.intent,
              ...(head.irgatSessionCompletion
                ? {
                    irgatSessionCompletion: head.irgatSessionCompletion,
                    appRequestId: head.id,
                  }
                : {}),
            },
          );
          // A preflight rejection must not repeatedly retry or hide the message.
          if (!accepted && irgatForSession(session.id)) {
            const current = sessionsRef.current.find(
              (entry) => entry.id === session.id,
            );
            if (
              current &&
              (steering
                ? canSteerQueuedHead(current)
                : canDispatchQueuedHead(current)) &&
              current.queuedMessages?.[0] === head
            ) {
              setSessions((prev) =>
                prev.map((entry) =>
                  entry.id === session.id
                    ? {
                        ...entry,
                        queueStatus: "paused",
                        queuedMessages: entry.queuedMessages?.map((message) =>
                          message.id === head.id
                            ? {
                                ...message,
                                error:
                                  "Delivery is unavailable. Retry when the agent is ready.",
                              }
                            : message,
                        ),
                      }
                    : entry,
                ),
              );
            }
          }
          if (accepted || steering)
            setQueueDispatchVersion((value) => value + 1);
        } catch (error) {
          setSessions((prev) =>
            prev.map((entry) =>
              entry.id === session.id
                ? {
                    ...entry,
                    queueStatus: "paused",
                    queuedMessages: entry.queuedMessages?.map((message) =>
                      message.id === head.id
                        ? {
                            ...message,
                            error:
                              error instanceof Error
                                ? error.message
                                : String(error),
                          }
                        : message,
                    ),
                  }
                : entry,
            ),
          );
        } finally {
          queueDispatchingRef.current.delete(session.id);
          if (steering)
            setSessions((prev) =>
              prev.map((entry) =>
                entry.id === session.id
                  ? { ...entry, sendingQueuedMessageId: undefined }
                  : entry,
              ),
            );
        }
      }, 0),
    );
  }
  return () => {
    for (const timer of timers) window.clearTimeout(timer);
    for (const id of scheduled) queueDispatchingRef.current.delete(id);
  };
}

export type StopSideQuestionContext = {
  btwRequestsRef: RefObject<
    Map<string, { sessionId: string; controller: AbortController }>
  >;
  updateBtwThread: (
    sessionId: string,
    userBlockId: string,
    threadId: string,
    update: (thread: BtwThread | undefined) => BtwThread | undefined,
  ) => Session | undefined;
};

export function stopSideQuestion(
  ctx: StopSideQuestionContext,
  sessionId: string,
  turn: Block[],
  threadId: string,
) {
  const { btwRequestsRef, updateBtwThread } = ctx;
  const sourceUserId = turn.find((block) => block.role === "user")?.id;
  if (!sourceUserId) return;
  const key = `${sessionId}:${threadId}`;
  btwRequestsRef.current.get(key)?.controller.abort();
  btwRequestsRef.current.delete(key);
  updateBtwThread(sessionId, sourceUserId, threadId, (thread) => {
    if (!thread || thread.status !== "running") return thread;
    const harness = thread.harness;
    const userMessageId =
      thread.messages[thread.messages.length - 1]?.id ?? thread.id;
    const pending = thread.pendingBlocks ?? [];
    const blocks =
      pending.length > 0 && harness
        ? sealBtwResponseBlocks(
            pending,
            harness,
            thread.model ?? "",
            userMessageId,
          )
        : [];
    const text = blocks
      .filter((block) => block.role === "assistant")
      .map((block) => block.text)
      .join("\n\n")
      .trim();
    const now = Date.now();
    return {
      ...thread,
      status: "ready",
      updatedAt: now,
      pendingBlocks: undefined,
      error: undefined,
      messages: blocks.length
        ? [
            ...thread.messages,
            {
              id: crypto.randomUUID(),
              role: "assistant",
              text,
              createdAt: now,
              blocks,
            },
          ]
        : thread.messages,
    };
  });
}

export type ChangeSideQuestionModelContext = {
  sessionsRef: RefObject<Session[]>;
  updateBtwThread: (
    sessionId: string,
    userBlockId: string,
    threadId: string,
    update: (thread: BtwThread | undefined) => BtwThread | undefined,
  ) => Session | undefined;
};

export function changeSideQuestionModel(
  ctx: ChangeSideQuestionModelContext,
  sessionId: string,
  turn: Block[],
  threadId: string,
  model: string,
  modelSettings: Record<string, string>,
) {
  const { sessionsRef, updateBtwThread } = ctx;
  const source = sessionsRef.current.find(
    (session) => session.id === sessionId,
  );
  const sourceUserId = turn.find((block) => block.role === "user")?.id;
  const turnHarness = source
    ? harnessForTurn(source.blocks, turn, source.harness)
    : undefined;
  const nextModel = model.trim();
  const sourceBlock = source?.blocks.find(
    (block) => block.id === sourceUserId && block.role === "user",
  );
  const threadHarness = source
    ? (sourceBlock?.btwThreads?.find((thread) => thread.id === threadId)
        ?.harness ??
      btwTurnHarness(source.blocks, turn, source.harness) ??
      turnHarness)
    : undefined;
  if (
    !source ||
    !supportsBtwHarness(threadHarness) ||
    source.worktreeRemoved ||
    !sourceUserId ||
    !nextModel
  ) {
    return;
  }
  updateBtwThread(sessionId, sourceUserId, threadId, (thread) =>
    thread
      ? {
          ...thread,
          model: nextModel,
          modelSettings,
          updatedAt: Date.now(),
        }
      : undefined,
  );
}

export type SelectHistorySessionContext = {
  workspaceNavigation: { cancel: () => void };
  ensureOpenSession: (sessionId: string) => Promise<Session | null>;
  onOpenIrgat: (irgatId: string, childId?: string) => Promise<void>;
  openFreeChat: (id?: string) => void;
  setInspectedWorkerId: Dispatch<SetStateAction<string | null>>;
  setProjectCwd: Dispatch<SetStateAction<string>>;
  linkedSessionUpdatesRef: RefObject<ReadonlyMap<string, LinkedSessionUpdate>>;
  focusOpenSession: (sessionId: string) => boolean;
  revealLinkedSessionUpdate: (
    sessionId: string,
    update: LinkedSessionUpdate,
  ) => void;
  replaceBlankPaneWithSession: (session: Session) => boolean;
  appendTab: (tab: WorkspaceTab, cwd?: string) => void;
  setActiveTabId: (id: string) => void;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
};

export async function selectHistorySession(
  ctx: SelectHistorySessionContext,
  sessionId: string,
) {
  const {
    workspaceNavigation,
    ensureOpenSession,
    onOpenIrgat,
    openFreeChat,
    setInspectedWorkerId,
    setProjectCwd,
    linkedSessionUpdatesRef,
    focusOpenSession,
    revealLinkedSessionUpdate,
    replaceBlankPaneWithSession,
    appendTab,
    setActiveTabId,
    setComposerFocused,
  } = ctx;
  workspaceNavigation.cancel();
  let session = await ensureOpenSession(sessionId);
  if (!session || session.inboxAsk) return;
  const irgat = irgatForSession(session.id);
  if (irgat) {
    await onOpenIrgat(irgat.id, session.id);
    return;
  }
  if (isFreeChatSession(session)) {
    openFreeChat(session.id);
    return;
  }
  const parentId =
    session.orchestrationLeadId ?? orchestrator.forSession(sessionId)?.leadId;
  if (parentId && parentId !== sessionId) {
    setInspectedWorkerId(sessionId);
    session = await ensureOpenSession(parentId);
    if (!session) return;
  }
  if (looksLikeProject(session.cwd))
    setProjectCwd(normalizeProjectPath(session.cwd));
  const linkedUpdate = linkedSessionUpdatesRef.current.get(session.id);
  if (focusOpenSession(session.id)) {
    if (linkedUpdate) revealLinkedSessionUpdate(session.id, linkedUpdate);
    return;
  }
  if (replaceBlankPaneWithSession(session)) {
    if (linkedUpdate) revealLinkedSessionUpdate(session.id, linkedUpdate);
    return;
  }
  const tab = newTab(session.id);
  appendTab(tab, session.cwd);
  setActiveTabId(tab.id);
  setComposerFocused(true);
  if (linkedUpdate) revealLinkedSessionUpdate(session.id, linkedUpdate);
}

export type RepairSessionChecksContext = {
  ensureOpenSession: (sessionId: string) => Promise<Session | null>;
  sessionDefaults: Pick<Session, "runtimeMode"> | undefined;
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  onSubmit: (
    sessionId: string,
    text: string,
    attachments?: Attachment[] | undefined,
    options?: SubmitOptions | undefined,
  ) => boolean;
  setInboxViewOpen: Dispatch<SetStateAction<boolean>>;
  setNotesViewOpen: Dispatch<SetStateAction<boolean>>;
  setSearchViewOpen: Dispatch<SetStateAction<boolean>>;
  setSidebarTab: (tab: SidebarTabId, project?: string) => void;
  onSelectHistorySession: (sessionId: string) => Promise<void>;
};

export async function repairSessionChecks(
  ctx: RepairSessionChecksContext,
  item: InboxItem,
  request: CiRepairRequest,
  sessionId?: string,
) {
  const {
    ensureOpenSession,
    sessionDefaults,
    sessionsRef,
    setSessions,
    onSubmit,
    setInboxViewOpen,
    setNotesViewOpen,
    setSearchViewOpen,
    setSidebarTab,
    onSelectHistorySession,
  } = ctx;
  const cwd = item.projectPath;
  if (!cwd) throw new Error("Choose a local project for this PR first.");
  let session = sessionId ? await ensureOpenSession(sessionId) : undefined;
  if (
    sessionId &&
    (!session ||
      session.inboxAsk ||
      session.orchestrationLeadId ||
      !sameProjectPath(session.cwd, cwd))
  ) {
    throw new Error("Choose a chat from this project.");
  }
  if (
    session &&
    (session.busy || session.pendingSwitch || isPreparingHandoff(session))
  ) {
    throw new Error(
      "This chat is busy. Choose another chat or start a new one.",
    );
  }
  if (!session) {
    session = {
      ...newDefaultSession(cwd, sessionDefaults?.runtimeMode),
      title: `Fix CI #${item.number}: ${item.title}`,
      linkedWorkItem: linkedWorkItemFromInboxItem(item) ?? undefined,
    };
    const next = [...sessionsRef.current, session];
    sessionsRef.current = next;
    setSessions(next);
  }
  const repairSessionId = session.id;
  trackCiRepair(cwd, request, repairSessionId, (settle) =>
    onSubmit(repairSessionId, request.text, [], {
      ciRepair: request,
      noteCard: undefined,
      handoffCard: undefined,
      onSettled: (outcome) => settle(outcome.status),
    }),
  );
  setInboxViewOpen(false);
  setNotesViewOpen(false);
  setSearchViewOpen(false);
  setSidebarTab("sessions", cwd);
  await onSelectHistorySession(session.id);
}
