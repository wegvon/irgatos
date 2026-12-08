/**
 * The app's surfaces outside this window: the browser page served to the
 * user's other devices (`web_access`), the iPhone app (`phone_link`), and the
 * agents' own CLI (`control` and `app` requests). Each one is answered from
 * the same live state, fed in through one place.
 */
import { useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { Submit } from "./sessionController";
import {
  configureRemoteSession,
  readRemoteSession,
  remoteCatalog,
  removeRemoteSession,
  removeRemoteWorktree,
  renameRemoteSession,
  stopRemoteRun,
} from "./remoteController";

import {
  sessionConversationPage,
} from "../../features/agent-app/model/sessionConversation";
import { hasAppWindowUserTurn } from "../../features/sessions/model/appWindows";
import {
  readIrgatConversation,
} from "../../features/irgats/model/irgatConversation";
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
import {
  launchRemoteSession,
} from "../../features/connections/model/remoteAgentLaunch";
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
} from "../../features/orchestration/model/orchestration";
import { flushSync } from "react-dom";
import { listen } from "@tauri-apps/api/event";
import {
  irgatSpawnedSessions,
  recordIrgatSpawnedSession,
} from "../../features/irgats/model/irgatSpawnedSessions";
import {
  groupIrgatTurns,
} from "../../features/sessions/model/transcriptActivity";
import {
  projectAccessBlock,
} from "../../features/irgats/model/irgatProjectAccess";
import { recordIrgatCard } from "../../features/irgats/model/irgatCards";
import { irgatProposalBlock } from "../../features/irgats/model/irgatProposal";
import {
  createWorktree,
  listWorktrees,
  worktreeSessionIds,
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
import { resolveModel } from "../../features/sessions/model/models";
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
} from "../../features/sessions/model/session";
import {
  getSession,
  listSessionsByProject,
  upsertSession,
} from "../../features/sessions/data/sessionStore";
import {
  completionGateStatus,
} from "../../features/sessions/model/completionGate";
import {
  operatorEnabledInThread,
} from "../../features/sessions/model/operatorCommand";
import {
  findIrgat,
  isIrgatSession,
  listIrgats,
  irgatForSession,
  irgatSessionIds as allIrgatSessionIds,
  irgatLook,
  irgatKnownProjects,
  irgatShowsStartedSessions,
} from "../../features/irgats/model/irgat";
import {
  loadIrgatFiles,
  readAgentFile,
  writeAgentFile,
} from "../../features/irgats/model/irgatFiles";
import {
  habitRunIrgat,
  isHabitRun,
  isReadOnlyHabitRun,
  loadHabits,
  updateHabits,
} from "../../features/irgats/model/irgatHabits";
import { ensureIrgatSession } from "../../features/irgats/model/irgatWorkspace";
import { NOTES_CHANGED_EVENT, upsertNote } from "../../features/notes";
import {
  getArtifact,
  saveArtifact,
  recordArtifactCard,
} from "../../features/artifacts/artifacts";
import type {
  QuickLaunch,
} from "../../features/quick-composer/model/quickComposer";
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
import {
  runAutomationNow,
  webAgentsDefaults,
} from "../../features/web-access/model/webAccessAgents";
import {
  remoteProjectFor,
} from "../../features/connections/model/remoteProjects";
import { loadNewChatWorktree } from "../../features/settings/model/settings";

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
 * An agent's secrets.request: a masked card in its chat. The card saves
 * the value to the vault itself; only its name and limits come back here.
 */
export function connectSecretRequests(ctx: AgentRequestContext): () => void {
  const { sessionsRef, setSessions, persistSession, submitSessionRef } = ctx;
  const replaceBlock = (sessionId: string, update: (session: Session) => Session) => {
    const session = sessionsRef.current.find((item) => item.id === sessionId);
    if (!session) return undefined;
    const next = update(session);
    if (next === session) return undefined;
    sessionsRef.current = sessionsRef.current.map((item) => (item.id === sessionId ? next : item));
    setSessions(sessionsRef.current);
    persistSession(next);
    return next;
  };
  const listening = listen<SecretRequestEvent>(SECRET_REQUEST_EVENT, ({ payload }) => {
    const block = secretRequestBlock(payload);
    if (!block) return;
    replaceBlock(payload.sessionId, (session) =>
      pendingSecretRequest(session.blocks, block.secretRequest!.name)
        ? session
        : { ...session, blocks: [...session.blocks, block] },
    );
  });
  // The agent ended its turn waiting for the card; once the chat is idle
  // it hears the answer and carries on.
  const continueWith = (sessionId: string, prompt: string, attempt = 0) => {
    const session = sessionsRef.current.find((item) => item.id === sessionId);
    if (!session || session.worktreeRemoved) return;
    if (session.busy && attempt < 200) {
      window.setTimeout(() => continueWith(sessionId, prompt, attempt + 1), 3_000);
      return;
    }
    void submitSessionRef.current(sessionId, prompt, [], { internal: true });
  };
  const onAnswered = (event: Event) => {
    const { blockId, request } = (event as CustomEvent<SecretAnswer>).detail;
    const updated = replaceBlock(request.sessionId, (session) => {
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
  const approvals = listen<SecretApprovalEvent>(SECRET_APPROVAL_EVENT, ({ payload }) => {
    const block = secretApprovalBlock(payload);
    if (!block) return;
    replaceBlock(payload.sessionId, (session) =>
      pendingSecretApproval(session.blocks, block.secretApproval!.secretId)
        ? session
        : { ...session, blocks: [...session.blocks, block] },
    );
  });
  const onApproved = (event: Event) => {
    const { blockId, approval } = (event as CustomEvent<SecretApprovalAnswer>).detail;
    const updated = replaceBlock(approval.sessionId, (session) => {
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
    if (settled) continueWith(approval.sessionId, secretApprovalPrompt(settled));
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
  ensureOpenSessionRef: RefObject<(sessionId: string) => Promise<Session | null>>;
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
};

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
  } = ctx;
  if (payload.namespace === "control") {
    return orchestrator.handle(
      payload.sessionId,
      payload.requestId,
      payload.action,
      payload.input,
    );
  }
  if (payload.namespace !== "app")
    throw new Error("Unknown CLI namespace");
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
  if (!isIrgatSession(source.id) && !operatorEnabledInThread(source.blocks) && hasAppWindowUserTurn(source.blocks)
    && !["computer.read", "computer.act"].includes(payload.action))
    throw new Error("Sharing an application only enables computer.read and computer.act. Use /operator for other app commands.");
  const key = `${source.id}:${payload.requestId}`;
  const signature = JSON.stringify([payload.action, payload.input]);
  const previous = appReceipts.current.get(key);
  if (previous) {
    if (previous.signature !== signature)
      throw new Error("Request ID was already used with different input");
    return previous.promise;
  }
  const sourceIrgat =
    irgatForSession(source.id) ?? findIrgat(habitRunIrgat(source.id) ?? "");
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
    if (
      next.every(
        (session, index) => session === sessionsRef.current[index],
      )
    )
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
        (launch) =>
          launch.sessionId === id && isRemoteProjectPath(launch.cwd),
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
      computer: (sessionId, tool, args) => invoke("computer_use_call", { sessionId, tool, args }),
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
              created?.model ??
              resolveModel(launch.harness, launch.model).id,
          });
        };
        const open = sessionsRef.current.find(
          (session) => session.id === id,
        );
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
          ? monitorCompletion(
              notifyIrgatId,
              id,
              id,
              launch.cwd,
              launch.prompt,
            )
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
        if (isRemoteProjectPath(cwd))
          return listRemoteAgentSessions(cwd);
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
            isHabitRun(session.id) ||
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
            sessionsRef.current.find((session) => session.id === id) ??
            target;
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
            throw new Error(
              "Request ID was already used with another prompt",
            );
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
          ? monitorCompletion(
              notifyIrgatId,
              id,
              requestId,
              target.cwd,
              prompt,
            )
          : undefined;
        const accepted = onSettled
          ? await submitWithSettlement({
              submit: (onSettled) =>
                submitSessionRef.current(id, prompt, [], {
                  appRequestId: requestId,
                  onSettled,
                }),
              onSettled,
              rejectionMessage:
                "The monitored follow-up could not start.",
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
            throw new Error(
              "Request ID was already used with another prompt",
            );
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
          throw new Error(
            "Session is being removed or changing worktrees",
          );
        const target = sessionsRef.current.find(
          (session) => session.id === id,
        );
        if (!target) {
          dismissCompletion(id);
          return;
        }
        if (
          target.orchestrationLeadId ||
          !canAccessProject(target.cwd) ||
          isIrgatSession(id) ||
          isHabitRun(id)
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
          isHabitRun(id)
        )
          throw new Error("Session is unavailable in this project");
        const removed = await removeSessionRef.current(
          id,
          mode,
          true,
          "cli",
        );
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
        if (!isHabitRun(sessionId)) await upsertSession(updated);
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
          throw new Error("The card's conversation turn is no longer available");
        const updated = recordIrgatCard(latest, anchor, card);
        sessionsRef.current = sessionsRef.current.map((session) =>
          session.id === sessionId ? updated : session,
        );
        setSessions(sessionsRef.current);
        // A habit run's cards go out with its report; the run is not kept.
        if (!isHabitRun(sessionId)) persistSession(updated);
      },
      isIrgat: (id) => isIrgatSession(id),
      irgats: () =>
        listIrgats().map((irgat) => ({
          id: irgat.id,
          name: irgatLook(irgat).name,
          busy: !!sessionsRef.current.find(
            (session) => session.id === irgat.sessionId,
          )?.busy,
        })),
      messageIrgat: async (irgatId, message, requestId, notifyIrgatId) => {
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
        const current =
          sessionsRef.current.find((session) => session.id === target.id) ??
          target;
        const previous = current.blocks.find(
          (block) => block.appRequestId === requestId,
        );
        if (previous) {
          if (previous.text !== message)
            throw new Error(
              "Request ID was already used with another message",
            );
          return { alreadySubmitted: true };
        }
        if (current.busy || current.queuedMessages?.length)
          throw new Error(
            `${name} is busy; try again when it finishes`,
          );
        const onSettled = monitorCompletion(
          notifyIrgatId,
          current.id,
          requestId,
          "",
          message,
          name,
        );
        const accepted = await submitWithSettlement({
          submit: (onSettled) =>
            submitSessionRef.current(current.id, message, [], {
              appRequestId: requestId,
              onSettled,
              fromIrgat: {
                id: sourceIrgat.id,
                name: irgatLook(sourceIrgat).name,
                color: sourceIrgat.color,
              },
            }),
          onSettled,
          rejectionMessage: `${name} could not take the message.`,
        });
        if (!accepted) {
          onSettled.discard();
          throw new Error(`${name} could not take the message`);
        }
        onSettled.accept();
        return { alreadySubmitted: false };
      },
      externalClaudeSessions: () =>
        invoke<ExternalClaudeSession[]>("external_claude_sessions"),
      messageExternalClaude: async (target, message, requestId, notifyIrgatId) => {
        if (!sourceIrgat)
          throw new Error("Only a Irgat's chat can message Claude Code sessions");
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
        return irgat ? irgatLook({
          ...irgat,
          projects: irgatKnownProjects(irgat, sidebarCwdRef.current),
        }).projects : [];
      },
      requestProjectAccess: (sessionId, irgatId, project) => {
        const session = sessionsRef.current.find((item) => item.id === sessionId);
        if (!session || irgatForSession(sessionId)?.id !== irgatId)
          throw new Error("The Irgat chat is no longer available");
        const block = projectAccessBlock(session, irgatId, project);
        if (session.blocks.some((item) => item.id === block.id)) return;
        const updated = { ...session, blocks: [...session.blocks, block] };
        sessionsRef.current = sessionsRef.current.map((item) => item.id === sessionId ? updated : item);
        setSessions(sessionsRef.current);
        persistSession(updated);
      },
      proposeIrgat: (sessionId, irgatId, proposal) => {
        const session = sessionsRef.current.find((item) => item.id === sessionId);
        if (!session || irgatForSession(sessionId)?.id !== irgatId)
          throw new Error("The Irgat chat is no longer available");
        const block = irgatProposalBlock(session, irgatId, proposal);
        if (session.blocks.some((item) => item.id === block.id)) return;
        const updated = { ...session, blocks: [...session.blocks, block] };
        sessionsRef.current = sessionsRef.current.map((item) => item.id === sessionId ? updated : item);
        setSessions(sessionsRef.current);
        persistSession(updated);
      },
      isHabitRun: (id) => isHabitRun(id),
      isReadOnlyRun: (id) => isReadOnlyHabitRun(id),
      irgatOf: (id) => {
        const irgat =
          irgatForSession(id) ?? findIrgat(habitRunIrgat(id) ?? "");
        return (
          irgat && {
            id: irgat.id,
            projects: irgat.projects,
            sessionIds: allIrgatSessionIds(irgat),
            showStartedSessionsInSidebar:
              irgatShowsStartedSessions(irgat),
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

export type SurfaceBridgeOptions = {
  /** Built on every render; `fleetSessions` is read from the latest one. */
  webAccess: Omit<WebAccessContext, "fleetSessions">;
  sessions: readonly Session[];
  fleetSessions: readonly Session[];
  irgatGroups: Parameters<typeof phoneRooms>[0];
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
            appHabitStore(
              (irgatId, habitId, command) =>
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
    () => connectSecretRequests({ ...connected.agentRequests, persistSession }),
    [connected, persistSession],
  );
  useEffect(() => connectControlRequests(connected.control), [connected]);
}
