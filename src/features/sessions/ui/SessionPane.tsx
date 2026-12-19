import { useVoiceAsk } from "../../voice/hooks/useVoiceAsk";
import type { ProviderAccountProvider } from "../../providers/model/providerAccounts";
import { ColumnInsert, GripVertical, X } from "../../../shared/ui/icons";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ComponentProps,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Composer } from "./Composer";
import type { Worktree } from "../../source-control/model/worktrees";
import {
  orchestrationCheckoutCwd,
  orchestrator,
  sameCheckout,
} from "../../orchestration/model/orchestration";
import { DiscussionEmpty } from "./DiscussionEmpty";
import { LinkedWorkItemUpdateNotice } from "../../inbox/ui/LinkedWorkItemUpdateNotice";
import { SessionReview } from "./SessionReview";
import { sessionEditPaths } from "../model/checkpointEdits";
import { PromptOutline } from "./PromptOutline";
import {
  canCompactHarnessContext,
  generateHarnessTitle,
  type ApprovalAnswer,
  type UserQuestionReply,
} from "../../../integrations/harness";
import {
  looksLikeProject,
  type RecentProject,
} from "../../projects/model/recents";
import {
  acceptSendToChat,
  SEND_TO_CHAT_EVENT,
  type SendToChatRequest,
} from "../model/sendToChat";
import {
  harnessSupportsAttachments,
  sessionDisplayTitle,
  sessionDraftBlock,
  sessionWorkCwd,
  type Attachment,
  type Block,
  type HarnessId,
  type LinkedWorkItem,
  type ModelTarget,
  type PlanBuildTarget,
  type RuntimeMode,
  type Session,
  type WorkspaceMode,
  type ComposerTurnOptions,
} from "../model/session";
import { sessionHasBtwThreads, supportsBtwHarness } from "../model/btw";
import { BtwSheet, useBtwConversation } from "./BtwSheet";
import { AgentTranscript } from "./AgentTranscript";
import { PooledTranscript, type TranscriptPool } from "./TranscriptPool";
import { SessionReferenceSourceContext } from "./SendToSessionButton";
import { ArtifactSourceContext } from "../../artifacts/ui/artifactContext";
import { PendingSessionMessages } from "./SessionMessagePills";
import { CompletionGateBar } from "./CompletionGateBar";
import { AutoReviewBar } from "../../code-pipeline/ui/AutoReviewBar";
import { TranscriptFind } from "./TranscriptFind";
import {
  TranscriptJumpToBottom,
  useTranscriptJumpVisibility,
} from "./TranscriptJumpToBottom";
import {
  clearTranscriptJump,
  peekTranscriptJump,
  subscribeTranscriptJump,
} from "../model/transcriptJump";
import { EmptySession } from "./EmptySession";
import { ChatStarters } from "./ChatStarters";
import { ContinueConversation } from "./ContinueConversation";
import { ChatNamePrompt } from "../../irgats/ui/ChatNamePrompt";
import {
  chatNamePromptDismissed,
  dismissChatNamePrompt,
  isPlaceholderChatTitle,
  shouldPromptChatName,
  suggestChatName,
  userTurnTexts,
} from "../../irgats/model/chatNamePrompt";
import {
  irgatForSession,
  irgatLook,
  irgatsSnapshot,
  subscribeIrgats,
} from "../../irgats/model/irgat";
import { IrgatHeader } from "../../irgats/ui/IrgatHeader";
import {
  irgatReviewScope,
  projectReviewScope,
} from "../../redline/model/reviewStore";
import { RedlineReviewTray } from "../../redline/ui/RedlineReviewTray";
import { IrgatComposer } from "../../irgats/ui/IrgatComposer";
import type { LaunchedSessionView } from "../../irgats/model/irgatSpawnedSessions";
import { ModelControlPills, ModelPicker } from "./ModelPicker";
import { AccessPicker } from "./AccessPicker";
import { ContextMeter } from "./ContextMeter";
import { UsageChips } from "../../../app/shell/UsageFooter";
import type { RateLimitProvider } from "../../providers/model/rateLimits";
import { IrgatUsageLimitNotice } from "../../irgats/ui/IrgatUsageLimitNotice";
import { SessionProviderHold } from "../../quotas/ui/ProviderHoldBanner";
import { sessionInterruption } from "../model/sessionInterruption";
import { InterruptedSessionBanner } from "./InterruptedSessionBanner";
import { HighContextNudge } from "./HighContextNudge";
import { buildDeterministicHandoff } from "../model/handoff";
import { AgentRunCard } from "./AgentRunCard";
import { GoalLine } from "../../goals/ui/GoalLine";
import { RecoveryDetails } from "../../goals/ui/RecoveryDetails";
import { recoveryBrief } from "../../goals/model/recovery";
import { useGoals } from "../../goals/model/goalStore";
import { goalForSession } from "../../goals/model/goals";
import { isLiveHarness } from "../../../integrations/harness/core/registry";
import { CONTINUE_PROMPT } from "../model/inFlight";
import {
  textQuestion,
  textQuestionAnswer,
  TEXT_QUESTION_ID,
} from "../model/interactiveQuestion";
import { QuestionForm } from "./QuestionForm";
import {
  irgatMessageDeliveries,
  irgatPendingTranscriptBlocks,
  visibleIrgatCompletionMessages,
} from "../../irgats/model/irgatMessaging";
import { MessageQueue } from "./MessageQueue";
import { useIrgatTranscript } from "../../irgats/hooks/useIrgatTranscript";
import { IRGAT_PAGE_TURNS } from "../data/sessionStore";
import { useComposerDockMotion } from "./useComposerDockMotion";
import { MOD } from "../../../platform/tauri/platform";
import {
  acknowledgeQuoteRequest,
  ADD_TO_CHAT_EVENT,
  INSERT_INTO_CHAT_EVENT,
  type AddToChatRequest,
  type InsertIntoChatRequest,
  type QuoteRequest,
} from "../model/quoteDraft";
import { noteTitle, saveNoteOnce } from "../../notes";
import {
  loadNotesEnabled,
  subscribeNotesEnabled,
} from "../../settings/model/settings";
import { getComposerDraft, setComposerDraft } from "../model/draftCache";
import { resolveModel } from "../model/models";
import { isAstraModel } from "../model/astraWelcome";
import { isOpus55Model } from "../model/opusWelcome";
import { AstraWelcome } from "./AstraWelcome";
import { OpusWelcome } from "./OpusWelcome";
import { projectKey } from "../../../shared/lib/paths";
import { canEditLastTurn, lastTurnRecall } from "../model/editLastTurn";
import { canForkSession } from "../model/forkSession";
import { latestReply } from "../../voice/model/spokenReply";
import {
  loadProjectChatBackgroundSettings,
  projectChatBackgroundImageRevision,
  projectChatBackgroundRevision,
  subscribeProjectChatBackground,
} from "../../projects/model/projectChatBackground";
import { useProjectBackgroundEffect } from "../../projects/ui/useProjectBackgroundEffect";
import { irgatChatBackground } from "../../irgats/model/irgatBackground";
import { GradientBlurBackground } from "../../settings/ui/GradientBlurBackground";
import {
  loadChatBackgroundPath,
  loadNewThreadBackgroundEffect,
  subscribeChatBackgroundPath,
} from "../../settings/model/appearance";
import type { SessionFolderTarget } from "../model/sessionFolders";
import { markLinkedSessionUpdateSeen } from "../../inbox/model/linkedSessionSeen";
import { RemoteSession } from "../../connections/ui/RemoteSession";
import { isRemoteProjectPath } from "../../projects/model/recents";
import { parseRemotePath } from "../../connections/model/remoteProjects";
import { isFreeChatCwd } from "../../freechat/model/freeChatPath";
import type { HostSession } from "../../connections/model/protocol";

export type SessionPaneProps = {
  session: Session;
  workspaceSwitchingSessionId?: string;
  reviewUndoLocked?: boolean;
  visible: boolean;
  focused: boolean;
  addToChatTarget?: boolean;
  inSplit: boolean;
  composerFocused: boolean;
  composerFocusToken?: number;
  onShowIrgatActivity?: (
    sessionId: string,
    turnId: string,
    blocks: Block[],
  ) => void;
  irgatActivityTurnId?: string;
  /** Open a session a Irgat's turn launched, in the Irgat's sidebar. */
  onOpenIrgatSession?: (
    sessionId: string,
    turnId: string,
    blocks: Block[],
    launchedId: string,
  ) => void;
  /** Live status of the sessions this Irgat launched, by id. */
  irgatLaunchedSessions?: ReadonlyMap<string, LaunchedSessionView>;
  /** The launched session open in the Irgat's sidebar. */
  openIrgatSessionId?: string;
  recents: RecentProject[];
  hideProjectPicker?: boolean;
  onFocus: (sessionId: string) => void;
  onClose: (sessionId: string) => void;
  /** Starts a new chat right of this pane, from its header in a split. */
  onNewBeside?: (sessionId: string) => void;
  onCwdChange: (sessionId: string, cwd: string) => void;
  onBranchChange: (sessionId: string) => void;
  onWorktreeChange?: (sessionId: string, tree: Worktree) => Promise<void>;
  onRemoteSnapshot?: (shellId: string, snapshot?: HostSession) => void;
  onWorkspaceModeChange: (
    sessionId: string,
    mode: WorkspaceMode,
    base?: string,
  ) => void;
  onWorktreeBaseChange: (sessionId: string, base: string) => void;
  onManageWorktrees?: () => void;
  onModelChange: (sessionId: string, harness: HarnessId, model: string) => void;
  onModelSettingsChange: (
    sessionId: string,
    settings: Record<string, string>,
  ) => void;
  onRuntimeModeChange: (sessionId: string, mode: RuntimeMode) => void;
  onSelectProviderAccount?: (
    provider: ProviderAccountProvider,
    accountId: string,
    sessionId?: string,
  ) => void;
  onManageProviderAccounts?: ComponentProps<
    typeof UsageChips
  >["onManageAccounts"];
  onSubmit: (
    sessionId: string,
    text: string,
    attachments: Attachment[],
    options?: ComposerTurnOptions,
  ) => boolean | void;
  onSaveDraft: (
    sessionId: string,
    text: string,
    attachments: Attachment[],
  ) => boolean | void;
  onRemoveDraft: (sessionId: string, draftBlockId: string) => boolean | void;
  onStop: (sessionId: string) => void;
  onCompactContext: (sessionId: string) => boolean;
  onPlaceSessionInFolder: (
    sessionId: string,
    target: SessionFolderTarget,
  ) => void;
  onDeleteQueuedMessage: (sessionId: string, messageId: string) => void;
  /** Names a Irgat chat from the prompt it shows after its first turns. */
  onRenameChat?: (sessionId: string, title: string) => void;
  onEditQueuedMessage: (
    sessionId: string,
    messageId: string,
    text: string,
  ) => void;
  onQueuedMessageEditingChange: (sessionId: string, messageId?: string) => void;
  onSteerQueuedMessage: (sessionId: string, messageId: string) => void;
  onResumeQueue: (sessionId: string) => void;
  onUsageLimitResume: (sessionId: string) => void;
  onUsageLimitResumeAtReset: (sessionId: string, enabled: boolean) => void;
  onUsageLimitDismiss: (sessionId: string) => void;
  onUsageLimitAccountChange?: (sessionId: string, accountId: string) => void;
  /** Pick an interrupted conversation back up in one click. */
  onResumeInterrupted?: (sessionId: string) => void;
  onDismissInterrupted?: (sessionId: string) => void;
  /** Send this session's queued prompts past its provider's quota hold. */
  onRunQueueAnyway?: (sessionId: string) => void;
  onInboxCardDismiss?: (sessionId: string) => void;
  onLinkedWorkItemUpdateCardDismiss?: (sessionId: string) => void;
  onNoteCardDismiss?: (sessionId: string) => void;
  onOpenArtifact?: (sessionId: string, id: string) => void;
  onHandoffCardDismiss?: (sessionId: string) => void;
  onOpenLinkedWorkItem?: (item: LinkedWorkItem, sessionId: string) => void;
  onArchiveSession?: (sessionId: string, archived: boolean) => Promise<boolean>;
  onDeleteSession?: (sessionId: string) => Promise<boolean>;
  onApproval: (
    sessionId: string,
    requestId: number,
    decision: ApprovalAnswer,
  ) => void;
  onQuestionReply: (
    sessionId: string,
    requestId: number,
    reply: UserQuestionReply,
  ) => void;
  onQuestionInteraction?: (sessionId: string, requestId: number) => void;
  onOpenFile: (path: string) => void;
  onOpenDiff: (
    path?: string,
    session?: { sessionId: string; cwd: string },
  ) => void;
  /** Offer committing a settled turn's changes from its review card. */
  onCommitChanges?: (session: { sessionId: string; cwd: string }) => void;
  onOpenPlan: (sessionId: string, blockId: string) => void;
  onBuildPlan: (
    sessionId: string,
    blockId: string,
    target?: PlanBuildTarget,
  ) => void;
  onSecondOpinion?: (
    sessionId: string,
    target: ModelTarget,
    turn: Block[],
  ) => void;
  onHandoff?: (sessionId: string, target: ModelTarget, turn: Block[]) => void;
  onFork?: (sessionId: string, turn: Block[]) => void;
  onBtwSubmit?: (
    sessionId: string,
    turn: Block[],
    threadId: string,
    messageId: string,
    text: string,
    model?: string,
    modelSettings?: Record<string, string>,
  ) => boolean | void;
  onBtwRetry?: (sessionId: string, turn: Block[], threadId: string) => void;
  onBtwDelete?: (sessionId: string, turn: Block[], threadId: string) => void;
  onBtwStop?: (sessionId: string, turn: Block[], threadId: string) => void;
  onBtwModelChange?: (
    sessionId: string,
    turn: Block[],
    threadId: string,
    model: string,
    modelSettings: Record<string, string>,
  ) => void;
  onNewTerminal: (sessionId: string) => void;

  onPaneDragStart?: (event: ReactPointerEvent<HTMLElement>) => void;
  /** Keeps this transcript mounted after the pane closes. */
  transcriptPool?: TranscriptPool;
};

type Props = SessionPaneProps & {
  /** The session runtime is on another machine. */
  remoteSession?: boolean;
  remoteFeatures?: { attachments: boolean; plan: boolean; draft: boolean };
  /** An opened host conversation whose transcript has not arrived yet. */
  remoteSessionLoading?: boolean;
  remoteSessionStarted?: boolean;
  allowedModelHarnesses?: readonly HarnessId[];
};

export const SessionPane = memo(function SessionPane(props: SessionPaneProps) {
  // Sessions in a project on another machine render this same pane, backed by
  // the host instead of this computer's session runtime.
  if (isRemoteProjectPath(props.session.cwd))
    return (
      <RemoteSession
        shell={props.session}
        visible={props.visible}
        onSnapshot={props.onRemoteSnapshot}
        onOpenFile={props.onOpenFile}
        onOpenDiff={props.onOpenDiff}
        onOpenPlan={props.onOpenPlan}
        render={(remote) => <LocalSessionPane {...props} {...remote} />}
      />
    );
  return <LocalSessionPane {...props} />;
});

const LocalSessionPane = memo(function LocalSessionPane({
  remoteSession = false,
  remoteFeatures,
  remoteSessionLoading = false,
  remoteSessionStarted = false,
  allowedModelHarnesses,
  session,
  workspaceSwitchingSessionId,
  reviewUndoLocked = false,
  visible,
  focused,
  addToChatTarget = focused,
  inSplit,
  composerFocused,
  composerFocusToken,
  recents,
  hideProjectPicker,
  onFocus,
  onClose,
  onNewBeside,
  onCwdChange,
  onBranchChange,
  onWorktreeChange,
  onWorkspaceModeChange,
  onWorktreeBaseChange,
  onManageWorktrees,
  onModelChange,
  onModelSettingsChange,
  onRuntimeModeChange,
  onSaveDraft,
  onRemoveDraft,
  onSubmit,
  onSelectProviderAccount,
  onManageProviderAccounts,
  onStop,
  onCompactContext,
  onPlaceSessionInFolder,
  onDeleteQueuedMessage,
  onRenameChat,
  onEditQueuedMessage,
  onQueuedMessageEditingChange,
  onSteerQueuedMessage,
  onResumeQueue,
  onUsageLimitResume,
  onUsageLimitResumeAtReset,
  onUsageLimitDismiss,
  onUsageLimitAccountChange,
  onResumeInterrupted,
  onDismissInterrupted,
  onRunQueueAnyway,
  onInboxCardDismiss,
  onLinkedWorkItemUpdateCardDismiss,
  onNoteCardDismiss,
  onOpenArtifact,
  onHandoffCardDismiss,
  onOpenLinkedWorkItem,
  onArchiveSession,
  onDeleteSession,
  onApproval,
  onQuestionReply,
  onQuestionInteraction,
  onOpenFile,
  onOpenDiff,
  onCommitChanges,
  onShowIrgatActivity,
  irgatActivityTurnId,
  onOpenIrgatSession,
  irgatLaunchedSessions,
  openIrgatSessionId,
  onOpenPlan,
  onBuildPlan,
  onSecondOpinion,
  onHandoff,
  onFork,
  onBtwSubmit,
  onBtwRetry,
  onBtwDelete,
  onBtwStop,
  onBtwModelChange,
  onNewTerminal,
  onPaneDragStart,
  transcriptPool,
}: Props) {
  const orchestrationRuns = useSyncExternalStore(
    orchestrator.subscribe,
    orchestrator.snapshot,
    orchestrator.snapshot,
  );
  const managed = orchestrationRuns.some(
    (run) =>
      (run.status === "active" || run.status === "paused") &&
      sameCheckout(orchestrationCheckoutCwd(run), sessionWorkCwd(session)),
  );
  // A free chat's scratch folder has no repository to branch or check out.
  const freeChat = isFreeChatCwd(session.cwd);
  const title = sessionDisplayTitle(session.title, session.harness);
  const isEmpty = session.blocks.length === 0;
  const editedPaths = useMemo(
    () => (session.busy ? undefined : sessionEditPaths(session.blocks)),
    [session.blocks, session.busy],
  );
  const messageDeliveries = useMemo(
    () => irgatMessageDeliveries(session),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [session.queuedMessages, session.queueStatus, session.busy, session.blocks],
  );
  const recallLastTurnRef = useRef<(() => void) | null>(null);
  const remote = remoteSession;
  const remoteEnvironment = remote
    ? parseRemotePath(session.cwd)?.environmentId
    : undefined;
  const interruption =
    !remote && onResumeInterrupted ? sessionInterruption(session) : undefined;
  // What got done, what is safe and what is left, under either notice.
  const goals = useGoals();
  const goal = goalForSession(goals, session.id);
  const interruptionBrief = useMemo(
    () =>
      interruption
        ? recoveryBrief(session, "interrupted", {
            goal,
            nativeResume: isLiveHarness(session.harness),
          })
        : undefined,
    // The brief follows the transcript, not every streamed token elsewhere.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [interruption?.blockId, session.blocks, session.queuedMessages, goal],
  );
  const limitBrief = useMemo(
    () =>
      session.usageLimit && !session.busy
        ? recoveryBrief(session, "limit", { goal })
        : undefined,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [session.usageLimit, session.busy, session.blocks, session.queuedMessages, goal],
  );
  const interruptionBanner = (variant: "composer" | "irgat") =>
    interruption && onResumeInterrupted ? (
      <InterruptedSessionBanner
        interruption={interruption}
        variant={variant}
        details={
          interruptionBrief ? (
            <RecoveryDetails brief={interruptionBrief} tone="rose" />
          ) : undefined
        }
        onResume={() => onResumeInterrupted(session.id)}
        onDismiss={
          onDismissInterrupted
            ? () => onDismissInterrupted(session.id)
            : undefined
        }
      />
    ) : null;
  // A Irgat's chat is a running conversation; what was said stays said.
  const editLastTurnSupported =
    !remote && !irgatForSession(session.id) && canEditLastTurn(session);
  const turnRecall = editLastTurnSupported ? lastTurnRecall(session) : null;
  const draftBlock = sessionDraftBlock(session);
  useSyncExternalStore(
    subscribeProjectChatBackground,
    projectChatBackgroundRevision,
    projectChatBackgroundRevision,
  );
  const globalBackgroundPath = useSyncExternalStore(
    subscribeChatBackgroundPath,
    loadChatBackgroundPath,
    loadChatBackgroundPath,
  );
  const globalBackgroundEffect = useSyncExternalStore(
    subscribeChatBackgroundPath,
    loadNewThreadBackgroundEffect,
    loadNewThreadBackgroundEffect,
  );
  // Renames, instructions and mascot picks re-render the agent's look.
  useSyncExternalStore(subscribeIrgats, irgatsSnapshot);
  const irgat = irgatForSession(session.id);
  const agent = irgat ? irgatLook(irgat) : undefined;
  // A new chat under a Irgat asks for a name once its first turns are in,
  // and keeps asking until named or put off, even while a reply runs.
  const namingChat =
    !!onRenameChat && !!irgat?.childSessionIds?.includes(session.id);
  const namePromptReady =
    namingChat &&
    shouldPromptChatName({
      displayTitle: title,
      blocks: session.blocks,
      busy: !!session.busy,
      dismissed: () => chatNamePromptDismissed(session.id),
    });
  const [namePromptFor, setNamePromptFor] = useState<string | null>(null);
  useEffect(() => {
    if (namePromptReady) setNamePromptFor(session.id);
  }, [namePromptReady, session.id]);
  const showNamePrompt =
    namingChat && namePromptFor === session.id && isPlaceholderChatTitle(title);
  const closeNamePrompt = () => setNamePromptFor(null);
  // A Irgat shows only its own background, never the project's or the app's.
  const projectBackground = irgat
    ? irgatChatBackground(irgat.id)
    : loadProjectChatBackgroundSettings(projectKey(session.cwd));
  const projectBackgroundUrl = useProjectBackgroundEffect(
    projectBackground?.path ?? null,
    projectBackground?.effect ?? "none",
    projectChatBackgroundImageRevision(),
  );
  const projectBackgroundStyle = projectBackground
    ? ({
        "--chat-background-image": projectBackgroundUrl
          ? `url(${JSON.stringify(projectBackgroundUrl)})`
          : "none",
        "--chat-background-empty-opacity": String(
          projectBackground.emptyOpacity,
        ),
        "--chat-background-session-opacity": String(
          projectBackground.sessionOpacity,
        ),
      } as CSSProperties)
    : undefined;
  const approve = useCallback(
    (requestId: number, decision: ApprovalAnswer) =>
      onApproval(session.id, requestId, decision),
    [onApproval, session.id],
  );
  const question = session.pendingQuestion ?? textQuestion(session);
  const replyQuestion = useCallback(
    (requestId: number, reply: UserQuestionReply) => {
      if (!session.pendingQuestion && requestId === TEXT_QUESTION_ID) {
        const prompt = textQuestion(session);
        if (prompt) onSubmit(session.id, textQuestionAnswer(prompt, reply), []);
        return;
      }
      onQuestionReply(session.id, requestId, reply);
    },
    [onQuestionReply, onSubmit, session],
  );
  const openPlan = useCallback(
    (blockId: string) => onOpenPlan(session.id, blockId),
    [onOpenPlan, session.id],
  );
  const buildPlan = useCallback(
    (blockId: string, target?: PlanBuildTarget) =>
      onBuildPlan(session.id, blockId, target),
    [onBuildPlan, session.id],
  );
  const jumpToBottomRef = useRef<(() => void) | null>(null);
  const transcriptScope = useRef<HTMLDivElement>(null);
  const [transcriptScroller, setTranscriptScroller] =
    useState<HTMLDivElement | null>(null);
  const focusPane = useCallback(
    () => onFocus(session.id),
    [onFocus, session.id],
  );
  const quoteRequestId = useRef(0);
  const jumpVisibility = useTranscriptJumpVisibility();
  const [editingLastTurn, setEditingLastTurn] = useState(false);
  useEffect(() => {
    setEditingLastTurn(false);
  }, [session.id, editLastTurnSupported]);
  const modelWelcomeSequence = useRef(0);
  const [modelWelcome, setModelWelcome] = useState<{
    kind: "astra" | "opus";
    run: number;
  } | null>(null);
  const dismissModelWelcome = useCallback(() => setModelWelcome(null), []);
  useEffect(() => {
    if (!visible) setModelWelcome(null);
  }, [visible]);
  // Restore a saved run for this lead; its agents render on the sidebar card.
  useEffect(() => {
    if (!remote && !session.inboxAsk && !session.worktreeRemoved)
      void orchestrator.hydrate(session.id).catch(console.error);
  }, [remote, session.id, session.inboxAsk, session.worktreeRemoved]);
  const [quoteRequest, setQuoteRequest] = useState<QuoteRequest>();
  const btw = useBtwConversation({
    available:
      !remote &&
      !isEmpty &&
      !managed &&
      !session.inboxAsk &&
      !session.worktreeRemoved &&
      !!onBtwSubmit &&
      !!onBtwRetry &&
      (supportsBtwHarness(session.harness) ||
        sessionHasBtwThreads(session.blocks)),
    blocks: session.blocks,
    harness: session.harness,
    managed,
    model: session.model,
    modelSettings: session.modelSettings,
    onSubmit: (turn, threadId, messageId, text, model, modelSettings) =>
      onBtwSubmit?.(
        session.id,
        turn,
        threadId,
        messageId,
        text,
        model,
        modelSettings,
      ),
    onRetry: (turn, threadId) => onBtwRetry?.(session.id, turn, threadId),
    onDelete: (turn, threadId) => onBtwDelete?.(session.id, turn, threadId),
    onStop: (turn, threadId) => onBtwStop?.(session.id, turn, threadId),
    onModelChange: (turn, threadId, model, modelSettings) =>
      onBtwModelChange?.(session.id, turn, threadId, model, modelSettings),
  });
  const onJumpToBottomReady = useCallback((jump: () => void) => {
    jumpToBottomRef.current = jump;
  }, []);
  const irgatTranscript = useIrgatTranscript(
    session,
    !!irgatForSession(session.id),
  );
  const revealBlockRef = useRef<((blockId: string) => boolean) | null>(null);
  const onRevealReady = useCallback((reveal: (blockId: string) => boolean) => {
    revealBlockRef.current = reveal;
  }, []);
  const revealBlock = useCallback(
    (blockId: string) => revealBlockRef.current?.(blockId) ?? false,
    [],
  );
  const navigateBlockRef = useRef<
    ((blockId: string | null, query?: string) => boolean) | null
  >(null);
  const [navigatorReady, setNavigatorReady] = useState(false);
  const onNavigateReady = useCallback(
    (navigate: (blockId: string | null, query?: string) => boolean) => {
      navigateBlockRef.current = navigate;
      setNavigatorReady(true);
    },
    [],
  );
  const { reveal: revealIrgatTranscript } = irgatTranscript;
  const navigateBlock = useCallback(
    async (blockId: string | null, query?: string) => {
      if (navigateBlockRef.current?.(blockId, query)) return true;
      if (!blockId) return false;
      if (!(await revealIrgatTranscript(blockId))) return false;
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
      return navigateBlockRef.current?.(blockId, query) ?? false;
    },
    [revealIrgatTranscript],
  );
  const jumpRequest = useSyncExternalStore(
    subscribeTranscriptJump,
    () => peekTranscriptJump(session.id),
    () => null,
  );
  useEffect(() => {
    if (!visible || !navigatorReady || !jumpRequest) return;
    let cancelled = false;
    const frame = requestAnimationFrame(() => {
      void navigateBlock(jumpRequest.blockId, jumpRequest.query)
        .then((found) => {
          if (found && !cancelled)
            clearTranscriptJump(session.id, jumpRequest.token);
        })
        .catch(() => undefined);
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [visible, navigatorReady, jumpRequest, navigateBlock, session.id]);
  const addSelectionToChat = useCallback(
    (text: string, mode?: QuoteRequest["mode"]) => {
      quoteRequestId.current += 1;
      setQuoteRequest({ id: quoteRequestId.current, text, mode });
    },
    [],
  );
  const acknowledgeQuote = useCallback((handledId: number) => {
    setQuoteRequest((current) => acknowledgeQuoteRequest(current, handledId));
  }, []);
  const notesEnabled = useSyncExternalStore(
    subscribeNotesEnabled,
    loadNotesEnabled,
    () => true,
  );
  const saveNote = useCallback(
    async (text: string) => {
      const sessionTitle = sessionDisplayTitle(session.title, session.harness);
      await saveNoteOnce({
        title:
          sessionTitle && sessionTitle !== "New session"
            ? sessionTitle
            : noteTitle(text),
        body: text,
        sourceSessionId: session.id,
        sourceCwd: session.cwd,
      });
    },
    [session.cwd, session.harness, session.id, session.title],
  );
  const saveSelectionNote = useCallback(
    async (text: string) => {
      await saveNoteOnce({
        title: noteTitle(text),
        body: text,
        sourceSessionId: session.id,
        sourceCwd: session.cwd,
      });
    },
    [session.cwd, session.id],
  );

  useEffect(() => {
    if (!addToChatTarget) return;
    const onAdd = (event: Event) => {
      const detail = (event as CustomEvent<AddToChatRequest>).detail;
      if (!detail?.text) return;
      addSelectionToChat(detail.text, detail.mode);
    };
    window.addEventListener(ADD_TO_CHAT_EVENT, onAdd);
    return () => window.removeEventListener(ADD_TO_CHAT_EVENT, onAdd);
  }, [addSelectionToChat, addToChatTarget]);
  // Unlike Add to Chat, this names its chat, so a pane in a hidden tab
  // takes it too.
  useEffect(() => {
    const onInsert = (event: Event) => {
      const detail = (event as CustomEvent<InsertIntoChatRequest>).detail;
      if (!detail?.text || detail.handled || detail.sessionId !== session.id)
        return;
      detail.handled = true;
      addSelectionToChat(detail.text, "plain");
    };
    window.addEventListener(INSERT_INTO_CHAT_EVENT, onInsert);
    return () => window.removeEventListener(INSERT_INTO_CHAT_EVENT, onInsert);
  }, [addSelectionToChat, session.id]);
  const attachmentsSupported =
    (!remote || !!remoteFeatures?.attachments) &&
    harnessSupportsAttachments(session.harness);
  useEffect(() => {
    if (!addToChatTarget) return;
    const onSend = (event: Event) => {
      const request = (event as CustomEvent<SendToChatRequest>).detail;
      if (!request?.text) return;
      acceptSendToChat(request, {
        sessionId: session.id,
        title,
        attachmentsSupported,
        submit: (text, attachments) => onSubmit(session.id, text, attachments),
      });
    };
    window.addEventListener(SEND_TO_CHAT_EVENT, onSend);
    return () => window.removeEventListener(SEND_TO_CHAT_EVENT, onSend);
  }, [addToChatTarget, attachmentsSupported, onSubmit, session.id, title]);
  const workCwd = sessionWorkCwd(session);
  const artifactSource = useMemo(
    () =>
      remote || session.inboxAsk
        ? null
        : { sessionId: session.id, sessionTitle: title, cwd: workCwd },
    [remote, session.inboxAsk, session.id, title, workCwd],
  );
  const reviewHidden =
    remote ||
    !!session.inboxAsk ||
    !!session.worktreeRemoved ||
    irgatTranscript.viewingOlderPage ||
    !!draftBlock;
  const showDeckProjectPicker = isEmpty && !looksLikeProject(session.cwd);
  // The agent's input always sits at the bottom, like a chat.
  const dockComposer =
    remoteSessionLoading ||
    (!draftBlock && (!isEmpty || inSplit || !!session.inboxAsk || !!agent));
  const composerDockMotion = useComposerDockMotion(dockComposer);
  const draftRef = useRef<string | undefined>(getComposerDraft(session.id));
  const voiceReply = useMemo(
    () =>
      session.busy
        ? null
        : latestReply(session.blocks, session.queuedMessages),
    [session.blocks, session.busy, session.queuedMessages],
  );
  // What the agent waits on the user for, asked out loud in voice mode.
  const voiceAsk = useVoiceAsk(session, agent?.name, approve, replyQuestion);
  const reviewTray = session.inboxAsk ? null : (
    <RedlineReviewTray
      scope={
        irgat ? irgatReviewScope(irgat.id) : projectReviewScope(session.cwd)
      }
      disabled={!!session.worktreeRemoved || !!draftBlock}
      onSend={(text) => onSubmit(session.id, text, [])}
      onInsert={(text) => addSelectionToChat(text, "plain")}
    />
  );
  const composer = (
    <Composer
      key={session.id}
      disabled={workspaceSwitchingSessionId === session.id}
      remoteSession={remoteSession}
      remoteFeatures={remoteFeatures}
      allowedModelHarnesses={allowedModelHarnesses}
      enabled={visible}
      focused={focused && composerFocused && !btw.open}
      focusToken={composerFocusToken}
      hotkeys={focused && !btw.open}
      shell={!dockComposer}
      harness={session.harness}
      model={session.model}
      modelSettings={session.modelSettings}
      runtimeMode={session.runtimeMode}
      cwd={session.cwd}
      executionCwd={workCwd}
      sessionId={session.id}
      live={!remoteSession}
      compactSupported={canCompactHarnessContext(session.harness)}
      recents={recents}
      hideProjectPicker={
        !!session.inboxAsk ||
        (hideProjectPicker ? !showDeckProjectPicker : false)
      }
      hideBranchPicker={!!session.inboxAsk || managed || freeChat}
      hideTopBar={!!session.inboxAsk}
      context={session.context}
      quoteRequest={quoteRequest}
      initialDraft={
        draftRef.current ??
        (session.inboxCard || session.noteCard || session.handoffCard
          ? undefined
          : session.composerSeed)
      }
      onDraftChange={(text) => {
        draftRef.current = text;
        setComposerDraft(session.id, text);
      }}
      inboxCard={session.inboxCard}
      noteCard={session.noteCard}
      handoffCard={session.handoffCard}
      question={question}
      onQuoteRequestConsumed={acknowledgeQuote}
      onInboxCardDismiss={() => onInboxCardDismiss?.(session.id)}
      onNoteCardDismiss={() => onNoteCardDismiss?.(session.id)}
      onHandoffCardDismiss={() => onHandoffCardDismiss?.(session.id)}
      onQuestionReply={replyQuestion}
      onQuestionInteraction={(id) => onQuestionInteraction?.(session.id, id)}
      onFocus={() => onFocus(session.id)}
      onCwdChange={(cwd) => onCwdChange(session.id, cwd)}
      onBranchChange={() => onBranchChange(session.id)}
      onWorktreeChange={
        onWorktreeChange
          ? (tree) => onWorktreeChange(session.id, tree)
          : undefined
      }
      draftWorkspace={
        !session.inboxAsk &&
        !session.worktreeRemoved &&
        !managed &&
        !freeChat &&
        (remote
          ? !remoteSessionStarted
          : (isEmpty || !!session.workspaceMode) && !session.worktreeCwd)
      }
      suggestArrangement={isEmpty && !session.inboxAsk && !draftBlock}
      workspaceMode={session.workspaceMode}
      worktreeBase={session.worktreeBase}
      onWorkspaceModeChange={(mode, base) =>
        onWorkspaceModeChange(session.id, mode, base)
      }
      onWorktreeBaseChange={(base) => onWorktreeBaseChange(session.id, base)}
      worktreeRemoved={session.worktreeRemoved}
      onManageWorktrees={onManageWorktrees}
      onNewTerminal={() => onNewTerminal(session.id)}
      onModelChange={(harness, model) => {
        onModelChange(session.id, harness, model);
        const selected = resolveModel(harness, model);
        // A new key restarts the animation and its cleanup timer on every pick.
        const kind = isAstraModel(selected)
          ? "astra"
          : isOpus55Model(selected)
            ? "opus"
            : null;
        setModelWelcome(kind && { kind, run: ++modelWelcomeSequence.current });
      }}
      onModelSettingsChange={(settings) =>
        onModelSettingsChange(session.id, settings)
      }
      onRuntimeModeChange={(mode) => onRuntimeModeChange(session.id, mode)}
      canSaveDraft={
        (!remote || !!remoteFeatures?.draft) &&
        !session.busy &&
        !draftBlock &&
        !session.inboxAsk &&
        !session.inboxCard &&
        !session.noteCard &&
        !session.handoffCard
      }
      onSaveDraft={(text, attachments) =>
        onSaveDraft(session.id, text, attachments)
      }
      onSubmit={(text, attachments, options) => {
        if (!dockComposer) composerDockMotion.captureLaunch();
        return onSubmit(session.id, text, attachments, options);
      }}
      onBtwCommand={btw.openWith}
      onStop={() => onStop(session.id)}
      onCompactContext={() => onCompactContext(session.id)}
      onPlaceInFolder={(target) => onPlaceSessionInFolder(session.id, target)}
      queuedMessages={session.queuedMessages}
      queueStatus={session.queueStatus}
      sendingQueuedMessageId={session.sendingQueuedMessageId}
      onDeleteQueuedMessage={(messageId) =>
        onDeleteQueuedMessage(session.id, messageId)
      }
      onEditQueuedMessage={(messageId, text) =>
        onEditQueuedMessage(session.id, messageId, text)
      }
      onQueuedMessageEditingChange={(messageId) =>
        onQueuedMessageEditingChange(session.id, messageId)
      }
      onSteerQueuedMessage={(messageId) =>
        onSteerQueuedMessage(session.id, messageId)
      }
      onResumeQueue={() => onResumeQueue(session.id)}
      usageLimit={session.usageLimit}
      usageLimitDetails={
        limitBrief ? <RecoveryDetails brief={limitBrief} tone="amber" /> : undefined
      }
      modelLeading={
        remote ? (
          // A connected machine's conversation runs on that machine's own
          // Claude login, so its usage comes from there.
          remoteEnvironment && session.harness === "claude" ? (
            <UsageChips
              providers={["claude"]}
              session={{
                id: session.id,
                harness: session.harness,
                model: session.model,
              }}
              project={session.cwd}
              variant="composer"
              accountPicker={false}
              remoteEnvironment={remoteEnvironment}
            />
          ) : undefined
        ) : (
          <UsageChips
            providers={irgatUsageProviders(session.harness)}
            session={{
              id: session.id,
              harness: session.harness,
              model: session.model,
              providerAccountId: session.providerAccountId,
            }}
            project={session.cwd}
            variant="composer"
            onSelectAccount={(provider, id) =>
              onSelectProviderAccount?.(provider, id, session.id)
            }
            onManageAccounts={onManageProviderAccounts}
          />
        )
      }
      providerAccountId={session.providerAccountId}
      hideQuotaHold={remote}
      queueHoldOverride={session.queueHoldOverride}
      onRunQueueAnyway={
        onRunQueueAnyway ? () => onRunQueueAnyway(session.id) : undefined
      }
      onUsageLimitResume={() => onUsageLimitResume(session.id)}
      onUsageLimitResumeAtReset={(enabled) =>
        onUsageLimitResumeAtReset(session.id, enabled)
      }
      onUsageLimitDismiss={() => onUsageLimitDismiss(session.id)}
      onOpenFile={onOpenFile}
      busy={!!session.busy}
      voiceReply={voiceReply}
      voiceAsk={voiceAsk}
      editLastTurnSupported={editLastTurnSupported}
      lastTurnRecall={turnRecall}
      onRecallLastTurnReady={(recall) => {
        recallLastTurnRef.current = recall;
      }}
      onEditingLastTurnChange={setEditingLastTurn}
    >
      {interruptionBanner("composer")}
      <HighContextNudge
        key={session.id}
        sessionId={session.id}
        usage={session.context}
        busy={!!session.busy}
        buildRecap={() => buildDeterministicHandoff(session)}
      />
      {reviewTray}
    </Composer>
  );

  return (
    <div
      data-session-drop={session.id}
      data-session-empty={isEmpty}
      data-project-chat-background={!!projectBackground}
      data-project-background-effect={projectBackground?.effect}
      data-project-background-scope={projectBackground?.scope}
      style={projectBackgroundStyle}
      className={`${
        agent && !projectBackground ? "" : "chat-pane-background "
      }relative isolate flex h-full min-h-0 min-w-0 flex-1 flex-col`}
      onMouseDown={() => onFocus(session.id)}
    >
      {projectBackground?.effect === "gradient-blur" ||
      (!agent &&
        !projectBackground &&
        globalBackgroundPath &&
        globalBackgroundEffect === "gradient-blur") ? (
        <GradientBlurBackground />
      ) : null}
      {modelWelcome && visible ? (
        modelWelcome.kind === "astra" ? (
          <AstraWelcome key={modelWelcome.run} onDone={dismissModelWelcome} />
        ) : (
          <OpusWelcome key={modelWelcome.run} onDone={dismissModelWelcome} />
        )
      ) : null}
      {inSplit ? (
        <div
          className={`flex h-9 shrink-0 touch-none items-center gap-1.5 border-b border-stroke px-2 select-none ${
            onPaneDragStart ? "cursor-grab active:cursor-grabbing" : ""
          }`}
          onPointerDown={(event) => {
            if (event.button !== 0 || !onPaneDragStart) return;
            if (
              (event.target as HTMLElement | null)?.closest("[data-no-drag]")
            ) {
              return;
            }
            onPaneDragStart(event);
          }}
        >
          {onPaneDragStart ? (
            <GripVertical
              className="size-3.5 shrink-0 text-content/35"
              strokeWidth={1.75}
            />
          ) : null}
          <span
            className={`size-2 shrink-0 rounded-full ${focused ? "bg-accent" : "bg-transparent"}`}
          />
          <span
            className="min-w-0 flex-1 truncate text-xs text-content"
            title={title}
          >
            {title}
          </span>
          {onNewBeside ? (
            <button
              type="button"
              title={`New chat beside (${MOD}D)`}
              aria-label="New chat beside"
              data-no-drag
              className="grid size-5 shrink-0 place-items-center rounded text-content/50 hover:bg-content/10 hover:text-content"
              onPointerDown={(e) => e.stopPropagation()}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onNewBeside(session.id);
              }}
            >
              <ColumnInsert className="size-3" strokeWidth={1.75} />
            </button>
          ) : null}
          <button
            type="button"
            title={`Close Pane (${MOD}W)`}
            aria-label="Close pane"
            data-no-drag
            className="grid size-5 shrink-0 place-items-center rounded text-content/50 hover:bg-content/10 hover:text-content"
            onPointerDown={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onClose(session.id);
            }}
          >
            <X className="size-3" strokeWidth={1.75} />
          </button>
        </div>
      ) : null}
      <div className="flex min-h-0 min-w-0 flex-1">
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <div
            ref={transcriptScope}
            className={`@container relative min-h-0 flex-1${
              dockComposer && !agent ? " transcript-composer-fade" : ""
            }`}
          >
            {visible && focused && !session.inboxAsk ? (
              <LinkedWorkItemUpdateNotice
                sessionId={session.id}
                card={session.linkedWorkItemUpdateCard}
                onAcknowledge={() => {
                  const updatedAt = session.linkedWorkItemUpdateCard?.updatedAt;
                  if (updatedAt != null) {
                    markLinkedSessionUpdateSeen(session.id, updatedAt);
                  }
                }}
                onDismiss={() =>
                  onLinkedWorkItemUpdateCardDismiss?.(session.id)
                }
                onOpenDiscussion={() => {
                  if (session.linkedWorkItem) {
                    onOpenLinkedWorkItem?.(session.linkedWorkItem, session.id);
                  }
                }}
                onAddToChat={(text) => addSelectionToChat(text, "plain")}
                onArchiveSession={
                  onArchiveSession
                    ? () => onArchiveSession(session.id, true)
                    : undefined
                }
                onDeleteSession={
                  onDeleteSession
                    ? () => onDeleteSession(session.id)
                    : undefined
                }
              />
            ) : null}
            {remoteSessionLoading ? null : isEmpty ? (
              agent ? (
                <div className="scrollbar-none h-full min-h-0 overflow-y-auto">
                  <IrgatHeader agent={agent} greeting />
                </div>
              ) : session.inboxAsk ? (
                <div className="scrollbar-none h-full min-h-0 overflow-y-auto">
                  <DiscussionEmpty message="Explore this item with your agent." />
                </div>
              ) : (
                <EmptySession
                  cwd={session.cwd}
                  starters={
                    remote || freeChat ? undefined : (
                      <ChatStarters sessionId={session.id} />
                    )
                  }
                  resume={
                    remote || freeChat ? undefined : (
                      <ContinueConversation
                        sessionId={session.id}
                        cwd={session.cwd}
                      />
                    )
                  }
                  hasChatBackground={Boolean(
                    projectBackground || globalBackgroundPath,
                  )}
                  composer={
                    dockComposer ? undefined : (
                      <div
                        ref={composerDockMotion.centeredRef}
                        data-session-composer
                      >
                        {composer}
                      </div>
                    )
                  }
                />
              )
            ) : (
              <>
                <PooledTranscript
                  pool={transcriptPool}
                  sessionId={session.id}
                  onMouseDown={focusPane}
                >
                  <SessionReferenceSourceContext.Provider
                    value={
                      !agent && !remote && !session.inboxAsk ? session.id : null
                    }
                  >
                  <ArtifactSourceContext.Provider value={artifactSource}>
                    <AgentTranscript
                      blocks={
                        agent && !irgatTranscript.viewingOlderPage
                          ? irgatPendingTranscriptBlocks(
                              session,
                              irgatTranscript.blocks,
                            )
                          : irgatTranscript.blocks
                      }
                      historicalBlockIds={irgatTranscript.historicalBlockIds}
                      initialTurns={agent ? IRGAT_PAGE_TURNS : undefined}
                      pageSize={agent ? IRGAT_PAGE_TURNS : undefined}
                      hasEarlier={irgatTranscript.hasEarlier}
                      loadEarlierOnScroll={!!agent}
                      onLoadEarlier={
                        agent ? irgatTranscript.loadEarlier : undefined
                      }
                      onReturnToLatest={
                        irgatTranscript.viewingOlderPage
                          ? irgatTranscript.latest
                          : undefined
                      }
                      busy={!!session.busy && !irgatTranscript.viewingOlderPage}
                      visible={visible}
                      cwd={workCwd}
                      agentName={agent?.name}
                      cardIrgatId={irgat?.id}
                      cardSessionId={session.id}
                      onCardReply={
                        irgat ? (text) => onSubmit(session.id, text, []) : undefined
                      }
                      onOpenArtifact={
                        onOpenArtifact
                          ? (id) => onOpenArtifact(session.id, id)
                          : undefined
                      }
                      agentMascot={agent}
                      bottomAligned={!!agent}
                      inlineWork={!!agent}
                      messageDeliveries={agent ? messageDeliveries : undefined}
                      onRetryMessage={
                        agent ? () => onResumeQueue(session.id) : undefined
                      }
                      onShowWork={
                        agent && onShowIrgatActivity
                          ? (turnId, blocks) =>
                              onShowIrgatActivity(session.id, turnId, blocks)
                          : undefined
                      }
                      activeWorkTurnId={irgatActivityTurnId}
                      onOpenSession={
                        agent && onOpenIrgatSession
                          ? (turnId, blocks, launchedId) =>
                              onOpenIrgatSession(
                                session.id,
                                turnId,
                                blocks,
                                launchedId,
                              )
                          : undefined
                      }
                      launchedSessions={irgatLaunchedSessions}
                      openSessionId={openIrgatSessionId}
                      // A Irgat's turn keeps copy, save as note and the time.
                      daySeparators={!!agent}
                      hideTurnMetrics={!!agent}
                      harness={session.harness}
                      model={session.model}
                      modelSettings={session.modelSettings}
                      pendingQuestion={!!session.pendingQuestion}
                      awaitingAnswer={
                        !!session.pendingQuestion &&
                        session.pendingQuestion.autoResolveAt == null
                      }
                      backgroundTasks={session.backgroundTasks}
                      onApproval={session.worktreeRemoved ? undefined : approve}
                      onAddToChat={addSelectionToChat}
                      onSaveNote={notesEnabled ? saveNote : undefined}
                      onSendDraft={
                        draftBlock
                          ? (block) =>
                              onSubmit(
                                session.id,
                                block.text,
                                block.attachments ?? [],
                                {
                                  draftBlockId: block.id,
                                  ...(block.appRequestId
                                    ? { appRequestId: block.appRequestId }
                                    : {}),
                                },
                              )
                          : undefined
                      }
                      onRemoveDraft={
                        draftBlock
                          ? (block) => onRemoveDraft(session.id, block.id)
                          : undefined
                      }
                      onSaveSelectionNote={
                        notesEnabled ? saveSelectionNote : undefined
                      }
                      reviewLabel={session.inboxAsk ? undefined : title}
                      onOpenFile={onOpenFile}
                      onOpenDiff={onOpenDiff}
                      onOpenPlan={openPlan}
                      onBuildPlan={
                        session.worktreeRemoved ? undefined : buildPlan
                      }
                      planBuildTargets={!remote}
                      onSecondOpinion={
                        !agent &&
                        !session.inboxAsk &&
                        !session.worktreeRemoved &&
                        onSecondOpinion
                          ? (target, turn) =>
                              onSecondOpinion(session.id, target, turn)
                          : undefined
                      }
                      onHandoff={
                        !agent &&
                        !session.inboxAsk &&
                        !session.worktreeRemoved &&
                        onHandoff
                          ? (target, turn) => onHandoff(session.id, target, turn)
                          : undefined
                      }
                      onFork={
                        onFork && canForkSession(session)
                          ? (turn) => onFork(session.id, turn)
                          : undefined
                      }
                      onJumpToBottomChange={jumpVisibility.setVisible}
                      onJumpToBottomReady={onJumpToBottomReady}
                      onRevealReady={onRevealReady}
                      onNavigateReady={onNavigateReady}
                      onScrollerChange={setTranscriptScroller}
                      editingLastTurn={editingLastTurn}
                      onEditLastTurn={
                        editLastTurnSupported && !irgatTranscript.viewingOlderPage
                          ? () => {
                              onFocus(session.id);
                              recallLastTurnRef.current?.();
                            }
                          : undefined
                      }
                      latestTurnAccessory={
                        reviewHidden || agent ? undefined : (
                          <SessionReview
                            sessionId={session.id}
                            editedPaths={editedPaths}
                            cwd={workCwd}
                            enabled={visible}
                            busy={!!session.busy}
                            undoLocked={
                              reviewUndoLocked ||
                              orchestrationRuns.some(
                                (run) =>
                                  (run.status === "active" ||
                                    run.status === "paused") &&
                                  (run.leadId === session.id ||
                                    run.tasks.some(
                                      (task) => task.sessionId === session.id,
                                    )),
                              )
                            }
                            onOpenDiff={onOpenDiff}
                            onCommit={onCommitChanges}
                          />
                        )
                      }
                    />
                  </ArtifactSourceContext.Provider>
                  </SessionReferenceSourceContext.Provider>
                </PooledTranscript>
                {!session.inboxAsk ? (
                  <TranscriptFind
                    blocks={session.blocks}
                    visible={visible}
                    focused={focused}
                    onNavigate={navigateBlock}
                    onSearch={irgatTranscript.search}
                    side={
                      session.linkedWorkItemUpdateCard &&
                      session.linkedWorkItemUpdateCard.status !== "loading"
                        ? "left"
                        : "right"
                    }
                  />
                ) : null}
                {/* One mark per message would crowd a Irgat's endless chat. */}
                {agent ? null : (
                  <PromptOutline
                    blocks={session.blocks}
                    scope={transcriptScope}
                    scroller={transcriptScroller}
                    visible={visible}
                    revealBlock={revealBlock}
                  />
                )}
                <TranscriptJumpToBottom
                  visibility={jumpVisibility}
                  onJump={() => {
                    if (irgatTranscript.viewingOlderPage) {
                      irgatTranscript.latest();
                      requestAnimationFrame(() => jumpToBottomRef.current?.());
                    } else jumpToBottomRef.current?.();
                  }}
                />
              </>
            )}
          </div>
          {dockComposer ? (
            <div
              ref={composerDockMotion.dockedRef}
              data-session-composer
              inert={btw.open}
              className="mx-auto w-full max-w-4xl shrink-0"
            >
              {agent ? (
                <>
                  <MessageQueue
                    messages={visibleIrgatCompletionMessages(session)}
                    status={session.queueStatus}
                    sendingId={session.sendingQueuedMessageId}
                    onDelete={(messageId) =>
                      onDeleteQueuedMessage(session.id, messageId)
                    }
                    onResume={() => onResumeQueue(session.id)}
                    variant="messages"
                  />
                  {question ? (
                    <QuestionForm
                      key={`${question.requestId}:${question.questions.map((entry) => entry.id).join(":")}`}
                      prompt={question}
                      onReply={replyQuestion}
                      onInteraction={(id) =>
                        onQuestionInteraction?.(session.id, id)
                      }
                    />
                  ) : null}
                  {session.usageLimit ? (
                    <IrgatUsageLimitNotice
                      session={session}
                      onModelChange={(harness, model) =>
                        onModelChange(session.id, harness, model)
                      }
                      onAccountChange={
                        onUsageLimitAccountChange
                          ? (accountId) =>
                              onUsageLimitAccountChange(session.id, accountId)
                          : undefined
                      }
                      onResume={() => onUsageLimitResume(session.id)}
                      onResumeAtReset={(enabled) =>
                        onUsageLimitResumeAtReset(session.id, enabled)
                      }
                    />
                  ) : remote ? null : (
                    <SessionProviderHold
                      harness={session.harness}
                      providerAccountId={session.providerAccountId}
                      cwd={session.cwd}
                      queuedCount={session.queuedMessages?.length}
                      queueOverride={session.queueHoldOverride}
                      variant="irgat"
                    />
                  )}
                  {interruptionBanner("irgat")}
                  {reviewTray}
                  {showNamePrompt ? (
                    <ChatNamePrompt
                      // The composer below is keyed by the bare session id.
                      key={`name:${session.id}`}
                      suggestion={suggestChatName(session.blocks)}
                      generate={
                        remote
                          ? undefined
                          : () =>
                              generateHarnessTitle(session.harness, {
                                sessionId: session.id,
                                cwd: session.cwd,
                                message: userTurnTexts(session.blocks)
                                  .slice(0, 2)
                                  .join("\n\n"),
                                providerAccountId: session.providerAccountId,
                              }).then((generated) => generated?.title ?? null)
                      }
                      onSave={(name) => {
                        closeNamePrompt();
                        onRenameChat?.(session.id, name);
                      }}
                      onDismiss={() => {
                        closeNamePrompt();
                        dismissChatNamePrompt(session.id);
                      }}
                    />
                  ) : null}
                  <IrgatComposer
                    key={session.id}
                    sessionId={session.id}
                    computerUse={!remote}
                    onStop={() => onStop(session.id)}
                    name={agent.name}
                    live
                    enabled={visible}
                    hotkeys={focused && !btw.open}
                    busy={session.busy}
                    voiceReply={voiceReply}
                    voiceAsk={voiceAsk}
                    quoteRequest={quoteRequest}
                    onQuoteRequestConsumed={acknowledgeQuote}
                    onDraftChange={(text) => {
                      draftRef.current = text;
                    }}
                    focusToken={
                      focused && composerFocused
                        ? composerFocusToken
                        : undefined
                    }
                    onFocus={() => onFocus(session.id)}
                    onSubmit={(text, attachments, meta) =>
                      meta?.readAloud
                        ? onSubmit(session.id, text, attachments, {
                            readAloud: true,
                          })
                        : onSubmit(session.id, text, attachments)
                    }
                    // The plan's usage, as the session footer shows it,
                    // which a Irgat in full view covers. Its account moves
                    // with the usage-limit notice, not here. The ADHD switch
                    // sits in the status bar below, as in every other view.
                    controls={
                      <>
                        <UsageChips
                          providers={irgatUsageProviders(session.harness)}
                          session={{
                            id: session.id,
                            harness: session.harness,
                            model: session.model,
                            providerAccountId: session.providerAccountId,
                          }}
                          project={session.cwd}
                          accountPicker={false}
                          variant="composer"
                        />
                        {/* The same mode as Settings > Permissions on the
                            Irgat's page, here so a chat that keeps asking can
                            be switched without leaving it. */}
                        {session.harness !== "fx" ? (
                          <AccessPicker
                            value={session.runtimeMode}
                            harness={session.harness}
                            busy={session.busy}
                            variant="plain"
                            onChange={(mode) =>
                              onRuntimeModeChange(session.id, mode)
                            }
                          />
                        ) : null}
                        <ModelPicker
                          harness={session.harness}
                          model={session.model}
                          values={session.modelSettings}
                          allowedHarnesses={allowedModelHarnesses}
                          project={workCwd}
                          hideSettings
                          hotkeys={focused && !btw.open}
                          variant="text"
                          onChange={(harness, model) =>
                            onModelChange(session.id, harness, model)
                          }
                          onSettingsChange={(settings) =>
                            onModelSettingsChange(session.id, settings)
                          }
                        />
                        <ModelControlPills
                          harness={session.harness}
                          model={session.model}
                          values={session.modelSettings}
                          variant="text"
                          onSettingsChange={(settings) =>
                            onModelSettingsChange(session.id, settings)
                          }
                        />
                        {/* A Irgat is one long conversation; this is how full
                            its current thread is. It rotates threads itself,
                            so there is nothing to compact here. */}
                        <div className="grid size-6.5 place-items-center rounded-md transition-colors hover:bg-content/8">
                          <ContextMeter usage={session.context} empty={isEmpty} />
                        </div>
                      </>
                    }
                  />
                </>
              ) : (
                <>
                  {!session.inboxAsk && !session.ephemeral ? (
                    <GoalLine sessionId={session.id} />
                  ) : null}
                  {!session.inboxAsk && !session.ephemeral ? (
                    <AgentRunCard
                      session={session}
                      onStop={() => onStop(session.id)}
                      onApproval={(requestId, decision) =>
                        onApproval(session.id, requestId, decision)
                      }
                      onContinue={() => {
                        if (interruption && onResumeInterrupted) {
                          onResumeInterrupted(session.id);
                        } else onSubmit(session.id, CONTINUE_PROMPT, []);
                      }}
                      onOpenRun={(turnId) => navigateBlockRef.current?.(turnId)}
                    />
                  ) : null}
                  {!remote && !session.inboxAsk ? (
                    <PendingSessionMessages sessionId={session.id} />
                  ) : null}
                  {!session.inboxAsk &&
                  !session.ephemeral &&
                  !managed &&
                  dockComposer ? (
                    <div className="flex flex-wrap items-center">
                      {!remote ? (
                        <CompletionGateBar
                          sessionId={session.id}
                          cwd={session.cwd}
                        />
                      ) : null}
                      <AutoReviewBar
                        sessionId={session.id}
                        cwd={session.cwd}
                        inline={!remote}
                      />
                    </div>
                  ) : null}
                  {composer}
                </>
              )}
            </div>
          ) : null}
          <BtwSheet
            btw={btw}
            cwd={workCwd}
            visible={visible}
            origin={() =>
              composerDockMotion.dockedRef.current?.querySelector<HTMLElement>(
                "[data-composer-box]",
              ) ?? null
            }
            onSaveNote={notesEnabled ? saveNote : undefined}
            onOpenFile={onOpenFile}
            onOpenDiff={onOpenDiff}
          />
        </div>
      </div>
    </div>
  );
});

/** The providers whose plan usage a Irgat on `harness` shows by its composer. */
function irgatUsageProviders(harness: HarnessId): RateLimitProvider[] {
  return harness === "claude" ||
    harness === "codex" ||
    harness === "opencode" ||
    harness === "devin" ||
    harness === "antigravity"
    ? [harness]
    : [];
}
