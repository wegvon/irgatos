/**
 * The app's surfaces outside this window: the browser page served to the
 * user's other devices (`web_access`), the iPhone app (`phone_link`), and the
 * agents' own CLI (`control` and `app` requests). Each one is answered from
 * the same live state, fed in through one place.
 */
import {
  rememberTeamFact,
  searchMemoryBear,
} from "../../features/irgats/model/memoryBear";
import {
  respondSessionApproval,
  respondSessionQuestion,
  steerSessionTurn,
} from "../../features/local-engine/model/localEngineRouting";
import {
  useEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { Submit } from "./sessionController";
import {
  configureRemoteSession,
  readRemoteSession,
  remoteCatalog,
  removeRemoteSession,
  removeRemoteWorktree,
  renameRemoteSession,
  sendRemoteSessionTurn,
  startRemoteChatSession,
  stopRemoteRun,
} from "./remoteController";

import { sessionConversationPage } from "../../features/agent-app/model/sessionConversation";
import { hasAppWindowUserTurn } from "../../features/sessions/model/appWindows";
import { readIrgatConversation } from "../../features/irgats/model/irgatConversation";
import {
  cancelIrgatReport,
  dismissQueuedIrgatSessionCompletion,
  expectIrgatReport,
  irgatSessionCompletionResult,
  IrgatSessionCompletionBatches,
} from "../../features/irgats/model/irgatSessionCompletion";
import {
  EXTERNAL_REPLY_TIMEOUT_SECS,
  claimExternalClaudeRequest,
  externalClaudeMarker,
  externalClaudeName,
  externalClaudePrompt,
  releaseExternalClaudeRequest,
  type ExternalClaudeSession,
} from "../../features/irgats/model/externalClaude";
import { acceptQuickLaunch } from "../model/quickLaunchSession";
import { launchRemoteSession } from "../../features/connections/model/remoteAgentLaunch";
import {
  createRemoteAgentWorktree,
  draftRemoteAgentSession,
  followRemoteAgentTurn,
  listRemoteAgentSessions,
  loadRemoteAgentSession,
  noteRemoteAgentSession,
  remoteAgentSessionProject,
  remoteAgentWorktrees,
  removeRemoteAgentSession,
  sendRemoteAgentSession,
  stopRemoteAgentSession,
} from "../../features/connections/model/remoteAgentSessions";
import {
  handleAgentApp,
  canAccessAgentAppProject,
  canReadAgentAppSession,
  type AppSessionListing,
  type AppSessionPlacement,
} from "../../features/agent-app/model/agentApp";
import { submitWithSettlement } from "../model/managedSubmission";
import { invoke } from "@tauri-apps/api/core";
import {
  orchestrator,
  type ControlOutcome,
  orchestrationCheckoutCwd,
  orchestrationProjectCwd,
  workerRuntimeMode,
  workspaceIdentity,
} from "../../features/orchestration/model/orchestration";
import { flushSync } from "react-dom";
import { listen } from "@tauri-apps/api/event";
import {
  irgatSpawnedSessions,
  recordIrgatSpawnedSession,
} from "../../features/irgats/model/irgatSpawnedSessions";
import { getComposerDraft } from "../../features/sessions/model/draftCache";
import { leafIds, type WorkspaceTab } from "../../features/workspace/model/layout";
import { groupIrgatTurns } from "../../features/sessions/model/transcriptActivity";
import { projectAccessBlock } from "../../features/irgats/model/irgatProjectAccess";
import { recordIrgatCard } from "../../features/irgats/model/irgatCards";
import { irgatProposalBlock } from "../../features/irgats/model/irgatProposal";
import {
  createWorktree,
  listWorktrees,
  worktreeSessionIds,
  createOrchestrationWorktree,
  describeWorkerEnvironment,
  prepareWorkerEnvironment,
  detachSessionWorktree,
  orchestrationWorktreeBranchName,
  removeOrchestrationBranch,
  removeOrchestrationWorktree,
  type Worktree,
} from "../../features/source-control/model/worktrees";
import {
  pendingSecretApproval,
  pendingSecretRequest,
  SECRET_ANSWERED_EVENT,
  SECRET_APPROVAL_EVENT,
  SECRET_APPROVED_EVENT,
  SECRET_REQUEST_EVENT,
  secretAnswerPrompt,
  secretApprovalBlock,
  secretApprovalPrompt,
  settledSecretApprovals,
  secretRequestBlock,
  type SecretAnswer,
  type SecretApprovalAnswer,
  type SecretApprovalEvent,
  type SecretRequestEvent,
} from "../../features/secrets/model/secrets";
import { homeDir } from "../../platform/tauri/fs";
import {
  resolveModel,
  modelsFor,
  mergeModelSettings,
} from "../../features/sessions/model/models";
import {
  isRemoteProjectPath,
  sameProjectPath,
} from "../../features/projects/model/recents";
import {
  DEFAULT_RUNTIME_MODE,
  newDefaultSession,
  sessionDraftBlock,
  type Attachment,
  type Block,
  type IrgatSpawnedSession,
  type Session,
  HARNESSES,
  newSession,
  sessionNeedsInput,
  sessionWorkCwd,
} from "../../features/sessions/model/session";
import {
  getSession,
  listSessionsByProject,
  upsertSession,
  shouldPersistSession,
  flushSessionWrites,
  type SessionSummary,
} from "../../features/sessions/data/sessionStore";
import { completionGateStatus } from "../../features/sessions/model/completionGate";
import { operatorEnabledInThread } from "../../features/sessions/model/operatorCommand";
import {
  findIrgat,
  irgatState,
  isIrgatSession,
  listIrgats,
  irgatForSession,
  irgatSessionIds as allIrgatSessionIds,
  irgatLook,
  irgatKnownProjects,
  irgatMailAccess,
  irgatShowsStartedSessions,
  updateIrgat,
} from "../../features/irgats/model/irgat";
import { bindIrgatSessionScope } from "../../features/irgats/model/irgatScope";
import { mainIrgatId } from "../../features/irgats/model/mainIrgat";
import { setSessionMailAccess } from "../../features/mail/model/mail";
import {
  loadIrgatFiles,
  readAgentFile,
  writeAgentFile,
} from "../../features/irgats/model/irgatFiles";
import { irgatActivity } from "../../features/irgats/model/irgatThreads";
import {
  habitRunIrgat,
  hiddenRunIrgat,
  isHabitRun,
  isHiddenRun,
  isReadOnlyHabitRun,
  loadHabits,
  updateHabits,
} from "../../features/irgats/model/irgatHabits";
import { isGroupSeat } from "../../features/irgats/model/irgatGroupSeats";
import {
  createIrgatChildSession,
  deleteIrgatChildSession,
  ensureIrgatSession,
  revealArchivedIrgatChildSession,
} from "../../features/irgats/model/irgatWorkspace";
import { NOTES_CHANGED_EVENT, upsertNote } from "../../features/notes";
import {
  getArtifact,
  saveArtifact,
  recordArtifactCard,
} from "../../features/artifacts/artifacts";
import type { QuickLaunch } from "../../features/quick-composer/model/quickComposer";
import { connectPhoneLink } from "../../features/phone-link/model/phoneLink";
import { appRemoteHost } from "../../features/phone-link/model/remote";
import { phoneRooms } from "../../features/phone-link/model/rooms";
import {
  appHabitStore,
  PhoneRoutines,
} from "../../features/phone-link/model/routines";
import { askPhonePairing } from "../../features/phone-link/ui/askPhonePairing";
import {
  connectWebAccess,
  handleWebAccess,
  noteWebSessions,
  webAccessDefaults,
  type WebAccessDeps,
} from "../../features/web-access/model/webAccess";
import type { WebGroupsRunner } from "../../features/web-access/model/webAccessGroups";
import {
  runAutomationNow,
  webAgentsDefaults,
} from "../../features/web-access/model/webAccessAgents";
import { remoteProjectFor } from "../../features/connections/model/remoteProjects";
import { loadNewChatWorktree } from "../../features/settings/model/settings";
import type { SubmissionAcceptance } from "../model/submissionAcceptance";
import { isHarnessAvailable } from "../../integrations/harness/core/availability";
import {
  appendSteerUser,
  bindHarnessSession,
  canSteerHarness,
  forgetHarnessSession,
  isLiveHarness,
  stopHarnessSession,
} from "../../integrations/harness";
import { sessionChildHarnesses } from "../../features/sessions/model/handoff";
import {
  applySessionCheckpoint,
  beginWorkerCheckpoint,
  forgetSessionCheckpoint,
  flushSessionCheckpoint,
  notifyReviewChanged,
  reviewWorkerCheckpoint,
  sessionCheckpointCleanupSafe,
} from "../../features/sessions/model/checkpoint";
import { pathKey } from "../../shared/lib/paths";

type SessionsRef = RefObject<Session[]>;
type SetSessions = Dispatch<SetStateAction<Session[]>>;

/** What the window's web access answers with; rebuilt on every render. */
export type WebAccessContext = {
  sessionsRef: SessionsRef;
  setSessions: SetSessions;
  /** What the desktop Fleet lists: open chats plus runs on other machines. */
  fleetSessions: () => readonly Session[];
  interruptedSessionIdsRef: RefObject<ReadonlySet<string>>;
  launchQuickSessionRef: RefObject<LaunchQuickSession>;
  sessionDefaults: Session | undefined;
  onSubmit: WebAccessDeps["submit"];
  ensureOpenSession: WebAccessDeps["openStored"];
  onModelChange: WebAccessDeps["setModel"];
  onModelSettingsChange: WebAccessDeps["setModelSettings"];
  onRuntimeModeChange: WebAccessDeps["setRuntimeMode"];
  onApproval: WebAccessDeps["approve"];
  onQuestionReply: WebAccessDeps["answer"];
  onStop: (sessionId: string) => void;
  onRenameHistorySession: WebAccessDeps["rename"];
  onForkSession: (
    sessionId: string,
    turn: Block[] | undefined,
    reveal: boolean,
  ) => Promise<{ id: string } | null | undefined>;
  onRemoveHistorySession: (
    sessionId: string,
    mode: "delete",
    skipDeleteConfirm: boolean,
  ) => Promise<boolean>;
  onRemoveWorktree: (
    cwd: string,
    path: string,
    force: boolean,
    confirm: boolean,
  ) => Promise<unknown>;
  launchAutomation: Parameters<typeof runAutomationNow>[1];
  onUsageLimitResume: (sessionId: string) => unknown;
  onResumeInterrupted: (sessionId: string) => unknown;
};

/**
 * Whether a delegated thread's one turn ended with nothing for the user: done,
 * idle, nothing queued or waiting on them, and no message from a person.
 */
export function delegatedThreadSettledQuietly(
  session: Session | undefined,
  outcome: ControlOutcome,
): boolean {
  return (
    outcome.status === "completed" &&
    !!session &&
    !session.busy &&
    // Checked directly: the helpers below skip these once a worktree is gone.
    !session.pendingQuestion &&
    !session.usageLimit &&
    irgatState(session).status === "idle" &&
    !sessionNeedsInput(session) &&
    !session.queuedMessages?.length &&
    // A draft, or text in its composer, means the user is writing there.
    !sessionDraftBlock(session) &&
    !getComposerDraft(session.id)?.trim() &&
    session.blocks.every(
      (block) =>
        (block.role !== "user" || !!block.fromIrgat) &&
        (!!block.approval?.decided ||
          (!block.irgatProjectAccess && !block.irgatProposal)),
    )
  );
}

/** How long after its turn a quiet busy-fallback thread leaves the rail. */
export const DELEGATED_THREAD_ARCHIVE_MS = 1_000;
/** One pending archive check per thread; a later settle replaces it. */
const delegatedArchiveTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function buildWebAccessDeps(ctx: WebAccessContext): WebAccessDeps {
  const {
    sessionsRef,
    setSessions,
    interruptedSessionIdsRef,
    launchQuickSessionRef,
    sessionDefaults,
    onSubmit,
    ensureOpenSession,
    onModelChange,
    onModelSettingsChange,
    onRuntimeModeChange,
    onApproval,
    onQuestionReply,
    onStop,
    onRenameHistorySession,
    onForkSession,
    onRemoveHistorySession,
    onRemoveWorktree,
    launchAutomation,
    onUsageLimitResume,
    onResumeInterrupted,
  } = ctx;
  return {
    ...webAccessDefaults,
    sessions: () => sessionsRef.current,
    fleetSessions: ctx.fleetSessions,
    remoteSession: readRemoteSession,
    removeRemote: removeRemoteSession,
    remote: {
      catalog: remoteCatalog,
      configure: configureRemoteSession,
      rename: async (session, title) => {
        await renameRemoteSession(session, title);
        // An open tab shows its own title; it follows the host's.
        if (sessionsRef.current.some((entry) => entry.id === session.id))
          await onRenameHistorySession(session.id, title);
      },
      start: (launch, sessionId) =>
        startRemoteChatSession(launch, sessionId, (started, id) =>
          launchQuickSessionRef.current(started, id),
        ),
      send: sendRemoteSessionTurn,
    },
    newChatWorktree: loadNewChatWorktree,
    worktrees: async (cwd) => {
      const { worktrees } = await listWorktrees(cwd);
      const remote = isRemoteProjectPath(cwd);
      return worktrees.map((tree) => ({
        path: tree.path,
        branch: tree.branch,
        isMain: tree.isMain,
        missing: tree.missing,
        ...(remote
          ? {}
          : {
              locked: tree.locked,
              dirty: tree.dirty,
              unpushed: tree.unpushed,
              sessionIds: worktreeSessionIds(tree, sessionsRef.current),
            }),
      }));
    },
    removeWorktree: async (cwd, path, force) => {
      const project = remoteProjectFor(cwd);
      if (!project) {
        await onRemoveWorktree(cwd, path, force, false);
        return;
      }
      await removeRemoteWorktree(project, path, force);
    },
    submit: (sessionId, text, attachments, options) =>
      onSubmit(sessionId, text, attachments, options),
    openStored: ensureOpenSession,
    setModel: onModelChange,
    setModelSettings: onModelSettingsChange,
    setRuntimeMode: onRuntimeModeChange,
    defaultMode: () => sessionDefaults?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
    approve: onApproval,
    answer: onQuestionReply,
    stop: (sessionId) => {
      // A Fleet row for a run with no tab here stops on its machine.
      if (!stopRemoteRun(sessionId)) return onStop(sessionId);
    },
    launch: (launch, sessionId) =>
      launchQuickSessionRef.current(launch, sessionId),
    irgatHost: {
      home: homeDir,
      load: ensureOpenSession,
      create: (path) => newDefaultSession(path),
      add: (created) => {
        sessionsRef.current = [...sessionsRef.current, created];
        setSessions(sessionsRef.current);
      },
    },
    rename: onRenameHistorySession,
    fork: async (sessionId, turn) =>
      (await onForkSession(sessionId, turn, false))?.id,
    remove: (sessionId) => onRemoveHistorySession(sessionId, "delete", true),
    agents: {
      ...webAgentsDefaults,
      interruptedIds: () => interruptedSessionIdsRef.current,
      automations: {
        ...webAgentsDefaults.automations,
        run: (automation) => runAutomationNow(automation, launchAutomation),
      },
      irgats: {
        ...webAgentsDefaults.irgats,
        setModel: onModelChange,
        setMode: onRuntimeModeChange,
      },
    },
    goals: {
      runs: orchestrator.snapshot,
      gateStatus: completionGateStatus,
      resume: (sessionId, cause) =>
        cause === "limit"
          ? onUsageLimitResume(sessionId)
          : onResumeInterrupted(sessionId),
    },
  };
}

/** The live session list an agent's requests read and change. */
export type AgentRequestContext = {
  sessionsRef: SessionsRef;
  setSessions: SetSessions;
  persistSession: (session: Session | undefined) => void;
  submitSessionRef: RefObject<Submit>;
};

/**
 * The chat a Vault card is shown in: the agent's own, or for a hidden habit
 * or task run, which nobody sees, its Irgat's chat. The card keeps the run's
 * session id, so answering it there authorizes the run.
 */
export function secretCardChat(
  sessions: readonly Session[],
  sessionId: string,
): string {
  const irgatId = hiddenRunIrgat(sessionId);
  const chat = irgatId ? findIrgat(irgatId)?.sessionId : undefined;
  return chat && sessions.some((session) => session.id === chat) ? chat : sessionId;
}

/**
 * An agent's secrets.request: a masked card in its chat. The card saves
 * the value to the vault itself; only its name and limits come back here.
 */
export function connectSecretRequests(
  ctx: AgentRequestContext,
  /** Loads a closed chat, so a relayed card is never left out of sight. */
  open?: (sessionId: string) => Promise<Session | null | undefined>,
): () => void {
  const { sessionsRef, setSessions, persistSession, submitSessionRef } = ctx;
  /** Where a card goes, opening its Irgat's chat when it is closed. */
  const cardTarget = async (sessionId: string) => {
    const irgatId = hiddenRunIrgat(sessionId);
    const chat = irgatId ? findIrgat(irgatId)?.sessionId : undefined;
    if (chat && open && !sessionsRef.current.some((item) => item.id === chat))
      await open(chat).catch(() => undefined);
    return secretCardChat(sessionsRef.current, sessionId);
  };
  /** The chat holding a card: where it was relayed, else its agent's own. */
  const cardChat = (sessionId: string, blockId: string) =>
    sessionsRef.current.find(
      (item) => item.id === sessionId && item.blocks.some((block) => block.id === blockId),
    )?.id ??
    sessionsRef.current.find((item) => item.blocks.some((block) => block.id === blockId))?.id ??
    sessionId;
  const replaceBlock = (
    sessionId: string,
    update: (session: Session) => Session,
  ) => {
    const session = sessionsRef.current.find((item) => item.id === sessionId);
    if (!session) return undefined;
    const next = update(session);
    if (next === session) return undefined;
    sessionsRef.current = sessionsRef.current.map((item) =>
      item.id === sessionId ? next : item,
    );
    setSessions(sessionsRef.current);
    persistSession(next);
    return next;
  };
  const listening = listen<SecretRequestEvent>(
    SECRET_REQUEST_EVENT,
    ({ payload }) => {
      const block = secretRequestBlock(payload);
      if (!block) return;
      void cardTarget(payload.sessionId).then((target) =>
        replaceBlock(target, (session) =>
        // Only the same agent's open ask: a relayed one shares the chat.
        pendingSecretRequest(session.blocks, block.secretRequest!.name)?.secretRequest
          ?.sessionId === payload.sessionId
          ? session
          : { ...session, blocks: [...session.blocks, block] },
        ),
      );
    },
  );
  // The agent ended its turn waiting for the card; once the chat is idle
  // it hears the answer and carries on.
  const continueWith = (sessionId: string, prompt: string, attempt = 0) => {
    const session = sessionsRef.current.find((item) => item.id === sessionId);
    if (!session || session.worktreeRemoved) return;
    if (session.busy && attempt < 200) {
      window.setTimeout(
        () => continueWith(sessionId, prompt, attempt + 1),
        3_000,
      );
      return;
    }
    void submitSessionRef.current(sessionId, prompt, [], { internal: true });
  };
  const onAnswered = (event: Event) => {
    const { blockId, request } = (event as CustomEvent<SecretAnswer>).detail;
    const updated = replaceBlock(cardChat(request.sessionId, blockId), (session) => {
      const current = session.blocks.find((block) => block.id === blockId);
      if (current?.secretRequest?.state !== "pending") return session;
      return {
        ...session,
        blocks: session.blocks.map((block) =>
          block.id === blockId ? { ...block, secretRequest: request } : block,
        ),
      };
    });
    if (updated) continueWith(request.sessionId, secretAnswerPrompt(request));
  };
  window.addEventListener(SECRET_ANSWERED_EVENT, onAnswered);
  // A vault value set to "ask": the user allows or denies it in the chat,
  // then the agent hears the answer and retries or carries on without it.
  const approvals = listen<SecretApprovalEvent>(
    SECRET_APPROVAL_EVENT,
    ({ payload }) => {
      const block = secretApprovalBlock(payload);
      if (!block) return;
      void cardTarget(payload.sessionId).then((target) =>
        replaceBlock(target, (session) =>
          pendingSecretApproval(
            session.blocks,
            block.secretApproval!.secretId,
            block.secretApproval!,
          )?.secretApproval?.sessionId === payload.sessionId
            ? session
            : { ...session, blocks: [...session.blocks, block] },
        ),
      );
    },
  );
  const onApproved = (event: Event) => {
    const { blockId, approval } = (event as CustomEvent<SecretApprovalAnswer>)
      .detail;
    const updated = replaceBlock(cardChat(approval.sessionId, blockId), (session) => {
      const current = session.blocks.find((block) => block.id === blockId);
      if (current?.secretApproval?.state !== "pending") return session;
      return {
        ...session,
        blocks: session.blocks.map((block) =>
          block.id === blockId ? { ...block, secretApproval: approval } : block,
        ),
      };
    });
    const settled = updated && settledSecretApprovals(updated.blocks, approval);
    if (settled)
      continueWith(approval.sessionId, secretApprovalPrompt(settled));
  };
  window.addEventListener(SECRET_APPROVED_EVENT, onApproved);
  return () => {
    window.removeEventListener(SECRET_ANSWERED_EVENT, onAnswered);
    window.removeEventListener(SECRET_APPROVED_EVENT, onApproved);
    void listening.then((stop) => stop());
    void approvals.then((stop) => stop());
  };
}

/** An `irgat-control-request` from an agent's CLI, relayed by the Rust side. */
export type ControlRequest = {
  id: string;
  namespace: string;
  sessionId: string;
  requestId: string;
  action: string;
  input: Record<string, unknown>;
};

type StopSession = (
  sessionId: string,
  managed?: boolean,
) => Promise<unknown> | undefined;
type SaveDraft = (
  sessionId: string,
  text: string,
  attachments?: Attachment[],
  appRequestId?: string,
) => boolean;
type RemoveSession = (
  sessionId: string,
  mode: "archive" | "delete",
  skipDeleteConfirm?: boolean,
  origin?: "ui" | "cli",
) => Promise<boolean>;
type LaunchQuickSession = (
  launch: QuickLaunch,
  deliveryId: string,
  placement?: AppSessionPlacement,
  onSettled?: (outcome: ControlOutcome) => void,
  openTab?: boolean,
) => ReturnType<typeof acceptQuickLaunch>;

export type ControlRequestContext = AgentRequestContext & {
  appReceipts: RefObject<
    Map<string, { signature: string; promise: Promise<unknown> }>
  >;
  ensureOpenSessionRef: RefObject<
    (sessionId: string) => Promise<Session | null>
  >;
  irgatCompletionBatches: RefObject<IrgatSessionCompletionBatches | null>;
  turnGen: RefObject<Map<string, number>>;
  switchingWorktrees: RefObject<Map<string, string>>;
  removingSessionIds: RefObject<Set<string>>;
  sidebarCwdRef: RefObject<string>;
  stopSessionRef: RefObject<StopSession>;
  saveDraftRef: RefObject<SaveDraft>;
  removeSessionRef: RefObject<RemoveSession>;
  launchQuickSessionRef: RefObject<LaunchQuickSession>;
  flushHarnessEvents: () => void;
  /** What the window shows, so a thread the user has open is never archived. */
  screen?: ScreenRefs;
};

type ScreenRefs = {
  tabsRef: RefObject<WorkspaceTab[]>;
  irgatViewIdRef: RefObject<string | null>;
  shownIrgatSessionIdRef: RefObject<string | undefined>;
};

/** Whether the user has this chat open: in any tab, or the Irgat view. */
export function sessionOnScreen(sessionId: string, screen?: ScreenRefs): boolean {
  if (!screen) return false;
  return (
    screen.irgatViewIdRef.current === sessionId ||
    screen.shownIrgatSessionIdRef.current === sessionId ||
    screen.tabsRef.current.some((tab) => leafIds(tab.layout).includes(sessionId))
  );
}

/** Answers one `control` or `app` namespace request. */
export async function handleControlRequest(
  ctx: ControlRequestContext,
  payload: ControlRequest,
): Promise<unknown> {
  const {
    sessionsRef,
    setSessions,
    persistSession,
    submitSessionRef,
    appReceipts,
    ensureOpenSessionRef,
    irgatCompletionBatches,
    turnGen,
    switchingWorktrees,
    removingSessionIds,
    sidebarCwdRef,
    stopSessionRef,
    saveDraftRef,
    removeSessionRef,
    launchQuickSessionRef,
    flushHarnessEvents,
    screen,
  } = ctx;
  if (payload.namespace === "control") {
    return orchestrator.handle(
      payload.sessionId,
      payload.requestId,
      payload.action,
      payload.input,
    );
  }
  if (payload.namespace !== "app") throw new Error("Unknown CLI namespace");
  const source = sessionsRef.current.find(
    (session) => session.id === payload.sessionId,
  );
  if (
    !source ||
    source.inboxAsk ||
    source.orchestrationLeadId ||
    orchestrator.run(source.id)
  )
    throw new Error("This session cannot use the Irgatos app CLI");
  if (
    !isIrgatSession(source.id) &&
    !operatorEnabledInThread(source.blocks) &&
    hasAppWindowUserTurn(source.blocks) &&
    !["computer.read", "computer.act"].includes(payload.action)
  )
    throw new Error(
      "Sharing an application only enables computer.read and computer.act. Use /operator for other app commands.",
    );
  const key = `${source.id}:${payload.requestId}`;
  const signature = JSON.stringify([payload.action, payload.input]);
  const previous = appReceipts.current.get(key);
  if (previous) {
    if (previous.signature !== signature)
      throw new Error("Request ID was already used with different input");
    return previous.promise;
  }
  const sourceIrgat =
    irgatForSession(source.id) ?? findIrgat(hiddenRunIrgat(source.id) ?? "");
  const canAccessProject = (cwd: string) =>
    canAccessAgentAppProject(source, cwd, sourceIrgat?.projects);
  const sourceTurn = turnGen.current.get(source.id) ?? 0;
  const sourceTurns = isIrgatSession(source.id)
    ? groupIrgatTurns(source.blocks)
    : [];
  const sourceTurnId = sourceTurns[sourceTurns.length - 1]?.[0]?.id;
  const rememberSession = (entry: IrgatSpawnedSession) => {
    if (!sourceTurnId) return;
    const next = sessionsRef.current.map((session) =>
      session.id === source.id
        ? recordIrgatSpawnedSession(session, sourceTurnId, entry)
        : session,
    );
    if (next.every((session, index) => session === sessionsRef.current[index]))
      return;
    sessionsRef.current = next;
    setSessions(next);
  };
  const monitorCompletion = (
    irgatId: string,
    sessionId: string,
    requestId: string,
    project: string,
    prompt: string,
    irgat?: string,
    external?: string,
  ) => {
    const settle = irgatCompletionBatches.current!.watch(
      { irgatId, turn: sourceTurn },
      requestId,
      sessionId,
      { awaitAcceptance: true },
    );
    // The Irgat reports this turn; its own banner would repeat it.
    expectIrgatReport(sessionId);
    return Object.assign(
      (outcome: ControlOutcome) =>
        settle(
          irgatSessionCompletionResult({
            requestId,
            sessionId,
            project,
            prompt,
            outcome,
            session: sessionsRef.current.find(
              (session) => session.id === sessionId,
            ),
            ...(irgat ? { irgat } : {}),
            ...(external ? { external } : {}),
          }),
        ),
      {
        accept: settle.accept,
        discard: () => {
          cancelIrgatReport(sessionId);
          settle.discard();
        },
      },
    );
  };
  const dismissCompletion = (sessionId: string) => {
    if (!isIrgatSession(source.id)) return;
    irgatCompletionBatches.current!.dismissSession(source.id, sessionId);
    flushSync(() =>
      setSessions((previous) =>
        previous.map((session) =>
          session.id === source.id
            ? dismissQueuedIrgatSessionCompletion(session, sessionId)
            : session,
        ),
      ),
    );
  };
  // A session on another machine lives there: every command for it
  // goes to that machine. Its project is the one the CLI listed or
  // started it in, or the one an Irgat chat recorded launching it in.
  const remoteSessionProject = (id: string) => {
    if (sessionsRef.current.some((session) => session.id === id))
      return undefined;
    const known = remoteAgentSessionProject(id);
    if (known) return known;
    const ownChats = sourceIrgat
      ? allIrgatSessionIds(sourceIrgat)
      : [source.id];
    const launched = sessionsRef.current
      .filter((session) => ownChats.includes(session.id))
      .flatMap((session) => irgatSpawnedSessions(session.blocks))
      .find(
        (launch) => launch.sessionId === id && isRemoteProjectPath(launch.cwd),
      )?.cwd;
    if (launched) noteRemoteAgentSession(id, launched);
    return launched;
  };
  const remoteAppSession = async (id: string) =>
    remoteSessionProject(id)
      ? loadRemoteAgentSession(id).catch(() => null)
      : null;
  const remoteSessionCwd = (id: string) => {
    const cwd = remoteSessionProject(id);
    if (cwd && !canAccessProject(cwd))
      throw new Error("Session is unavailable in this project");
    return cwd;
  };
  const followRemote = (
    notifyIrgatId: string,
    machineId: string,
    sessionId: string,
    requestId: string,
    cwd: string,
    prompt: string,
  ) => {
    const settle = monitorCompletion(
      notifyIrgatId,
      sessionId,
      requestId,
      cwd,
      prompt,
    );
    settle.accept();
    void followRemoteAgentTurn(machineId, sessionId).then(settle);
  };
  const promise = handleAgentApp(
    source,
    payload.requestId,
    payload.action,
    payload.input,
    {
      computer: (sessionId, tool, args) =>
        invoke("computer_use_call", { sessionId, tool, args }),
      start: async (launch, id, placement, notifyIrgatId) => {
        // The machine that holds the project runs the session; it is
        // listed in that project's Sessions sidebar.
        if (isRemoteProjectPath(launch.cwd)) {
          const remote = await launchRemoteSession(launch, id);
          rememberSession({
            sessionId: remote.sessionId,
            cwd: launch.cwd,
            title: launch.prompt.trim().slice(0, 300),
            harness: launch.harness,
            model: resolveModel(launch.harness, launch.model).id,
          });
          noteRemoteAgentSession(remote.sessionId, launch.cwd);
          // The host runs it, so its finish is read from the host and
          // reported to the Irgat as a session here would be.
          if (notifyIrgatId)
            followRemote(
              notifyIrgatId,
              remote.machineId,
              remote.sessionId,
              id,
              launch.cwd,
              launch.prompt,
            );
          return remote.sessionId;
        }
        const rememberLaunch = () => {
          const created =
            sessionsRef.current.find((session) => session.id === id) ??
            existing;
          rememberSession({
            sessionId: id,
            cwd: created?.cwd ?? launch.cwd,
            title: created?.title ?? launch.prompt.trim().slice(0, 300),
            harness: created?.harness ?? launch.harness,
            model:
              created?.model ?? resolveModel(launch.harness, launch.model).id,
          });
        };
        const open = sessionsRef.current.find((session) => session.id === id);
        const stored = open ? null : await getSession(id);
        const existing = open ?? stored;
        const previous = existing?.blocks.find(
          (block) => block.appRequestId === id,
        );
        if (previous) {
          if (
            previous.text !== launch.prompt ||
            (!launch.draft && !!previous.draft)
          )
            throw new Error(
              "Request ID was already used for another session launch",
            );
          rememberLaunch();
          return;
        }
        if (
          existing?.blocks.some(
            (block) => block.role === "user" && !block.draft,
          )
        ) {
          rememberLaunch();
          return;
        }
        if (existing && sessionDraftBlock(existing))
          throw new Error("Session ID already has a different draft");
        const onSettled = notifyIrgatId
          ? monitorCompletion(notifyIrgatId, id, id, launch.cwd, launch.prompt)
          : undefined;
        try {
          // A Irgat's sessions open from its chat, not as workspace
          // tabs, unless it places one beside an open pane.
          await launchQuickSessionRef.current(
            launch,
            id,
            placement,
            onSettled,
            !isIrgatSession(source.id) || !!placement,
          );
          rememberLaunch();
          onSettled?.accept();
        } catch (error) {
          onSettled?.discard();
          throw error;
        }
      },
      sessions: async (cwd): Promise<AppSessionListing[]> => {
        // A project on another machine keeps its sessions there.
        if (isRemoteProjectPath(cwd)) return listRemoteAgentSessions(cwd);
        const stored = await listSessionsByProject(cwd);
        const byId = new Map<string, AppSessionListing>();
        for (const session of stored) {
          if (session.orchestrationLeadId) continue;
          byId.set(session.id, {
            id: session.id,
            title: session.title,
            harness: session.harness,
            model: session.model,
            busy: false,
            hasDraft: !!session.draft,
            archived: !!session.archived,
          });
        }
        for (const session of sessionsRef.current) {
          if (
            session.orchestrationLeadId ||
            isHiddenRun(session.id) ||
            !sameProjectPath(session.cwd, cwd)
          )
            continue;
          byId.set(session.id, {
            id: session.id,
            title: session.title,
            harness: session.harness,
            model: session.model,
            busy: !!session.busy,
            hasDraft: !!sessionDraftBlock(session),
            archived: byId.get(session.id)?.archived ?? false,
          });
        }
        return [...byId.values()];
      },
      session: async (id) => {
        const target =
          sessionsRef.current.find((session) => session.id === id) ??
          (await getSession(id)) ??
          (await remoteAppSession(id));
        return target &&
          !target.orchestrationLeadId &&
          canReadAgentAppSession(
            source,
            target,
            sourceIrgat?.projects,
            sourceIrgat ? allIrgatSessionIds(sourceIrgat) : undefined,
          )
          ? target
          : null;
      },
      readConversation: async (target, options) =>
        isIrgatSession(target.id)
          ? readIrgatConversation(target, options)
          : sessionConversationPage(target, options),
      send: async (id, prompt, requestId, notifyIrgatId) => {
        const remoteCwd = remoteSessionCwd(id);
        if (remoteCwd) {
          const sent = await sendRemoteAgentSession(id, prompt, requestId);
          const current = await remoteAppSession(id);
          rememberSession({
            sessionId: id,
            cwd: remoteCwd,
            title: current?.title ?? prompt.trim().slice(0, 300),
            harness: current?.harness ?? "claude",
            model: current?.model ?? "",
          });
          if (notifyIrgatId && !sent.alreadySubmitted)
            followRemote(
              notifyIrgatId,
              sent.machineId,
              id,
              requestId,
              remoteCwd,
              prompt,
            );
          return { alreadySubmitted: sent.alreadySubmitted };
        }
        const target = await ensureOpenSessionRef.current(id);
        if (
          !target ||
          target.orchestrationLeadId ||
          !canAccessProject(target.cwd) ||
          orchestrator.run(id)
        )
          throw new Error("Session is unavailable in this project");
        const rememberFollowUp = () => {
          const current =
            sessionsRef.current.find((session) => session.id === id) ?? target;
          rememberSession({
            sessionId: id,
            cwd: current.cwd,
            title: current.title,
            harness: current.harness,
            model: current.model,
          });
        };
        const previous = target.blocks.find(
          (block) => block.appRequestId === requestId,
        );
        if (previous) {
          if (previous.text !== prompt)
            throw new Error("Request ID was already used with another prompt");
          if (previous.draft)
            throw new Error("Request ID belongs to an unsent draft");
          rememberFollowUp();
          return { alreadySubmitted: true };
        }
        if (target.busy)
          throw new Error("Session is busy; try again when it finishes");
        if (sessionDraftBlock(target))
          throw new Error(
            "Session already has a draft; send or remove it first",
          );
        const onSettled = notifyIrgatId
          ? monitorCompletion(notifyIrgatId, id, requestId, target.cwd, prompt)
          : undefined;
        const accepted = onSettled
          ? await submitWithSettlement({
              submit: (onSettled) =>
                submitSessionRef.current(id, prompt, [], {
                  appRequestId: requestId,
                  onSettled,
                }),
              onSettled,
              rejectionMessage: "The monitored follow-up could not start.",
            })
          : await submitSessionRef.current(id, prompt, [], {
              appRequestId: requestId,
            });
        if (!accepted) {
          onSettled?.discard();
          throw new Error("Session could not accept the follow-up");
        }
        rememberFollowUp();
        onSettled?.accept();
        return { alreadySubmitted: false };
      },
      draft: async (id, prompt, requestId) => {
        if (remoteSessionCwd(id))
          return draftRemoteAgentSession(id, prompt, requestId);
        const target = await ensureOpenSessionRef.current(id);
        if (
          !target ||
          target.orchestrationLeadId ||
          !canAccessProject(target.cwd) ||
          orchestrator.run(id)
        )
          throw new Error("Session is unavailable in this project");
        const previous = target.blocks.find(
          (block) => block.appRequestId === requestId,
        );
        if (previous) {
          if (previous.text !== prompt)
            throw new Error("Request ID was already used with another prompt");
          return { alreadySaved: true, draft: !!previous.draft };
        }
        if (target.busy)
          throw new Error("Session is busy; try again when it finishes");
        if (sessionDraftBlock(target))
          throw new Error(
            "Session already has a draft; send or remove it first",
          );
        const saved = flushSync(() =>
          saveDraftRef.current(id, prompt, [], requestId),
        );
        if (!saved) throw new Error("Session could not accept a draft");
        return { alreadySaved: false, draft: true };
      },
      stop: async (id) => {
        if (remoteSessionCwd(id)) {
          await stopRemoteAgentSession(id);
          dismissCompletion(id);
          return;
        }
        if (
          removingSessionIds.current.has(id) ||
          switchingWorktrees.current.has(id)
        )
          throw new Error("Session is being removed or changing worktrees");
        const target = sessionsRef.current.find((session) => session.id === id);
        if (!target) {
          dismissCompletion(id);
          return;
        }
        if (
          target.orchestrationLeadId ||
          !canAccessProject(target.cwd) ||
          isIrgatSession(id) ||
          isHiddenRun(id)
        )
          throw new Error("Session is unavailable in this project");
        await flushSync(() => stopSessionRef.current(id));
        flushHarnessEvents();
        dismissCompletion(id);
      },
      remove: async (id, mode) => {
        if (remoteSessionCwd(id)) {
          await removeRemoteAgentSession(id, mode);
          dismissCompletion(id);
          return;
        }
        const target = await ensureOpenSessionRef.current(id);
        if (
          !target ||
          target.orchestrationLeadId ||
          !canAccessProject(target.cwd) ||
          isIrgatSession(id) ||
          isHiddenRun(id)
        )
          throw new Error("Session is unavailable in this project");
        const removed = await removeSessionRef.current(id, mode, true, "cli");
        if (!removed)
          throw new Error(
            `Session could not be ${mode === "archive" ? "archived" : "deleted"}; another session operation is in progress`,
          );
        dismissCompletion(id);
      },
      worktrees: (cwd) =>
        isRemoteProjectPath(cwd)
          ? remoteAgentWorktrees(cwd)
          : listWorktrees(cwd),
      createWorktree: (cwd, branch, base, existing) =>
        isRemoteProjectPath(cwd)
          ? createRemoteAgentWorktree(cwd, branch, base, existing)
          : createWorktree(cwd, branch, base, existing),
      notes: () => invoke("notes_list"),
      note: (id) => invoke("notes_get", { id }),
      saveNote: async (note) => {
        const saved = await upsertNote(note);
        window.dispatchEvent(new Event(NOTES_CHANGED_EVENT));
        return saved;
      },
      artifacts: () => invoke("artifacts_list"),
      artifact: getArtifact,
      saveArtifact,
      postArtifact: async (sessionId, card) => {
        const latest = sessionsRef.current.find(
          (session) => session.id === sessionId,
        );
        const anchor =
          sourceTurnId ??
          latest?.blocks
            .slice()
            .reverse()
            .find((block) => block.role === "user")?.id;
        if (
          !latest ||
          !anchor ||
          !latest.blocks.some((block) => block.id === anchor)
        )
          throw new Error(
            "The artifact's conversation turn is no longer available",
          );
        const updated = recordArtifactCard(latest, anchor, card);
        sessionsRef.current = sessionsRef.current.map((session) =>
          session.id === sessionId ? updated : session,
        );
        setSessions(sessionsRef.current);
        if (!isHiddenRun(sessionId)) await upsertSession(updated);
      },
      postCard: (sessionId, card) => {
        const latest = sessionsRef.current.find(
          (session) => session.id === sessionId,
        );
        const anchor =
          sourceTurnId ??
          latest?.blocks
            .slice()
            .reverse()
            .find((block) => block.role === "user")?.id;
        if (
          !latest ||
          !anchor ||
          !latest.blocks.some((block) => block.id === anchor)
        )
          throw new Error(
            "The card's conversation turn is no longer available",
          );
        const updated = recordIrgatCard(latest, anchor, card);
        sessionsRef.current = sessionsRef.current.map((session) =>
          session.id === sessionId ? updated : session,
        );
        setSessions(sessionsRef.current);
        // A habit run's cards go out with its report and a group seat's with
        // its room message; neither run is kept.
        if (!isHiddenRun(sessionId)) persistSession(updated);
      },
      isIrgat: (id) => isIrgatSession(id),
      irgats: () =>
        listIrgats().map((irgat) => ({
          id: irgat.id,
          name: irgatLook(irgat).name,
          // Busy in any of its chats or runs, with what its chats hold.
          ...irgatActivity(irgat, sessionsRef.current, habitRunIrgat),
        })),
      messageIrgat: async (
        irgatId,
        message,
        requestId,
        notifyIrgatId,
        thread = {},
      ) => {
        const irgat = findIrgat(irgatId);
        if (!irgat || !sourceIrgat)
          throw new Error("That Irgat is no longer available");
        const name = irgatLook(irgat).name;
        // Its main chat, created the way opening the Irgat would.
        const target = await ensureIrgatSession(irgatId, {
          home: homeDir,
          load: (id) => ensureOpenSessionRef.current(id),
          create: (path) => newDefaultSession(path),
          add: (created) => {
            sessionsRef.current = [...sessionsRef.current, created];
            setSessions(sessionsRef.current);
          },
        });
        if (!target) throw new Error("That Irgat is no longer available");
        const main =
          sessionsRef.current.find((session) => session.id === target.id) ??
          target;
        // A retry may have landed in its main chat or a delegated thread.
        const own = new Set(allIrgatSessionIds(findIrgat(irgatId) ?? irgat));
        for (const session of sessionsRef.current) {
          if (!own.has(session.id)) continue;
          const previous = session.blocks.find(
            (block) => block.appRequestId === requestId,
          );
          if (!previous) continue;
          if (previous.text !== message)
            throw new Error("Request ID was already used with another message");
          return { alreadySubmitted: true, sessionId: session.id };
        }
        const senderName = irgatLook(sourceIrgat).name;
        // Its main chat keeps its habit reports: a new topic, or a message
        // while it is busy there, gets a thread of its own instead.
        const topic = thread.topic?.replace(/\s+/g, " ").trim().slice(0, 80);
        const ownThread =
          !!thread.newThread ||
          !!topic ||
          !!main.busy ||
          !!main.queuedMessages?.length;
        // A busy-fallback thread, unlike a topic the sender asked for, leaves
        // the rail once its one turn ends with nothing for the user.
        const autoBusyThread = ownThread && !thread.newThread && !topic;
        let current = main;
        if (ownThread) {
          const child = createIrgatChildSession(
            irgatId,
            main,
            (id) => sessionsRef.current.find((entry) => entry.id === id)?.title,
            { title: topic || `From ${senderName}` },
          );
          sessionsRef.current = [...sessionsRef.current, child];
          setSessions(sessionsRef.current);
          try {
            await upsertSession(child);
          } catch (error) {
            updateIrgat(irgatId, (entry) => ({
              ...entry,
              childSessionIds: entry.childSessionIds?.filter(
                (id) => id !== child.id,
              ),
            }));
            sessionsRef.current = sessionsRef.current.filter(
              (session) => session.id !== child.id,
            );
            setSessions(sessionsRef.current);
            throw error;
          }
          current = child;
        }
        const report = monitorCompletion(
          notifyIrgatId,
          current.id,
          requestId,
          "",
          message,
          name,
        );
        const delegated = current;
        const onSettled = autoBusyThread
          ? Object.assign(
              (outcome: ControlOutcome) => {
                report(outcome);
                clearTimeout(delegatedArchiveTimers.get(delegated.id));
                // The ref catches up with the turn's end on the next render.
                delegatedArchiveTimers.set(
                  delegated.id,
                  setTimeout(() => {
                    delegatedArchiveTimers.delete(delegated.id);
                    const settled = sessionsRef.current.find(
                      (session) => session.id === delegated.id,
                    );
                    if (
                      !delegatedThreadSettledQuietly(settled, outcome) ||
                      sessionOnScreen(delegated.id, screen)
                    )
                      return;
                    // The app's own archive: tabs, history, store, then roster.
                    void removeSessionRef
                      .current(delegated.id, "archive", true, "cli")
                      .catch(() => false);
                  }, DELEGATED_THREAD_ARCHIVE_MS),
                );
              },
              { accept: report.accept, discard: report.discard },
            )
          : report;
        let accepted = false;
        try {
          accepted = await submitWithSettlement({
          submit: (onSettled) =>
            submitSessionRef.current(current.id, message, [], {
              appRequestId: requestId,
              onSettled,
              fromIrgat: {
                id: sourceIrgat.id,
                name: senderName,
                color: sourceIrgat.color,
              },
            }),
          onSettled,
          rejectionMessage: `${name} could not take the message.`,
          });
        } finally {
          // A thread that never got its message is not left empty on the rail.
          if (!accepted && current !== main)
            await deleteIrgatChildSession(irgatId, current.id, () =>
              removeSessionRef.current(current.id, "delete", true, "cli"),
            ).catch(() => false);
        }
        if (!accepted) {
          onSettled.discard();
          throw new Error(`${name} could not take the message`);
        }
        onSettled.accept();
        return {
          alreadySubmitted: false,
          sessionId: current.id,
          ...(ownThread ? { thread: current.title } : {}),
        };
      },
      externalClaudeSessions: () =>
        invoke<ExternalClaudeSession[]>("external_claude_sessions"),
      messageExternalClaude: async (
        target,
        message,
        requestId,
        notifyIrgatId,
      ) => {
        if (!sourceIrgat)
          throw new Error(
            "Only a Irgat's chat can message Claude Code sessions",
          );
        if (!claimExternalClaudeRequest(requestId)) return;
        const name = externalClaudeName(target);
        const marker = externalClaudeMarker(requestId);
        const sent = await invoke<{ offset: number; sentAt: number }>(
          "external_claude_send",
          {
            sessionId: target.sessionId,
            text: externalClaudePrompt(
              {
                id: sourceIrgat.id,
                name: irgatLook(sourceIrgat).name,
                color: sourceIrgat.color,
              },
              message,
              marker,
            ),
          },
        ).catch((error) => {
          releaseExternalClaudeRequest(requestId);
          throw error;
        });
        // Its answer is read from its transcript and reported like a
        // Irgat's reply to irgats.send.
        const settle = monitorCompletion(
          notifyIrgatId,
          `claude-${target.sessionId}`,
          requestId,
          target.cwd,
          message,
          undefined,
          name,
        );
        settle.accept();
        void invoke<string>("external_claude_wait_reply", {
          sessionId: target.sessionId,
          marker,
          offset: sent.offset,
          sentAt: sent.sentAt,
          timeoutSecs: EXTERNAL_REPLY_TIMEOUT_SECS,
        }).then(
          (text) => settle({ status: "completed", text }),
          (error) =>
            settle({ status: "failed", text: "", error: String(error) }),
        );
      },
      projects: () => {
        const irgat = irgatForSession(source.id);
        return irgat
          ? irgatLook({
              ...irgat,
              projects: irgatKnownProjects(irgat, sidebarCwdRef.current),
            }).projects
          : [];
      },
      requestProjectAccess: (sessionId, irgatId, project) => {
        const session = sessionsRef.current.find(
          (item) => item.id === sessionId,
        );
        if (!session || irgatForSession(sessionId)?.id !== irgatId)
          throw new Error("The Irgat chat is no longer available");
        const block = projectAccessBlock(session, irgatId, project);
        if (session.blocks.some((item) => item.id === block.id)) return;
        const updated = { ...session, blocks: [...session.blocks, block] };
        sessionsRef.current = sessionsRef.current.map((item) =>
          item.id === sessionId ? updated : item,
        );
        setSessions(sessionsRef.current);
        persistSession(updated);
        // A permission card must never wait unseen in an archived chat.
        revealArchivedIrgatChildSession(sessionId);
      },
      proposeIrgat: (sessionId, irgatId, proposal) => {
        const session = sessionsRef.current.find(
          (item) => item.id === sessionId,
        );
        if (!session || irgatForSession(sessionId)?.id !== irgatId)
          throw new Error("The Irgat chat is no longer available");
        const block = irgatProposalBlock(session, irgatId, proposal);
        if (session.blocks.some((item) => item.id === block.id)) return;
        const updated = { ...session, blocks: [...session.blocks, block] };
        sessionsRef.current = sessionsRef.current.map((item) =>
          item.id === sessionId ? updated : item,
        );
        setSessions(sessionsRef.current);
        persistSession(updated);
        // A permission card must never wait unseen in an archived chat.
        revealArchivedIrgatChildSession(sessionId);
      },
      bindStartedSession: async (sessionId, irgatId) => {
        const irgat = findIrgat(irgatId);
        if (!irgat) throw new Error("That Irgat is no longer available.");
        await setSessionMailAccess(sessionId, irgatMailAccess(irgat));
        await bindIrgatSessionScope(sessionId, irgat, mainIrgatId());
      },
      isHabitRun: (id) => isHabitRun(id),
      isGroupSeat: (id) => isGroupSeat(id),
      isReadOnlyRun: (id) => isReadOnlyHabitRun(id),
      irgatOf: (id) => {
        const irgat = irgatForSession(id) ?? findIrgat(hiddenRunIrgat(id) ?? "");
        return (
          irgat && {
            id: irgat.id,
            chief: irgat.id === mainIrgatId(),
            projects: irgat.projects,
            sessionIds: allIrgatSessionIds(irgat),
            showStartedSessionsInSidebar: irgatShowsStartedSessions(irgat),
            ...(irgat.useSidebarFolders
              ? {
                  folder: {
                    name: irgatLook(irgat).name,
                    color: irgat.color,
                  },
                }
              : {}),
          }
        );
      },
      habits: { load: loadHabits, update: updateHabits },
      agentFiles: (irgatId) => loadIrgatFiles(irgatId),
      memoryBear: (irgatId, query, deep, team) => {
        const irgat = findIrgat(irgatId);
        return searchMemoryBear({
          irgatId,
          irgatName: irgat ? irgatLook(irgat).name : irgatId,
          query,
          deep,
          team,
        });
      },
      rememberTeamFact: (irgatId, fact) => {
        const irgat = findIrgat(irgatId);
        return rememberTeamFact({
          irgatId,
          irgatName: irgat ? irgatLook(irgat).name : irgatId,
          fact,
        });
      },
      readAgentFile: (irgatId, path) => readAgentFile(irgatId, path),
      writeAgentFile: (irgatId, path, text, hash) =>
        writeAgentFile(irgatId, path, text, hash),
    },
  );
  appReceipts.current.set(key, { signature, promise });
  void promise.catch(() => {
    if (appReceipts.current.get(key)?.promise === promise)
      appReceipts.current.delete(key);
  });
  if (appReceipts.current.size > 256) {
    const first = appReceipts.current.keys().next().value;
    if (first) appReceipts.current.delete(first);
  }
  return promise;
}

/** Listens for agents' CLI requests and replies with each one's outcome. */
export function connectControlRequests(ctx: ControlRequestContext): () => void {
  const listening = listen<ControlRequest>(
    "irgat-control-request",
    ({ payload }) => {
      void handleControlRequest(ctx, payload)
        .then(
          (result) =>
            invoke("control_reply", {
              id: payload.id,
              response: { ok: true, result },
            }),
          (error: unknown) =>
            invoke("control_reply", {
              id: payload.id,
              response: {
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              },
            }),
        )
        .catch(console.error);
    },
  );
  return () => {
    void listening.then((unlisten) => unlisten());
  };
}

/** What the orchestrator reads and drives in this window. */
export type OrchestratorBindingContext = {
  sessionsRef: SessionsRef;
  setSessions: SetSessions;
  onStop: StopSession;
  submitSession: Submit;
  setStoredLinkedSessions: Dispatch<SetStateAction<SessionSummary[]>>;
  setHistory: Dispatch<SetStateAction<SessionSummary[]>>;
  flushHarnessEvents: () => void;
  checkOpenWorktreeFiles: (path: string) => void;
};

/**
 * Goals and `control` requests run through the orchestrator; this hands it
 * the window's sessions, harnesses and worktrees.
 */
export function bindOrchestrator(ctx: OrchestratorBindingContext): void {
  const {
    sessionsRef,
    setSessions,
    onStop,
    submitSession,
    setStoredLinkedSessions,
    setHistory,
    flushHarnessEvents,
    checkOpenWorktreeFiles,
  } = ctx;
  orchestrator.bind({
    session: (id) => sessionsRef.current.find((session) => session.id === id),
    sessions: () => sessionsRef.current,
    choices: () =>
      HARNESSES.filter(isHarnessAvailable).map((harness) => ({
        harness,
        models: modelsFor(harness).map(({ id, name }) => ({ id, name })),
      })),
    createWorker: async (run, task) => {
      const projectCwd = orchestrationProjectCwd(run);
      const leadCheckoutCwd = orchestrationCheckoutCwd(run);
      const lead = sessionsRef.current.find(
        (session) => session.id === run.leadId,
      );
      if (!lead) throw new Error("Lead session is unavailable");
      let created: Worktree | undefined;
      const workspace =
        task.workspacePolicy === "shared"
          ? workspaceIdentity(projectCwd, leadCheckoutCwd)
          : task.workspace
            ? await listWorktrees(leadCheckoutCwd).then((listed) => {
                const tree = listed.worktrees.find(
                  (entry) =>
                    pathKey(entry.path) ===
                    pathKey(task.workspace!.checkoutCwd),
                );
                if (!tree)
                  throw new Error(
                    "This worker's retained worktree is missing. Its saved changes cannot be retried automatically.",
                  );
                return workspaceIdentity(
                  projectCwd,
                  tree.path,
                  tree.branch ?? task.workspace!.branch,
                );
              })
            : await createOrchestrationWorktree(
                leadCheckoutCwd,
                orchestrationWorktreeBranchName(task.id),
              ).then((tree) => {
                created = tree;
                return workspaceIdentity(
                  projectCwd,
                  tree.path,
                  tree.branch ?? undefined,
                );
              });
      const checkoutCwd = workspace.checkoutCwd;
      try {
        // Before the worker's first turn: a runnable checkout, then the
        // baseline its changes are integrated from.
        let environment: string | undefined;
        if (task.workspacePolicy !== "shared") {
          environment =
            describeWorkerEnvironment(
              await prepareWorkerEnvironment(leadCheckoutCwd, checkoutCwd),
            ) || undefined;
          await beginWorkerCheckpoint(task.sessionId, checkoutCwd);
        }
        const scratchDir = await invoke<string>("control_attach_worker", {
          leadId: run.leadId,
          sessionId: task.sessionId,
        });
        const existing = sessionsRef.current.find(
          (session) => session.id === task.sessionId,
        );
        if (existing) {
          if (
            existing.harness !== task.harness ||
            existing.model !== task.model ||
            !sameProjectPath(existing.cwd, projectCwd) ||
            (!existing.worktreeRemoved &&
              !sameProjectPath(sessionWorkCwd(existing), checkoutCwd))
          )
            throw new Error(
              "This worker's configuration changed. Restore its approved harness, model and project before retrying.",
            );
          // The lead's runtime mode governs its agents, including across a
          // change mid-run: auto stays auto, supervised asks the lead. Full
          // access is capped so a worker stays inside its own checkout.
          const synced = {
            ...existing,
            cwd: projectCwd,
            worktreeCwd: sameProjectPath(projectCwd, checkoutCwd)
              ? undefined
              : checkoutCwd,
            branch: workspace.branch,
            worktreeRemoved: false,
            runtimeMode: workerRuntimeMode(lead.runtimeMode),
            orchestrationLeadId: run.leadId,
          };
          await upsertSession(synced);
          const next = sessionsRef.current.map((session) =>
            session.id === synced.id ? synced : session,
          );
          sessionsRef.current = next;
          setSessions(next);
          return { scratchDir, workspace, environment };
        }
        const restored = await getSession(task.sessionId);
        if (
          restored &&
          (restored.harness !== task.harness || restored.model !== task.model)
        )
          throw new Error(
            "The saved worker no longer matches its approved model. Create a new assignment.",
          );
        const fresh = {
          ...newSession(
            task.harness,
            projectCwd,
            task.model,
            workerRuntimeMode(lead.runtimeMode),
          ),
          ...(sameProjectPath(projectCwd, checkoutCwd)
            ? {}
            : { worktreeCwd: checkoutCwd, branch: workspace.branch }),
          ...(task.modelSettings
            ? {
                modelSettings: mergeModelSettings(
                  resolveModel(task.harness, task.model),
                  task.modelSettings,
                ),
              }
            : {}),
        };
        const base = restored
          ? {
              ...restored,
              busy: false,
              cwd: projectCwd,
              worktreeCwd: sameProjectPath(projectCwd, checkoutCwd)
                ? undefined
                : checkoutCwd,
              branch: sameProjectPath(projectCwd, checkoutCwd)
                ? undefined
                : workspace.branch,
              worktreeRemoved: false,
              runtimeMode: workerRuntimeMode(lead.runtimeMode),
            }
          : {
              ...fresh,
              id: task.sessionId,
              title: task.title,
            };
        const worker = { ...base, orchestrationLeadId: run.leadId };
        if (worker.providerSessionId)
          bindHarnessSession(
            worker.harness,
            worker.id,
            worker.providerSessionId,
            sessionWorkCwd(worker),
            worker.providerAccountId,
            worker.blocks,
          );
        await upsertSession(worker);
        const next = [...sessionsRef.current, worker];
        sessionsRef.current = next;
        setSessions(next);
        // Workers belong to the lead's agent panel; no workspace tab is created.
        return { scratchDir, workspace, environment };
      } catch (error) {
        // A checkout this call created has no owner until it returns.
        if (created) {
          await removeOrchestrationWorktree(leadCheckoutCwd, created.path)
            .then(() =>
              created!.branch
                ? removeOrchestrationBranch(leadCheckoutCwd, created!.branch)
                : undefined,
            )
            .then(() => forgetSessionCheckpoint(task.sessionId))
            .catch((cleanup) =>
              console.error(
                "Could not remove a failed worker checkout",
                cleanup,
              ),
            );
        }
        throw error;
      }
    },
    integrateWorker: async (run, task) => {
      const fromCwd = task.workspace?.checkoutCwd;
      if (!fromCwd)
        throw new Error("This worker's isolated checkout is unavailable");
      const session = sessionsRef.current.find(
        (entry) => entry.id === task.sessionId,
      );
      if (session)
        await Promise.all(
          sessionChildHarnesses(session).map((harness) =>
            stopHarnessSession(harness, task.sessionId),
          ),
        );
      await invoke("harness_kill", { sessionId: task.sessionId });
      await invoke("control_turn_finished", { sessionId: task.sessionId });
      await flushSessionCheckpoint(task.sessionId);
      const listed = await listWorktrees(orchestrationCheckoutCwd(run));
      const workerTree = listed.worktrees.find((tree) =>
        sameProjectPath(tree.path, fromCwd),
      );
      const leadTree = listed.worktrees.find((tree) =>
        sameProjectPath(tree.path, orchestrationCheckoutCwd(run)),
      );
      if (!workerTree || !leadTree)
        throw new Error(
          "The worker or lead checkout is no longer registered. The worker worktree was kept.",
        );
      if (workerTree.head !== leadTree.head)
        throw new Error(
          "The worker or lead branch moved while this task was running. The worker worktree was kept for manual review.",
        );
      return applySessionCheckpoint(
        task.sessionId,
        fromCwd,
        orchestrationCheckoutCwd(run),
        task.files,
      );
    },
    reviewWorker: (_run, task) =>
      task.workspace
        ? reviewWorkerCheckpoint(
            task.sessionId,
            task.workspace.checkoutCwd,
            task.files,
          )
        : Promise.resolve(null),
    cleanupWorker: async (run, task, onlyIfUnchanged) => {
      const workspace = task.workspace;
      if (!workspace || workspace.kind !== "worktree") return true;
      const path = workspace.checkoutCwd;
      await flushSessionCheckpoint(task.sessionId);
      const listed = await listWorktrees(orchestrationCheckoutCwd(run));
      const exists = listed.worktrees.some(
        (tree) => pathKey(tree.path) === pathKey(path),
      );
      if (!exists && onlyIfUnchanged) return false;
      const workerTree = listed.worktrees.find(
        (tree) => pathKey(tree.path) === pathKey(path),
      );
      const leadTree = listed.worktrees.find((tree) =>
        sameProjectPath(tree.path, orchestrationCheckoutCwd(run)),
      );
      if (
        exists &&
        (!workerTree || !leadTree || workerTree.head !== leadTree.head)
      ) {
        if (onlyIfUnchanged) return false;
        throw new Error(
          "The worker or lead branch moved before cleanup. The worker worktree was kept for manual review.",
        );
      }
      if (onlyIfUnchanged) {
        const safe = await sessionCheckpointCleanupSafe(task.sessionId, path);
        if (!safe) return false;
      } else if (exists) {
        // Re-verify immediately before destructive cleanup. The operation is
        // idempotent, so this also finishes a partially applied integration.
        await applySessionCheckpoint(
          task.sessionId,
          path,
          orchestrationCheckoutCwd(run),
          task.files,
        );
      }

      if (exists) {
        onStop(task.sessionId, true);
        const session = sessionsRef.current.find(
          (entry) => entry.id === task.sessionId,
        );
        if (session) {
          await Promise.all(
            sessionChildHarnesses(session).map((harness) =>
              stopHarnessSession(harness, task.sessionId),
            ),
          );
        }
        await invoke("harness_kill", { sessionId: task.sessionId });
        await invoke("control_turn_finished", {
          sessionId: task.sessionId,
        });
        await flushSessionWrites();
        checkOpenWorktreeFiles(path);
        const removed = await removeOrchestrationWorktree(
          orchestrationCheckoutCwd(run),
          path,
        );
        const affected = new Set([task.sessionId, ...removed.sessionIds]);
        sessionsRef.current = sessionsRef.current.map((session) =>
          affected.has(session.id)
            ? detachSessionWorktree(session, removed.projectCwd, path)
            : session,
        );
        setSessions(sessionsRef.current);
        const detachSummary = (entry: SessionSummary) =>
          affected.has(entry.id)
            ? detachSessionWorktree(entry, removed.projectCwd, path)
            : entry;
        setHistory((current) => current.map(detachSummary));
        setStoredLinkedSessions((current) => current.map(detachSummary));
        if (session)
          await Promise.allSettled(
            sessionChildHarnesses(session).map((harness) =>
              forgetHarnessSession(harness, task.sessionId),
            ),
          );
      } else {
        const detached = sessionsRef.current.find(
          (entry) => entry.id === task.sessionId,
        );
        if (detached && !detached.worktreeRemoved) {
          const next = detachSessionWorktree(
            detached,
            orchestrationProjectCwd(run),
            path,
          );
          sessionsRef.current = sessionsRef.current.map((entry) =>
            entry.id === task.sessionId ? next : entry,
          );
          setSessions(sessionsRef.current);
          if (shouldPersistSession(next)) await upsertSession(next);
        }
      }
      if (workspace.branch)
        await removeOrchestrationBranch(
          orchestrationCheckoutCwd(run),
          workspace.branch,
        );
      await forgetSessionCheckpoint(task.sessionId);
      notifyReviewChanged(task.sessionId);
      return true;
    },
    submit: (id, text, done) => {
      void submitWithSettlement({
        submit: (onSettled) => {
          let acceptance: SubmissionAcceptance = false;
          // Commit an immediate turn before another scheduler update. A
          // deferred submission flushes its own turn after synchronization.
          flushSync(() => {
            acceptance = submitSession(id, text, [], {
              managed: true,
              onSettled,
            });
          });
          return acceptance;
        },
        onSettled: done,
        rejectionMessage:
          "The selected agent session could not accept this turn.",
      }).catch(console.error);
    },
    steer: async (id, text) => {
      flushHarnessEvents();
      const session = sessionsRef.current.find((entry) => entry.id === id);
      if (!session) throw new Error("This agent is no longer available");
      if (!session.busy)
        throw new Error(
          "This agent is not running a turn; send it a fresh one with message.",
        );
      if (!isLiveHarness(session.harness) || !canSteerHarness(session.harness))
        throw new Error(
          `${session.harness} cannot take guidance mid-turn. Wait for the turn to finish, then use message.`,
        );
      // Record it on the worker before dispatch, so its own transcript shows
      // why it changed course even if the harness call then fails.
      const next = sessionsRef.current.map((entry) =>
        entry.id === id ? appendSteerUser(entry, text) : entry,
      );
      sessionsRef.current = next;
      setSessions(next);
      await steerSessionTurn({
        harness: session.harness,
        sessionId: id,
        cwd: sessionWorkCwd(session),
        model: session.model,
        modelSettings: session.modelSettings,
        text,
      });
    },
    respondApproval: (id, requestId, decision) => {
      const session = sessionsRef.current.find((entry) => entry.id === id);
      if (session)
        respondSessionApproval(session.harness, id, requestId, decision);
    },
    answerQuestion: (id, requestId, reply) => {
      const session = sessionsRef.current.find((entry) => entry.id === id);
      if (session)
        respondSessionQuestion(session.harness, id, requestId, reply);
    },
    stop: async (id) => {
      const session = sessionsRef.current.find((entry) => entry.id === id);
      onStop(id, true);
      try {
        if (session)
          await Promise.all(
            sessionChildHarnesses(session).map((harness) =>
              stopHarnessSession(harness, id),
            ),
          );
      } finally {
        // Also reap processes left behind by a renderer reload, before the
        // corresponding session has been restored in this window.
        await invoke("harness_kill", { sessionId: id });
        await invoke("control_turn_finished", { sessionId: id });
      }
    },
  });
}

export type SurfaceBridgeOptions = {
  /** Built on every render; `fleetSessions` is read from the latest one. */
  webAccess: Omit<WebAccessContext, "fleetSessions">;
  sessions: readonly Session[];
  fleetSessions: readonly Session[];
  irgatGroups: WebGroupsRunner;
  agentRequests: AgentRequestContext;
  control: ControlRequestContext;
};

/**
 * Feeds the browser page, the MCP server, the phone link and agents' CLI
 * requests from the window's live state.
 */
export function useSurfaceBridge({
  webAccess,
  sessions,
  fleetSessions,
  irgatGroups,
  agentRequests,
  control,
}: SurfaceBridgeOptions): void {
  const fleetSessionsRef = useRef(fleetSessions);
  fleetSessionsRef.current = fleetSessions;
  const webAccessDeps = useRef<WebAccessDeps>(null!);
  webAccessDeps.current = buildWebAccessDeps({
    ...webAccess,
    fleetSessions: () => fleetSessionsRef.current,
  });
  webAccessDeps.current.groupRunner = irgatGroups;
  // The listeners below connect once; what they read stays the same objects.
  const connected = useRef({ irgatGroups, agentRequests, control }).current;
  const { persistSession } = agentRequests;

  useEffect(() => connectWebAccess(() => webAccessDeps.current), []);
  // Tells the browser page, the MCP server and the phone link what changed.
  useEffect(
    () => noteWebSessions([...sessions, ...fleetSessions]),
    [sessions, fleetSessions],
  );
  // The iPhone app: answered from the same state as browser access.
  useEffect(
    () =>
      connectPhoneLink(
        () => ({
          run: (action, input) =>
            handleWebAccess(webAccessDeps.current, action, input ?? {}),
          rooms: phoneRooms(connected.irgatGroups),
          attach: (file) => webAccessDeps.current.attach(file),
          remote: appRemoteHost(),
          routines: new PhoneRoutines(
            appHabitStore((irgatId, habitId, command) =>
              handleWebAccess(webAccessDeps.current, "irgatHabit", {
                irgatId,
                habitId,
                command,
              }),
            ),
          ),
        }),
        askPhonePairing,
      ),
    [connected],
  );
  useEffect(
    () =>
      connectSecretRequests({ ...connected.agentRequests, persistSession }, (id) =>
        connected.control.ensureOpenSessionRef.current(id),
      ),
    [connected, persistSession],
  );
  useEffect(() => connectControlRequests(connected.control), [connected]);
}
