import {
  type LocalEngineHarness,
  localEngineTransport,
  routesToLocalEngine,
} from "../../features/local-engine/model/localEngineTransport";
import { currentWorkspace } from "./workspaceLayoutController";
import {
  type SubmissionAcceptance,
  submitAfterProjectSync,
} from "../model/submissionAcceptance";
import {
  type ControlOutcome,
  orchestrator,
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
import {
  type HarnessEvent,
  cancelHarnessTurn,
  canRewindHarnessLastTurn,
  rewindHarnessLastTurn,
  forgetHarnessSession,
  generateHarnessBranchName,
  migrateIrgatxSession,
  isLiveHarness,
  promoteLastAssistantToPlan,
  sendHarnessTurn,
  stopHarnessSession,
  stopStreaming,
  pickTextHarness,
  bindHarnessSession,
} from "../../integrations/harness";
import {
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
} from "../../features/sessions/model/handoff";
import {
  notifyReviewChanged,
  beginSessionTurn,
  finishSessionTurn,
  flushSessionCheckpoint,
} from "../../features/sessions/model/checkpoint";
import { nudgeWatchedFiles } from "../../features/files/model/fileWatch";
import { resolveModel, saveRecentModelChoice } from "../../features/sessions/model/models";
import { isEqualOrInside, pathKey } from "../../shared/lib/paths";
import {
  HARNESS_LABEL,
  type Attachment,
  type Block,
  type Session,
  canReplaceSessionTitle,
  sessionWorkCwd,
  titleFromPrompt,
} from "../../features/sessions/model/session";
import {
  usageLimitRegistry,
} from "../../features/quotas/model/usageLimitStore";
import { composeNoteMessage } from "../../features/notes";
import { CONTINUE_PROMPT } from "../../features/sessions/model/inFlight";
import { appWindowTokens } from "../../features/sessions/model/appWindows";
import {
  enqueueIrgatMessage,
  typedMessageWaits,
} from "../../features/irgats/model/irgatMessaging";
import { takeIrgatReport } from "../../features/irgats/model/irgatSessionCompletion";
import { irgatMessagePrompt } from "../../features/irgats/model/irgatDirectMessages";
import { discoverOrchestrationSettings } from "../../features/orchestration/model/orchestrationCatalog";
import { flushSync } from "react-dom";
import {
  createWorktree,
  namedWorktreeBranch,
  renameWorktreeBranch,
  temporaryWorktreeBranchName,
} from "../../features/source-control/model/worktrees";
import {
  displayAttachments,
  prepareAttachments,
} from "../../features/sessions/model/attachments";
import { requestOutgoingHandoff } from "../../features/sessions/model/handoffTurn";
import { saveHandoffTranscript } from "../../features/sessions/data/handoffTranscriptFile";
import { sessionEditPaths } from "../../features/sessions/model/checkpointEdits";
import {
  createEditedResendAttempt,
} from "../../features/sessions/model/editLastTurn";
import {
  buildPlanPrompt,
  isProviderFailureText,
  planTurnKey,
  planTurnPrompt,
} from "../../features/sessions/model/plan";
import { synchronizeProjectLocation } from "../../features/projects/model/projectLocation";
import { looksLikeProject } from "../../features/projects/model/recents";
import {
  providerAccountExists,
  selectedProviderAccountId,
  supportsProviderAccounts,
} from "../../features/providers/model/providerAccounts";
import {
  queuedMessageForSubmit,
} from "../../features/sessions/model/messageQueue";
import { syncDockBadge } from "../../features/notifications/model/dockBadge";
import { announceSessionFinished } from "../../features/notifications/model/notifications";
import { preparePrompt } from "../../features/sessions/model/promptPreparation";
import {
  applyAdhdCommand,
  parseAdhdCommand,
} from "../../features/adhd/model/adhdMode";
import {
  applyPonytailCommand,
  parsePonytailCommand,
} from "../../features/ponytail/model/ponytailMode";
import {
  consumeOperatorCommand,
  operatorEnabledInThread,
} from "../../features/sessions/model/operatorCommand";
import {
  findIrgat,
  isIrgatSession,
  irgatForSession,
  irgatMailAccess,
  irgatThatStarted,
} from "../../features/irgats/model/irgat";
import { ingestIrgatTurn } from "../../features/irgats/model/memoryBear";
import {
  hiddenRunIrgat,
  isHiddenRun,
} from "../../features/irgats/model/irgatHabits";
import {
  loadIrgatRotation,
  planRotation,
  restartRotation,
  rotationReason,
  saveIrgatRotation,
} from "../../features/irgats/model/irgatRotation";
import { isNativeCommandPrompt } from "../../features/skills/model/skills";
import { SECOND_OPINION_TITLE } from "../../features/sessions/model/secondOpinion";
import { remoteProjectFor } from "../../features/connections/model/remoteProjects";
import { inboxAskPrompt } from "../../features/inbox/model/inboxAsk";
import { setSessionMailAccess } from "../../features/mail/model/mail";
import {
  bindIrgatSessionScope,
  irgatWorkspacePath,
  rememberIrgatWorkspaceDir,
} from "../../features/irgats/model/irgatScope";
import { mainIrgatId } from "../../features/irgats/model/mainIrgat";
import { migratedIrgatCwd, movedIrgatSession } from "../../features/irgats/model/irgatWorkspace";
import {
  type SubmitOptions,
  withPlanStatus,
  lastAssistantTextInTurn,
  userTurnCards,
  withPlanBuildTarget,
  trackSessionEdits,
  nudgeWorkspace,
  nudgeOpenEditors,
} from "./session/sessionHelpers";
import { patchRoundModelSettings } from "../../features/code-pipeline/model/patchRoundEffort";
import type { SessionTurnContext } from "./session/sessionTurnContext";
import { submitRemoteSessionTurn } from "./session/remoteSessionTurn";
import {
  type BusyFollowUp,
  followUpBusySession,
  steerQueuedIrgatMessage,
} from "./session/busySessionFollowUp";
import {
  committedTurnSession,
  launchTurnTitleGeneration,
} from "./session/submittedTurn";
import { buildTurnAppContext } from "./session/turnAppContext";
import {
  freshTurnText,
  recordTurnContext,
} from "./session/turnContextFollowThrough";
import { settleSessionTurn } from "./session/settleSessionTurn";

export {
  sessionProviderHold,
  providerOnHold,
  withPlanStatus,
  lastAssistantTextInTurn,
  setsEqual,
  userTurnCards,
  withHarnessChoice,
  withPlanBuildTarget,
  lastUserBlockId,
  providerSignInRequestKey,
  trackSessionEdits,
  nudgeWorkspace,
  nudgeOpenEditors,
  sameSettings,
} from "./session/sessionHelpers";
export type { SubmitOptions, Submit } from "./session/sessionHelpers";
export {
  SessionPersistence,
  useInFlightSessionSync,
} from "./session/sessionPersistence";
export { runSideQuestion } from "./session/runSideQuestion";
export type { RunSideQuestionContext } from "./session/runSideQuestion";
export { answerApproval } from "./session/answerApproval";
export type { AnswerApprovalContext } from "./session/answerApproval";
export {
  submitSideQuestion,
  retrySideQuestion,
  stopSideQuestion,
  changeSideQuestionModel,
} from "./session/sideQuestions";
export type {
  SubmitSideQuestionContext,
  RetrySideQuestionContext,
  StopSideQuestionContext,
  ChangeSideQuestionModelContext,
} from "./session/sideQuestions";

export {
  removeHistorySession,
  selectHistorySession,
} from "./session/historySessionActions";
export type {
  RemoveHistorySessionContext,
  SelectHistorySessionContext,
} from "./session/historySessionActions";
export { launchAutomationRun } from "./session/launchAutomationRun";
export type { LaunchAutomationRunContext } from "./session/launchAutomationRun";
export {
  removeSessionWorktree,
  repairSessionChecks,
} from "./session/sessionWorktree";
export type {
  RemoveSessionWorktreeContext,
  RepairSessionChecksContext,
} from "./session/sessionWorktree";
export {
  stopSessionTurn,
  takeOverKeptSessionTurn,
  takeOverLocalEngineTurn,
} from "./session/turnTakeover";
export type {
  StopSessionTurnContext,
  TakeOverKeptSessionTurnContext,
  TakeOverLocalEngineTurnContext,
} from "./session/turnTakeover";
export {
  resumeSessionQueue,
  dispatchQueuedMessages,
} from "./session/queuedMessages";
export type {
  ResumeSessionQueueContext,
  DispatchQueuedMessagesContext,
} from "./session/queuedMessages";
export {
  compactSessionContext,
  saveSessionDraft,
  changeSessionModel,
} from "./session/sessionContextActions";
export type {
  CompactSessionContextContext,
  SaveSessionDraftContext,
  ChangeSessionModelContext,
} from "./session/sessionContextActions";
export { forkSessionAt } from "./session/forkSessionAt";
export type { ForkSessionAtContext } from "./session/forkSessionAt";
export { launchQuickComposerSession } from "./session/launchQuickComposerSession";
export type { LaunchQuickComposerSessionContext } from "./session/launchQuickComposerSession";
export { selectProviderAccount } from "./session/selectProviderAccount";
export type { SelectProviderAccountContext } from "./session/selectProviderAccount";
export {
  revealLinkedUpdate,
  askAboutInboxItem,
  linkSessionWorkItem,
} from "./session/inboxSessionActions";
export type {
  RevealLinkedUpdateContext,
  AskAboutInboxItemContext,
  LinkSessionWorkItemContext,
} from "./session/inboxSessionActions";
export { resetIrgatChat } from "./session/resetIrgatChat";
export type { ResetIrgatChatContext } from "./session/resetIrgatChat";

export type { SessionTurnContext } from "./session/sessionTurnContext";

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
    enqueueEngineUpdate,
    flushEngineUpdates,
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
    submitAfterProjectSyncRef,
    applyProjectLocationChange,
    activeSessionIdRef,
  } = ctx;
  const remote = sessionsRef.current.find(
    (session) => session.id === sessionId,
  );
  if (remote && remoteProjectFor(remote.cwd))
    return submitRemoteSessionTurn(ctx, sessionId, text, attachments, options);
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
  if (
    irgat &&
    !options?.queuedMessageId &&
    !options?.internal &&
    typedMessageWaits(current)
  ) {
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

  const busyTurn: BusyFollowUp = {
    sessionId,
    current,
    text,
    attachments,
    options,
    intent,
    noteCard,
    handoffCard,
    rawCommand,
    submittedText,
    harnessText,
    initialWorkCwd,
    operatorMatched: operatorCommand.matched,
    irgat,
  };
  if (irgat && current.busy && options?.queuedMessageId)
    return steerQueuedIrgatMessage(ctx, busyTurn);
  if (current.busy && !pendingSwitch) return followUpBusySession(ctx, busyTurn);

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
      prev.map((s) =>
        s.id !== sessionId
          ? s
          : committedTurnSession(s, {
              draftBlock,
              options,
              isFirstTurn,
              titleSeed,
              providerAccountId,
              createDraftWorktree,
              rawCommand,
              editedResend,
              approvedPlan,
              intent,
              live,
              queuedIrgatMessage,
              visibleText,
              visible,
              cards,
              pendingSwitch,
            }),
      ),
    );
  };
  if (!options?.resendEdited) {
    flushSync(commitSubmittedTurn);
  }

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
    const ownWorkspace = ownIrgat && irgatWorkspacePath(ownIrgat.id, workCwd);
    if (ownIrgat && ownWorkspace) rememberIrgatWorkspaceDir(ownIrgat.id, ownWorkspace);
    // An Irgat chat with no provider session (just moved, or reset earlier)
    // starts a fresh one briefed on the chat, never a blank one.
    if (irgat && !pendingSwitch && !editedResend && !irgatRotation)
      irgatRotation = restartRotation(
        current,
        loadIrgatRotation(sessionId),
        Date.now(),
      );
    launchTurnTitleGeneration(
      ctx,
      {
        sessionId,
        gen,
        harness: current.harness,
        live,
        isFirstTurn,
        placeholderTitle,
        titleSeed,
        harnessText,
        attachments,
        providerAccountId,
        options,
      },
      workCwd,
    );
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
      const turnModelSettings = options?.autoReviewBounce
        ? patchRoundModelSettings(current.modelSettings, options.patchRoundEffort)
        : current.modelSettings;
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
                modelSettings: turnModelSettings,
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
                  if (turnGen.current.get(sessionId) === gen)
                    enqueueEngineUpdate(sessionId, update);
                },
              })
              .then(({ text: reply }) => {
                // The reply arrives as blocks, not deltas: a delegating caller
                // still gets its text.
                if (options?.onSettled && reply)
                  controlText = (controlText + reply + "\n").slice(-20_000);
              })
              // The turn's last blocks land before its end (or error) does.
              .finally(() => flushEngineUpdates(sessionId))
          : sendHarnessTurn({
              harness: current.harness,
              sessionId,
              cwd: workCwd,
              model: current.model,
              modelSettings: turnModelSettings,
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
      const built = await buildTurnAppContext(ctx, {
        sessionId,
        current,
        options,
        irgat,
        rawCommand,
        proposing: !!proposalDraft,
        promptText,
        irgatFirstTurn,
        goalFirstTurn,
        irgatRotation,
        editedResend: !!editedResend,
        operatorMatched: operatorCommand.matched,
        workCwd,
        sendText,
      });
      memoryBearIrgat = built.memoryBearIrgat;
      sendText = built.sendText;
      const { irgatRecord } = built;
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
        irgatRecord ??
        findIrgat(hiddenRunIrgat(sessionId) ?? "") ??
        irgatThatStarted(sessionId);
      if (mailOwner) {
        await setSessionMailAccess(sessionId, irgatMailAccess(mailOwner));
        // And the projects and app areas it may reach (irgat_scope.rs).
        await bindIrgatSessionScope(sessionId, mailOwner, mainIrgatId());
      }
      // Claude may find the resumed conversation gone and retry in a fresh
      // one: that one gets the whole soul and the chat so far, not just this
      // message. A turn that already starts fresh never needs it.
      const freshText = freshTurnText(built, {
        sessionId,
        current,
        irgat,
        rawCommand,
        irgatRotation,
      });
      await sendTurn(sendText, prepared, freshText);
      recordTurnContext(ctx, built, sessionId, current, providerFailureSeen);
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
    .finally(() =>
      settleSessionTurn(ctx, {
        sessionId,
        gen,
        options,
        intent,
        proposalId,
        editedResend,
        controlOutcome,
        controlText,
      }),
    );
  return true;
}
