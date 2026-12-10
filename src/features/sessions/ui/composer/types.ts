import type { ReactNode } from "react";
import type { InboxComposerCard } from "../../../inbox/model/githubTasks";
import type { NoteComposerCard } from "../../../notes";
import type { RecentProject } from "../../../projects/model/recents";
import type { Worktree } from "../../../source-control/model/worktrees";
import type { VoiceAsk } from "../../../voice/model/voiceAsk";
import type { Reply } from "../../../voice/model/spokenReply";
import type { ContextUsage } from "../../model/contextUsage";
import type { LastTurnRecall } from "../../model/editLastTurn";
import type { HandoffComposerCard } from "../../model/handoff";
import type { QuoteRequest } from "../../model/quoteDraft";
import type {
  Attachment,
  ComposerTurnOptions,
  HarnessId,
  MessageQueueStatus,
  QueuedMessage,
  RuntimeMode,
  UsageLimit,
  WorkspaceMode,
} from "../../model/session";
import type { SessionFolderTarget } from "../../model/sessionFolders";
import type {
  UserQuestionPrompt,
  UserQuestionReply,
} from "../../model/userQuestion";

export type ComposerProps = {
  enabled?: boolean;
  focused: boolean;
  /** Bump to force a refocus even when `focused` was already true (e.g. window regains OS focus). */
  focusToken?: number;
  shell?: boolean;
  compact?: boolean;
  placeholder?: string;
  inputAriaLabel?: string;
  disabled?: boolean;
  allowedModelHarnesses?: readonly HarnessId[];
  harness: HarnessId;
  model: string;
  modelSettings?: Record<string, string>;
  runtimeMode: RuntimeMode;
  cwd?: string;
  executionCwd: string;
  sessionId?: string;
  /** Offers a Live voice call with this session's agent. */
  live?: boolean;
  branch?: string;
  recents?: RecentProject[];
  hideProjectPicker?: boolean;
  hideBranchPicker?: boolean;
  hideTopBar?: boolean;
  /** Keeps local file mentions, skills, and app modes off for host sessions. */
  remoteSession?: boolean;
  remoteFeatures?: { attachments: boolean; plan: boolean; draft: boolean };
  context?: ContextUsage;
  compactSupported?: boolean;
  quoteRequest?: QuoteRequest;
  initialDraft?: string;
  draftResetToken?: number;
  inboxCard?: InboxComposerCard;
  noteCard?: NoteComposerCard;
  handoffCard?: HandoffComposerCard;
  question?: UserQuestionPrompt;
  busy?: boolean;
  /** The agent's last finished reply, which voice mode reads aloud. */
  voiceReply?: Reply | null;
  /** What the agent waits on the user for, asked out loud in voice mode. */
  voiceAsk?: VoiceAsk | null;
  /** Allow typed text to replace Stop with Send while a turn is running. */
  allowBusySubmit?: boolean;
  editLastTurnSupported?: boolean;
  lastTurnRecall?: LastTurnRecall | null;
  queuedMessages?: QueuedMessage[];
  queueStatus?: MessageQueueStatus;
  /** The queued row being delivered right now; locked until it settles. */
  sendingQueuedMessageId?: string;
  usageLimit?: UsageLimit;
  /** Account the session runs on, for the provider's quota-hold banner. */
  providerAccountId?: string;
  modelLeading?: ReactNode;
  /** Hide the quota-hold banner, e.g. for remote host sessions. */
  hideQuotaHold?: boolean;
  /** The quota hold this queue was told to run anyway past. */
  queueHoldOverride?: number;
  /** Send queued prompts now although their provider is on quota hold. */
  onRunQueueAnyway?: () => void;
  hotkeys?: boolean;
  onFocus: () => void;
  onCwdChange: (cwd: string) => void;
  onBranchChange?: () => void;
  onWorktreeChange?: (tree: Worktree) => Promise<void>;
  draftWorkspace?: boolean;
  workspaceMode?: WorkspaceMode;
  worktreeBase?: string;
  onWorkspaceModeChange?: (mode: WorkspaceMode, base?: string) => void;
  onWorktreeBaseChange?: (base: string) => void;
  worktreeRemoved?: boolean;
  onManageWorktrees?: () => void;
  onNewTerminal?: () => void;
  onModelChange: (harness: HarnessId, model: string) => void;
  onModelSettingsChange?: (settings: Record<string, string>) => void;
  onRuntimeModeChange: (mode: RuntimeMode) => void;
  onQuoteRequestConsumed?: (id: number) => void;
  onInboxCardDismiss?: () => void;
  onNoteCardDismiss?: () => void;
  onHandoffCardDismiss?: () => void;
  onQuestionReply?: (requestId: number, reply: UserQuestionReply) => void;
  onQuestionInteraction?: (requestId: number) => void;
  onSubmit: (
    text: string,
    attachments: Attachment[],
    options?: ComposerTurnOptions,
  ) => boolean | void;
  /** `draft` opens the side question with the text unsent, for a typed `/btw `. */
  onBtwCommand?: (
    text: string,
    options?: { draft?: boolean },
  ) => boolean | void;
  canSaveDraft?: boolean;
  onSaveDraft?: (text: string, attachments: Attachment[]) => boolean | void;
  onStop?: () => void;
  onCompactContext?: () => boolean;
  onPlaceInFolder?: (target: SessionFolderTarget) => void;
  onDeleteQueuedMessage?: (messageId: string) => void;
  onEditQueuedMessage?: (messageId: string, text: string) => void;
  onQueuedMessageEditingChange?: (messageId?: string) => void;
  onSteerQueuedMessage?: (messageId: string) => void;
  onResumeQueue?: () => void;
  onUsageLimitResume?: () => void;
  onUsageLimitResumeAtReset?: (enabled: boolean) => void;
  onUsageLimitDismiss?: () => void;
  /** What got done and what is left, shown under the usage limit notice. */
  usageLimitDetails?: ReactNode;
  /** First message of a new chat: suggest how to run it from what is typed. */
  suggestArrangement?: boolean;
  onOpenFile?: (path: string) => void;
  onDraftChange?: (text: string) => void;
  onRecallLastTurnReady?: (recall: () => void) => void;
  onEditingLastTurnChange?: (editing: boolean) => void;
  children?: ReactNode;
};
