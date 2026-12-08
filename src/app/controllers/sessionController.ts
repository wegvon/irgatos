import {
  useEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { WorkspaceTab } from "../../features/workspace/model/layout";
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
import { notifyGitChanged } from "../../platform/tauri/fs";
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
  steerHarnessTurn,
  stopHarnessSession,
  stopStreaming,
  pickTextHarness,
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
} from "../../features/sessions/model/models";
import {
  resolveWorkspacePath,
  isEqualOrInside,
  pathKey,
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
} from "../../features/sessions/model/session";
import {
  holdAccountId,
  usageLimitRegistry,
} from "../../features/quotas/model/usageLimitStore";
import { queueHold } from "../../features/quotas/model/usageLimitRegistry";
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
} from "../../features/sessions/data/sessionStore";
import {
  inFlightRefs,
  inFlightSnapshotKey,
  shouldWriteInFlightSnapshot,
  CONTINUE_PROMPT,
} from "../../features/sessions/model/inFlight";
import { VOICE_MODE_CONTEXT } from "../../features/voice/model/spokenReply";
import {
  followThroughNudge,
} from "../../features/irgats/model/irgatFollowThrough";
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
} from "../../features/irgats/model/irgatMessaging";
import {
  takeIrgatReport,
} from "../../features/irgats/model/irgatSessionCompletion";
import {
  irgatMessagePrompt,
} from "../../features/irgats/model/irgatDirectMessages";
import { useWorkspaceNavigation } from "../hooks/useWorkspaceNavigation";
import { HarnessEventQueue } from "../model/harnessFlush";
import { invoke } from "@tauri-apps/api/core";
import {
  claimCodeSearchHint,
  codeSearchContext,
} from "../../features/settings/model/semanticSearch";
import {
  discoverOrchestrationSettings,
} from "../../features/orchestration/model/orchestrationCatalog";
import { flushSync } from "react-dom";
import {
  createWorktree,
  namedWorktreeBranch,
  renameWorktreeBranch,
  temporaryWorktreeBranchName,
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
import {
  requestOutgoingHandoff,
} from "../../features/sessions/model/handoffTurn";
import {
  saveHandoffTranscript,
} from "../../features/sessions/data/handoffTranscriptFile";
import {
  sessionEditPaths,
} from "../../features/sessions/model/checkpointEdits";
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
import {
  synchronizeProjectLocation,
} from "../../features/projects/model/projectLocation";
import { looksLikeProject } from "../../features/projects/model/recents";
import {
  planGoalContext,
  recordGoalContext,
} from "../../features/goals/model/goalContext";
import {
  shouldGenerateSessionTitle,
} from "../../features/sessions/model/sessionTitle";
import {
  providerAccountExists,
  selectedProviderAccountId,
  supportsProviderAccounts,
} from "../../features/providers/model/providerAccounts";
import {
  canSteerQueuedHead,
  keepUnsentMessage,
  dequeueQueuedMessage,
  queuedMessageForSubmit,
} from "../../features/sessions/model/messageQueue";
import {
  deliverQueuedFollowUp,
  steerFollowUp,
} from "../../features/sessions/model/queuedFollowUp";
import { syncDockBadge } from "../../features/notifications/model/dockBadge";
import {
  createCompletionGateController,
  gateAppliesToTurn,
  loadProjectGate,
  loadSessionGate,
  resolveCompletionGate,
} from "../../features/sessions/model/completionGate";
import {
  announceSessionFinished,
} from "../../features/notifications/model/notifications";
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
} from "../../features/irgats/model/irgat";
import {
  loadIrgatFiles,
  IRGAT_PROMPT_VERSION,
  planAgentContext,
  irgatContext,
  irgatTurn,
  recordAgentContext,
} from "../../features/irgats/model/irgatFiles";
import {
  claimMacToolsHint,
  installedMacTools,
  macToolsContext,
} from "../../features/macTools/model/macTools";
import {
  habitPostsContext,
  habitRunIrgat,
  isHabitRun,
  unseenHabitPosts,
} from "../../features/irgats/model/irgatHabits";
import {
  liveTurnsContext,
  unseenLiveTurns,
} from "../../features/voice/live/liveTranscript";
import {
  loadIrgatRotation,
  planRotation,
  rotationReason,
  saveIrgatRotation,
} from "../../features/irgats/model/irgatRotation";
import { isNativeCommandPrompt } from "../../features/skills/model/skills";
import {
  SECOND_OPINION_TITLE,
} from "../../features/sessions/model/secondOpinion";
import {
  remoteSessionActions,
  submitWhenRemoteReady,
} from "../../features/connections/model/remoteSessionActions";
import {
  remoteProjectFor,
} from "../../features/connections/model/remoteProjects";
import { inboxAskPrompt } from "../../features/inbox/model/inboxAsk";
import { claimMailHint, mailContext } from "../../features/mail/model/mail";
import {
  resolveLinkedWorkItem,
} from "../../features/sessions/model/sessionWorkItem";
import { isFreeChatSession } from "../../features/freechat/model/freeChat";
import { currentWorkspace } from "./workspaceLayoutController";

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
    }: {
      visibleIds: ReadonlySet<string>;
      now: number;
      skip: (sessionId: string) => boolean;
      persist: (session: Session) => void;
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
    for (const sessionId of this.observed.keys()) {
      if (liveIds.has(sessionId)) continue;
      this.observed.delete(sessionId);
      this.pending.delete(sessionId);
      this.activeTurnSnapshots.delete(sessionId);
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
  removingSessionIds: RefObject<Set<string>>;
  removingWorktreePaths: RefObject<Set<string>>;
  switchingWorktrees: RefObject<Map<string, string>>;
  workspacePins: RefObject<Map<string, string>>;
  workspaceNavigation: ReturnType<typeof useWorkspaceNavigation>;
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
    const pane = remoteSessionActions(sessionId);
    if (pane) return !!pane.submit(text, attachments, options);
    // Launched in the background: its pane has not mounted yet.
    return submitWhenRemoteReady(sessionId, (ready) =>
      ready.submit(text, attachments, options),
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
    operatorCommand.matched ||
    irgat ||
    operatorEnabledInThread(current.blocks);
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
        steerHarnessTurn({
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
        steerHarnessTurn({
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
  const irgatRotation = irgatRotationReason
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
  const proposalId =
    intent === "orchestrate" ? crypto.randomUUID() : undefined;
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
    ...(options?.managed ||
    options?.internal ||
    options?.irgatSessionCompletion
      ? { internal: true }
      : {}),
    ...(options?.irgatSessionCompletion
      ? { irgatSessionCompletion: options.irgatSessionCompletion }
      : {}),
    ...(options?.fromIrgat ? { fromIrgat: options.fromIrgat } : {}),
  };
  const live = isLiveHarness(current.harness);
  const queuedHandoff =
    live && !pendingSwitch ? pendingHandoff(current) : null;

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
          inboxCard:
            rawCommand || options?.ciRepair ? s.inboxCard : undefined,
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
          : appendUser(
              { ...next, title: titled },
              visibleText,
              visible,
              cards,
            );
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
      if (event.type === "session.error")
        controlOutcome.error = event.message;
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
    try {
      const prepared = await prepareAttachments(attachments);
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
      const sendTurn = (text: string, turnAttachments = prepared) =>
        sendHarnessTurn({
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
          onEvent: routeTurnEvent,
        });
      const handoffTranscript =
        wrap && !rawCommand
          ? await saveHandoffTranscript({
              session:
                sessionsRef.current.find((s) => s.id === sessionId) ??
                current,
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
            .join("|")}:${otherIrgats.join("|")}:${IRGAT_PROMPT_VERSION}`,
        };
      const agentPlan = handedFiles
        ? planAgentContext(sessionId, current.providerSessionId, handedFiles)
        : undefined;
      const handAgent = agentPlan ? agentPlan.soul : irgatFirstTurn;
      // What the app adds to the user's message rather than them.
      const appContext: string[] = [];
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
        const waiting = waitingOnUserContext(sessionId);
        if (waiting) appContext.push(waiting);
        const outside = outsideActionsContextFor(sessionId);
        if (outside) appContext.push(outside);
      }
      if (
        agentFiles &&
        agentLook &&
        agentPlan &&
        (agentPlan.soul || agentPlan.memory)
      ) {
        appContext.push(
          irgatContext(agentLook, agentFiles, agentPlan, otherIrgats),
        );
      }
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
      if (!rawCommand && !orchestrator.forSession(sessionId) && claimSecretsHint(sessionId)) {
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
        const browserPage = claimBrowserPage(sessionId);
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
      if (!rawCommand && !orchestrator.forSession(sessionId) && claimMacToolsHint(sessionId)) {
        const tools = macToolsContext(
          `${shellPath(await invoke<string>("app_cli_path"))} app`,
          await installedMacTools(),
        );
        if (tools) appContext.push(tools);
      }
      // A chat started from the Mail page hears about its thread once.
      const mailLink =
        rawCommand || orchestrator.forSession(sessionId)
          ? null
          : await claimMailHint(sessionId);
      if (mailLink) {
        const cli = `${shellPath(await invoke<string>("app_cli_path"))} app`;
        appContext.push(mailContext(cli, mailLink));
      }
      // A Irgat reads who it is ahead of the message, so it never takes it
      // for something the user pasted. A command must stay first.
      if (irgat && !rawCommand) sendText = irgatTurn(sendText, appContext);
      else if (appContext.length)
        sendText += `\n\n${appContext.join("\n\n")}`;
      await sendTurn(sendText);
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
        if (finished && !isHabitRun(sessionId) && !irgatReports)
          void announceSessionFinished(finished, visible);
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
      if (
        ended &&
        gate &&
        gateAppliesToTurn({
          completed: controlOutcome.status === "completed",
          remote: false,
          ephemeral: !!ended.ephemeral,
          inboxAsk: !!ended.inboxAsk,
          habitRun: isHabitRun(sessionId),
          managed: !!options?.managed,
          appRequest: !!options?.appRequestId,
          plan: intent === "plan",
          orchestration: !!proposalId,
        })
      ) {
        void completionGate.afterTurn({
          sessionId,
          turn: gen,
          cwd: sessionWorkCwd(ended),
          gate,
          bounce: !!options?.completionGateBounce,
        });
      } else if (options?.completionGateBounce) {
        completionGate.clear(sessionId);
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
          findIrgat(habitRunIrgat(sessionId) ?? "");
        // Who spent this turn, for each Irgat's share of the plan.
        recordUsage({
          at: Date.now(),
          harness: ended.harness,
          accountId: holdAccountId(ended.harness, ended.providerAccountId, ended.cwd),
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
          ),
        );
      }
      // An Irgat that ended on "I'll check…" gets one hidden nudge.
      if (
        ended &&
        controlOutcome.status === "completed" &&
        !ended.ephemeral &&
        !isHabitRun(sessionId) &&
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
