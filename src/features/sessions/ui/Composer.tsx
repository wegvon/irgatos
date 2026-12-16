import { X } from "../../../shared/ui/icons";
import {
  differsFromCurrent,
  recommendArrangement,
  type Arrangement,
} from "../../goals/model/arrangement";
import { ArrangementHint } from "../../goals/ui/ArrangementHint";
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent,
  type KeyboardEvent,
} from "react";
import {
  mergeAttachments,
  pickAttachments,
  pickFolderAttachments,
  revokeAttachment,
} from "../model/attachments";
import { resizeComposer } from "../model/composerResize";
import { setComposerHasAttachments } from "../model/draftCache";
import { useFileDrop } from "../hooks/useFileDrop";
import {
  peekProjectFiles,
  recentOpenedFiles,
} from "../../files/model/fileIndex";
import {
  mentionLabel,
  mentionTokenAt,
  rankMentionFiles,
  replaceMentionToken,
  type MentionIndex,
  type MentionToken,
} from "../../files/model/fileMentions";
import type { ProjectFile } from "../../../platform/tauri/fs";
import { composeInboxMessage } from "../../inbox/model/githubTasks";
import { looksLikeProject } from "../../projects/model/recents";
import type { Attachment } from "../model/session";
import { harnessSupportsAttachments } from "../model/session";
import { isImeComposition } from "../../../shared/lib/keyboard";
import {
  createBlankSkill,
  rankSkills,
  hasNativeCommands,
  isNativeCommandPrompt,
  replaceSlashToken,
  slashTokenAt,
  type Skill,
  type SlashToken,
} from "../../skills/model/skills";
import { AccessPicker } from "./AccessPicker";
import { ComposerRunner } from "./ComposerRunner";
import { AttachmentChip } from "./AttachmentChip";
import { isWorkspaceModeShortcut } from "../../workspace/ui/WorkspacePicker";
import { FileMentionPicker } from "./FileMentionPicker";
import { AppWindowPicker, SharedAppWindow } from "./AppWindowPicker";
import { useAppWindows } from "../hooks/useAppWindows";
import {
  appWindowToken,
  appWindowTokens,
  withAppWindow,
  type AppWindow,
} from "../model/appWindows";
import {
  SessionReferencePicker,
  type SessionReferencePickerHandle,
} from "./SessionReferencePicker";
import { SessionReferenceTray } from "./SessionReferenceTray";
import {
  useSessionReferenceCandidates,
  useSessionReferencePlans,
} from "../hooks/useSessionReferences";
import {
  isSessionMentionPath,
  removeSessionReferenceToken,
  SESSION_MENTION_PREFIX,
  SESSION_PATH_PREFIX,
  sessionReferenceTokens,
} from "../model/sessionReferences";
import { requestOpenReferencedSession } from "../model/sessionReferenceEvents";
import { McpServerPicker } from "./McpServerPicker";
import { InboxMiniCard } from "../../inbox/ui/InboxMiniCard";
import { NoteMiniCard } from "../../notes/ui/NoteMiniCard";
import { HandoffMiniCard } from "./HandoffMiniCard";
import { ModelControlPills, ModelPicker } from "./ModelPicker";
import { QuestionForm } from "./QuestionForm";
import { MessageQueue } from "./MessageQueue";
import { SkillPicker } from "../../skills/ui/SkillPicker";
import { projectKey } from "../../../shared/lib/paths";
import { consumeQuoteRequest } from "../model/quoteDraft";
import { useTabGroupLogos } from "../../projects/hooks/useTabGroupLogos";
import {
  loadModelControls,
  loadNotesEnabled,
  subscribeModelControls,
  subscribeNotesEnabled,
} from "../../settings/model/settings";
import { isNoteMentionPath, rankNoteFiles } from "../../notes";
import { resolveTabGroupLogo } from "../../workspace/model/tabGroups";
import { useComposerSkills } from "./useComposerSkills";
import { ComposerAction } from "./composer/ComposerAction";
import { ComposerHighlight } from "./composer/ComposerHighlight";
import {
  COMPOSER_MODE_COMMAND,
  ComposerModePills,
  ComposerPlusMenu,
  type ComposerMode,
  type ComposerModes,
} from "./composer/ComposerPlusMenu";
import { ComposerTopBar } from "./composer/ComposerTopBar";
import { handleComposerPaste } from "./composer/composerPaste";
import {
  SESSION_PICKER_PATH,
  sessionMentionEntries,
} from "./composer/sessionMentionEntries";
import { composerSlashItems } from "./composer/slashItems";
import type { ComposerProps } from "./composer/types";
import { useComposerAutofocus } from "./composer/useComposerAutofocus";
import { useComposerMcp } from "./composer/useComposerMcp";
import { useComposerRunnerState } from "./composer/useComposerRunnerState";
import { useDraftWorkspace } from "./composer/useDraftWorkspace";
import { useMentionSources } from "./composer/useMentionSources";
import { useSessionInsertEvents } from "./composer/useSessionInsertEvents";

import { UsageLimitNotice } from "./UsageLimitNotice";
import { SessionProviderHold } from "../../quotas/ui/ProviderHoldBanner";
import { QueuedHoldNotice } from "../../quotas/ui/HeldWorkNotice";
import { consumePlanCommand, PLAN_COMMAND } from "../model/plan";
import {
  consumeOperatorCommand,
  OPERATOR_COMMAND,
} from "../model/operatorCommand";
import {
  consumeOrchestratorCommand,
  ORCHESTRATOR_COMMAND,
} from "../model/orchestratorCommand";
import { consumeDraftCommand, DRAFT_COMMAND } from "../model/draftCommand";
import { leadingModeCommand, MODE_COMMAND_INDENT } from "./modeCommands";
import { BTW_COMMAND, consumeBtwCommand, consumeBtwPrefix } from "../model/btw";
import { isCompactCommand } from "../model/compact";
import {
  consumeSessionFolderCommand,
  isSessionFolderCommand,
  runsSessionFolderCommandOnSpace,
  SESSION_FOLDER_COMMAND,
} from "../model/sessionFolderCommand";
import {
  loadSessionFolders,
  type SessionFolder,
} from "../model/sessionFolders";
import { SessionFolderPicker } from "./SessionFolderPicker";
import { MCP_COMMAND, isMcpCommand } from "../model/mcpCommand";
import { mcpContextText, taggedMcpServers } from "../model/mcpPicker";
import { useNextPrompt } from "../model/nextPrompt";
import { useComposerAutocorrect } from "../../settings/model/displayPrefs";
import { useComposerVoice } from "../../voice/hooks/useComposerVoice";
import {
  ComposerVoiceButtons,
  ComposerVoiceStatus,
} from "../../voice/ui/ComposerVoiceControls";
import {
  LiveVoiceButton,
  LiveVoicePill,
} from "../../voice/live/ui/LiveVoiceControls";

export { ComposerAction };
export type { ComposerProps };

type Props = ComposerProps;

export function Composer({
  enabled = true,
  focused,
  focusToken,
  hotkeys = false,
  shell = false,
  compact = false,
  placeholder,
  inputAriaLabel,
  disabled = false,
  harness,
  model,
  allowedModelHarnesses,
  modelSettings = {},
  runtimeMode,
  cwd = "~",
  executionCwd,
  sessionId,
  live = false,
  branch,
  recents = [],
  hideProjectPicker = false,
  hideBranchPicker = false,
  hideTopBar = false,
  remoteSession = false,
  remoteFeatures,
  context,
  compactSupported = false,
  quoteRequest,
  initialDraft,
  draftResetToken,
  inboxCard,
  noteCard,
  handoffCard,
  question,
  busy = false,
  voiceReply = null,
  voiceAsk = null,
  allowBusySubmit = true,
  editLastTurnSupported = false,
  lastTurnRecall = null,
  queuedMessages = [],
  sendingQueuedMessageId,
  queueStatus,
  usageLimit,
  providerAccountId,
  modelLeading,
  hideQuotaHold = false,
  queueHoldOverride,
  onRunQueueAnyway,
  onFocus,
  onCwdChange,
  onBranchChange,
  onWorktreeChange,
  draftWorkspace = false,
  workspaceMode,
  worktreeBase,
  onWorkspaceModeChange,
  onWorktreeBaseChange,
  worktreeRemoved = false,
  onManageWorktrees,
  onNewTerminal,
  onModelChange,
  onModelSettingsChange,
  onRuntimeModeChange,
  onQuoteRequestConsumed,
  onInboxCardDismiss,
  onBtwCommand,
  onNoteCardDismiss,
  onHandoffCardDismiss,
  onQuestionReply,
  onQuestionInteraction,
  onSubmit,
  canSaveDraft = false,
  onSaveDraft,
  onStop,
  onCompactContext,
  onPlaceInFolder,
  onDeleteQueuedMessage,
  onEditQueuedMessage,
  onQueuedMessageEditingChange,
  onSteerQueuedMessage,
  onResumeQueue,
  onUsageLimitResume,
  onUsageLimitResumeAtReset,
  onUsageLimitDismiss,
  usageLimitDetails,
  suggestArrangement = false,
  onOpenFile,
  onDraftChange,
  onRecallLastTurnReady,
  onEditingLastTurnChange,
  children,
}: Props) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const highlightRef = useRef<HTMLDivElement>(null);
  const attachmentsRef = useRef<Attachment[]>([]);
  const borrowedAttachmentIdsRef = useRef(new Set<string>());
  const attachmentLifecycleRef = useRef(0);
  const consumedQuoteId = useRef<number | null>(null);
  const draftRevisionRef = useRef(0);
  const draftResetTokenRef = useRef(draftResetToken);
  /** Bumped when the draft is cleared, so a late file read cannot land on the next one. */
  const pasteGenerationRef = useRef(0);
  /** Pasted and dropped files still reading when Send is pressed. */
  const pasteFlightRef = useRef<Promise<void> | null>(null);
  const submitLockRef = useRef(false);
  const positionedInitialDraft = useRef(false);
  const slashRef = useRef<SlashToken | null>(null);
  const mentionRef = useRef<MentionToken | null>(null);
  const [draft, setDraft] = useState(initialDraft ?? "");
  // React rewrites a textarea's text node whenever defaultValue changes, and
  // WebKit then resets the field, committing any IME composition. Parents
  // re-render with the latest draft (remote sessions on every poll), so keep
  // the mount-time value; the effect below applies later changes.
  const [mountDraft] = useState(initialDraft);
  const resolvedWorktreeBase = useDraftWorkspace({
    executionCwd,
    draftWorkspace,
    active: enabled && !busy,
    branch,
    workspaceMode,
    worktreeBase,
    onWorkspaceModeChange,
    onWorktreeBaseChange,
  });
  const [hasValue, setHasValue] = useState(
    () =>
      (initialDraft ?? "").trim().length > 0 ||
      !!inboxCard ||
      !!noteCard ||
      !!handoffCard,
  );
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [plusOpen, setPlusOpen] = useState(false);
  const [planSelected, setPlanSelected] = useState(false);
  const [operatorSelected, setOperatorSelected] = useState(false);
  const [orchestrationSelected, setOrchestrationSelected] = useState(false);
  const [draftSelected, setDraftSelected] = useState(false);
  const [slash, setSlash] = useState<SlashToken | null>(null);
  const [skillActive, setSkillActive] = useState(0);
  const [creatingSkill, setCreatingSkill] = useState(false);
  const [sessionFolderOpen, setSessionFolderOpen] = useState(false);
  const [sessionFolders, setSessionFolders] = useState<SessionFolder[]>([]);
  const [sessionFolderSelected, setSessionFolderSelected] = useState(false);
  const mcp = useComposerMcp({
    field: ref,
    executionCwd,
    harness,
    sessionId,
    onTagInserted: (next) => {
      draftRevisionRef.current += 1;
      setDraft(next);
      syncHasValue(next, attachmentsRef.current);
      setMention(null);
    },
  });
  const {
    open: mcpPickerOpen,
    setOpen: setMcpPickerOpen,
    openPicker: openMcpPicker,
    selected: selectedMcp,
    setSelected: setSelectedMcp,
    insertAt: mcpInsertAt,
  } = mcp;
  const [createError, setCreateError] = useState<string | null>(null);
  const [createBusy, setCreateBusy] = useState(false);
  const remote = remoteSession;
  // Local indexes (files, skills) must never read a remote session's path.
  const localCwd = remote ? "" : executionCwd;
  const notesEnabled = useSyncExternalStore(
    subscribeNotesEnabled,
    loadNotesEnabled,
    () => true,
  );
  const modelControls = useSyncExternalStore(
    subscribeModelControls,
    loadModelControls,
    () => "menu" as const,
  );
  const controlsBeside = modelControls === "beside";
  const [mention, setMention] = useState<MentionToken | null>(null);
  const [mentionActive, setMentionActive] = useState(0);
  const [resendEdited, setResendEdited] = useState(false);
  const autocorrect = useComposerAutocorrect();
  const { runnerEnabled, runnerLive, setRunnerLive } =
    useComposerRunnerState(busy);
  const groupLogos = useTabGroupLogos();
  const projectLogoPath = resolveTabGroupLogo(projectKey(cwd), groupLogos);

  slashRef.current = slash;
  mentionRef.current = mention;

  attachmentsRef.current = attachments;

  const sessionMentionQuery =
    !remote && mention?.query.startsWith(SESSION_MENTION_PREFIX)
      ? mention.query.slice(SESSION_MENTION_PREFIX.length)
      : null;
  const mentionOpen =
    !remote &&
    mention !== null &&
    (looksLikeProject(cwd) || notesEnabled || !!sessionId);
  const { files, notes, mentionIndex } = useMentionSources({
    localCwd,
    mentionOpen,
    notesEnabled,
  });
  const appWindows = useAppWindows(
    sessionId,
    mentionOpen && sessionMentionQuery == null,
    mention?.query ?? "",
    !remote,
  );
  const appOptions = !remote && sessionId ? appWindows.windows : [];
  const navigationEmpty =
    draft.length === 0 &&
    attachments.length === 0 &&
    !inboxCard &&
    !noteCard &&
    !handoffCard;
  const skillPickerOpen = creatingSkill || slash !== null;
  const pickerOpen = skillPickerOpen || sessionFolderOpen || mcpPickerOpen;
  const skillCatalog = useComposerSkills({
    harness,
    executionCwd: localCwd,
    sessionId,
    pickerOpen: pickerOpen && !remote,
  });
  const skills = skillCatalog.skills;
  const slashItems = useMemo(
    () =>
      composerSlashItems({
        harness,
        skills,
        remote,
        remotePlan: !!remoteFeatures?.plan,
        hideTopBar,
        canDraft: canSaveDraft && !!onSaveDraft,
      }),
    [
      harness,
      skills,
      remote,
      remoteFeatures?.plan,
      hideTopBar,
      canSaveDraft,
      onSaveDraft,
    ],
  );
  const skillLimit = hasNativeCommands(harness)
    ? Number.POSITIVE_INFINITY
    : undefined;
  const rankedSkills = rankSkills(slashItems, slash?.query ?? "", skillLimit);
  const attachmentsSupported =
    (!remote || !!remoteFeatures?.attachments) &&
    harnessSupportsAttachments(harness);
  const skillNames = useMemo(
    () => new Set(slashItems.map((skill) => skill.invocation)),
    [slashItems],
  );
  const leadingMode = leadingModeCommand(draft, skillNames);
  const modeIndent = leadingMode ? MODE_COMMAND_INDENT : undefined;
  useLayoutEffect(() => {
    // The indent can rewrap the first line after the input already resized.
    if (ref.current) resizeComposer(ref.current);
  }, [modeIndent]);
  const mentionIndexRef = useRef<MentionIndex>(mentionIndex);
  mentionIndexRef.current = mentionIndex;
  const { candidates: sessionCandidates } = useSessionReferenceCandidates(
    mentionOpen && sessionMentionQuery == null && !!sessionId,
    sessionId,
  );
  const sessionPickerRef = useRef<SessionReferencePickerHandle>(null);
  const { plans: sessionReferencePlans, loading: sessionReferencesLoading } =
    useSessionReferencePlans(
      draft,
      { sessionId, harness, cwd: executionCwd },
      !remote,
    );
  const rankedFiles = useMemo(() => {
    if (!mentionOpen || sessionMentionQuery != null) return [];
    // `@app/` naming an open window lists windows only; a project's own
    // `app/` folder still ranks when no window matches.
    if (
      sessionId &&
      !remote &&
      mention?.query.startsWith("app/") &&
      appOptions.length
    )
      return [];
    const fileHits = looksLikeProject(executionCwd)
      ? rankMentionFiles(
          files,
          mention?.query ?? "",
          recentOpenedFiles(executionCwd),
        )
      : [];
    const noteHits = notesEnabled
      ? rankNoteFiles(notes, mention?.query ?? "")
      : [];
    const seen = new Set(noteHits.map((file) => file.path));
    return [
      ...sessionMentionEntries(
        sessionId ? sessionCandidates : [],
        mention?.query ?? "",
      ),
      ...noteHits,
      ...fileHits.filter((file) => !seen.has(file.path)),
    ];
  }, [
    executionCwd,
    files,
    mention?.query,
    mentionOpen,
    notes,
    notesEnabled,
    sessionCandidates,
    remote,
    appOptions.length,
    sessionId,
    sessionMentionQuery,
  ]);

  const syncHasValue = useCallback(
    (text: string, files: Attachment[]) => {
      setHasValue(
        text.trim().length > 0 ||
          files.length > 0 ||
          !!inboxCard ||
          !!noteCard ||
          !!handoffCard,
      );
    },
    [inboxCard, noteCard, handoffCard],
  );

  /** Writes dictated text the way typing would, without an input event. */
  const writeDraft = useCallback(
    (text: string, selectionStart: number, selectionEnd = selectionStart) => {
      const el = ref.current;
      if (!el) return;
      el.value = text;
      resizeComposer(el);
      el.setSelectionRange(selectionStart, selectionEnd);
      draftRevisionRef.current += 1;
      setDraft(text);
      onDraftChange?.(text);
      syncHasValue(text, attachmentsRef.current);
    },
    [onDraftChange, syncHasValue],
  );
  const voice = useComposerVoice({
    field: ref,
    enabled: enabled && !disabled && !worktreeRemoved,
    hotkeys,
    busy,
    draftEmpty: !draft.trim() && attachments.length === 0,
    reply: voiceReply,
    ask: voiceAsk,
    write: writeDraft,
    submit: (text) => submit(text),
    onBegin: () => {
      setSlash(null);
      setMention(null);
    },
    resetToken: draftResetToken,
  });
  const { dictation } = voice;
  const detachDictation = dictation.detach;

  // The message the user will likely type next, grey in the empty field.
  const nextPrompt = useNextPrompt({
    reply: voiceReply,
    sessionId,
    active: enabled && !disabled && !busy && !question && !worktreeRemoved,
  });
  const ghost =
    nextPrompt.suggestion &&
    !draft &&
    attachments.length === 0 &&
    !inboxCard &&
    !noteCard &&
    !handoffCard
      ? nextPrompt.suggestion
      : null;
  /** Tab puts the suggestion in as a draft to edit or send; it never sends. */
  const takeGhost = () => {
    if (!ghost) return;
    nextPrompt.dismiss();
    writeDraft(ghost, ghost.length);
    ref.current?.focus();
  };

  // A leading mode command in the text shows the same pill as picking the mode.
  const operatorActive =
    operatorSelected || leadingMode?.name === OPERATOR_COMMAND.name;
  const orchestrationActive =
    orchestrationSelected || leadingMode?.name === ORCHESTRATOR_COMMAND.name;
  const draftActive = draftSelected || leadingMode?.name === DRAFT_COMMAND.name;
  const planActive = planSelected || leadingMode?.name === PLAN_COMMAND.name;

  const [arrangementDismissed, setArrangementDismissed] = useState(false);
  const canWorktree =
    !remote && !!onWorkspaceModeChange && !!resolvedWorktreeBase;
  const deferredDraft = useDeferredValue(draft);
  const arrangement = useMemo(() => {
    if (!suggestArrangement || arrangementDismissed || busy) return undefined;
    if (draftActive || operatorActive || leadingMode) return undefined;
    const suggestion = recommendArrangement(deferredDraft, {
      canPlan: !remote || !!remoteFeatures?.plan,
      canOrchestrate: !remote && !hideTopBar,
      canWorktree,
    });
    return suggestion &&
      differsFromCurrent(suggestion, {
        mode: planActive
          ? "plan"
          : orchestrationActive
            ? "orchestrate"
            : "direct",
        worktree: workspaceMode === "worktree",
      })
      ? suggestion
      : undefined;
  }, [
    suggestArrangement,
    arrangementDismissed,
    busy,
    draftActive,
    operatorActive,
    leadingMode,
    deferredDraft,
    remote,
    remoteFeatures?.plan,
    hideTopBar,
    canWorktree,
    planActive,
    orchestrationActive,
    workspaceMode,
  ]);
  const applyArrangement = (next: Arrangement) => {
    setPlanSelected(next.mode === "plan");
    setOrchestrationSelected(next.mode === "orchestrate");
    setOperatorSelected(false);
    setDraftSelected(false);
    if (next.worktree && canWorktree && workspaceMode !== "worktree")
      onWorkspaceModeChange?.("worktree", resolvedWorktreeBase);
    ref.current?.focus();
  };

  /** Turning a mode off also drops its leading command from the text. */
  const clearLeadingMode = (name: string) => {
    const el = ref.current;
    if (!el || leadingModeCommand(el.value, skillNames)?.name !== name) return;
    const next = el.value.replace(/^\/[a-z]+\s?/, "");
    el.value = next;
    resizeComposer(el);
    el.setSelectionRange(0, 0);
    setDraft(next);
    onDraftChange?.(next);
    syncHasValue(next, attachmentsRef.current);
  };

  const modes: ComposerModes = {
    plan: planActive,
    operator: operatorActive,
    orchestrate: orchestrationActive,
    draft: draftActive,
  };
  const setModeSelected: Record<ComposerMode, (selected: boolean) => void> = {
    plan: setPlanSelected,
    operator: setOperatorSelected,
    orchestrate: setOrchestrationSelected,
    draft: setDraftSelected,
  };
  /** Picking a mode in the `+` menu turns the other modes off. */
  const toggleMode = (mode: ComposerMode) => {
    const active = modes[mode];
    for (const key of Object.keys(setModeSelected) as ComposerMode[])
      setModeSelected[key](key === mode && !active);
    if (active) clearLeadingMode(COMPOSER_MODE_COMMAND[mode]);
    setPlusOpen(false);
    ref.current?.focus();
  };
  const clearMode = (mode: ComposerMode) => {
    setModeSelected[mode](false);
    clearLeadingMode(COMPOSER_MODE_COMMAND[mode]);
    ref.current?.focus();
  };

  useEffect(() => {
    syncHasValue(ref.current?.value ?? "", attachmentsRef.current);
  }, [inboxCard, noteCard, handoffCard, syncHasValue]);

  const addAttachments = useCallback(
    (incoming: Attachment[]) => {
      if (!harnessSupportsAttachments(harness) || incoming.length === 0) return;
      const next = mergeAttachments(attachmentsRef.current, incoming);
      attachmentsRef.current = next;
      setAttachments(next);
      setPasteError(null);
      draftRevisionRef.current += 1;
      syncHasValue(ref.current?.value ?? "", next);
      ref.current?.focus();
    },
    [harness, syncHasValue],
  );
  // Native listener registration crosses several IPC hops. Keep changing
  // composer callbacks and capabilities out of its subscription dependencies.
  const fileDropStateRef = useRef({
    attachmentsSupported,
    remote,
    addAttachments,
  });
  fileDropStateRef.current = { attachmentsSupported, remote, addAttachments };

  const rememberAttachmentRead = useCallback((work: Promise<void>) => {
    const flight = work.then(
      () => undefined,
      () => undefined,
    );
    const previous = pasteFlightRef.current;
    const joined = previous ? previous.then(() => flight) : flight;
    pasteFlightRef.current = joined;
    void joined.finally(() => {
      if (pasteFlightRef.current === joined) pasteFlightRef.current = null;
    });
  }, []);

  const readDroppedAttachments = useCallback(
    (read: () => Promise<Attachment[]>) => {
      const generation = pasteGenerationRef.current;
      setPasteError(null);
      rememberAttachmentRead(
        read()
          .then((incoming) => {
            if (
              pasteGenerationRef.current !== generation ||
              !fileDropStateRef.current.attachmentsSupported
            ) {
              incoming.forEach(revokeAttachment);
              return;
            }
            if (incoming.length === 0) {
              setPasteError(
                "Nothing to attach from that drop — the file may have been moved, renamed, or deleted.",
              );
              return;
            }
            fileDropStateRef.current.addAttachments(incoming);
          })
          .catch((reason: unknown) => {
            if (pasteGenerationRef.current !== generation) return;
            setPasteError(
              reason instanceof Error ? reason.message : String(reason),
            );
          }),
      );
    },
    [rememberAttachmentRead],
  );

  const removeAttachment = useCallback(
    (id: string) => {
      const previous = attachmentsRef.current;
      const removed = previous.find((file) => file.id === id);
      if (removed && !borrowedAttachmentIdsRef.current.delete(removed.id)) {
        revokeAttachment(removed);
      }
      const next = previous.filter((file) => file.id !== id);
      attachmentsRef.current = next;
      draftRevisionRef.current += 1;
      setAttachments(next);
      setPasteError(null);
      syncHasValue(ref.current?.value ?? "", next);
      ref.current?.focus();
    },
    [syncHasValue],
  );
  useEffect(() => {
    attachmentLifecycleRef.current += 1;
    const lifecycle = attachmentLifecycleRef.current;
    return () => {
      queueMicrotask(() => {
        if (attachmentLifecycleRef.current !== lifecycle) return;
        pasteGenerationRef.current += 1;
        for (const file of attachmentsRef.current) {
          if (!borrowedAttachmentIdsRef.current.delete(file.id)) {
            revokeAttachment(file);
          }
        }
        attachmentsRef.current = [];
        borrowedAttachmentIdsRef.current.clear();
      });
    };
  }, []);

  useEffect(() => {
    if (harnessSupportsAttachments(harness)) return;
    const previous = attachmentsRef.current;
    if (previous.length === 0) return;
    for (const file of previous) {
      if (!borrowedAttachmentIdsRef.current.delete(file.id)) {
        revokeAttachment(file);
      }
    }
    attachmentsRef.current = [];
    setAttachments([]);
    syncHasValue(ref.current?.value ?? "", []);
  }, [harness, syncHasValue]);
  useEffect(() => {
    setSkillActive(0);
  }, [slash?.query, cwd]);

  useEffect(() => {
    setSessionFolderOpen(false);
    setSessionFolderSelected(false);
  }, [cwd]);

  useEffect(() => {
    setSkillActive((index) =>
      rankedSkills.length === 0 ? 0 : Math.min(index, rankedSkills.length - 1),
    );
  }, [rankedSkills.length]);

  useEffect(() => {
    setMentionActive(0);
  }, [mention?.query, cwd]);

  useEffect(() => {
    setMentionActive((index) =>
      rankedFiles.length + appOptions.length === 0
        ? 0
        : Math.min(index, rankedFiles.length + appOptions.length - 1),
    );
  }, [rankedFiles.length, appOptions.length]);

  useEffect(() => {
    const el = ref.current;
    if (!el || !initialDraft) return;
    if (el.value !== initialDraft) el.value = initialDraft;
    if (!positionedInitialDraft.current) {
      const end = el.value.length;
      el.setSelectionRange(end, end);
      positionedInitialDraft.current = true;
    }
    resizeComposer(el);
  }, [initialDraft]);

  // Drafts changed while hidden could not be measured. Inbox panes are portaled
  // into place by a parent effect that runs after this one, so the first pass
  // can still find no layout box; retry once the move has landed.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    resizeComposer(el);
    if (el.scrollHeight !== 0) return;
    const frame = requestAnimationFrame(() => {
      if (ref.current === el) resizeComposer(el);
    });
    return () => cancelAnimationFrame(frame);
  }, [enabled]);

  useEffect(() => {
    onDraftChange?.(draft);
  }, [draft, onDraftChange]);
  // Idle-tab cleanup must not close a tab holding attachments not yet sent.
  const hasAttachments = attachments.length > 0;
  useEffect(() => {
    if (!sessionId || !hasAttachments) return;
    setComposerHasAttachments(sessionId, true);
    return () => setComposerHasAttachments(sessionId, false);
  }, [sessionId, hasAttachments]);
  useEffect(() => {
    if (
      draftResetToken == null ||
      draftResetTokenRef.current === draftResetToken
    ) {
      return;
    }
    draftResetTokenRef.current = draftResetToken;
    pasteGenerationRef.current += 1;
    draftRevisionRef.current += 1;
    if (ref.current) {
      ref.current.value = "";
      ref.current.style.height = "auto";
    }
    setDraft("");
    onDraftChange?.("");
    setDraftSelected(false);
    setPlanSelected(false);
    setOrchestrationSelected(false);
    setSessionFolderSelected(false);
    setSessionFolderOpen(false);
    setMcpPickerOpen(false);
    setSelectedMcp([]);
    setPlusOpen(false);
    setSlash(null);
    setMention(null);
    setCreatingSkill(false);
    setCreateError(null);
    syncHasValue("", attachmentsRef.current);
  }, [
    draftResetToken,
    onDraftChange,
    setMcpPickerOpen,
    setSelectedMcp,
    syncHasValue,
  ]);

  const syncHighlightScroll = useCallback((el: HTMLTextAreaElement) => {
    const highlight = highlightRef.current;
    if (!highlight) return;
    highlight.scrollTop = el.scrollTop;
    highlight.scrollLeft = el.scrollLeft;
  }, []);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;

    // The textarea can scroll itself to keep the caret visible before React
    // commits the updated highlight text. Sync again after that commit, when
    // the overlay has enough scrollable content to accept the same offset.
    syncHighlightScroll(el);
    const frame = requestAnimationFrame(() => {
      if (ref.current === el) syncHighlightScroll(el);
    });
    return () => cancelAnimationFrame(frame);
  }, [draft, syncHighlightScroll]);

  const syncTokensFromTextarea = (el: HTMLTextAreaElement) => {
    if (creatingSkill) return;
    const cursor = el.selectionStart ?? 0;
    const token = slashTokenAt(el.value, cursor, hasNativeCommands(harness));
    setSlash(token);
    setMention(token ? null : mentionTokenAt(el.value, cursor));
  };

  const openSessionFolderPicker = useCallback(() => {
    setSessionFolders(loadSessionFolders(cwd));
    setSessionFolderOpen(true);
  }, [cwd]);

  useEffect(() => {
    const el = ref.current;
    if (!el || !quoteRequest) return;

    const result = consumeQuoteRequest(
      el.value,
      consumedQuoteId.current,
      quoteRequest,
    );
    consumedQuoteId.current = result.consumedId;
    if (result.changed) {
      el.value = result.draft;
      resizeComposer(el);
      setDraft(result.draft);
      syncHasValue(result.draft, attachmentsRef.current);
      setSlash(null);
      setMention(null);
      setCreatingSkill(false);
      setCreateError(null);
      el.setSelectionRange(result.draft.length, result.draft.length);
      el.focus();
    }
    onQuoteRequestConsumed?.(quoteRequest.id);
  }, [onQuoteRequestConsumed, quoteRequest, syncHasValue]);

  // `/btw ` opens the side conversation as soon as it is typed, carrying any
  // text after it over as the unsent side question.
  const enterBtwFromPrefix = useCallback(
    (el: HTMLTextAreaElement) => {
      if (!onBtwCommand || inboxCard || noteCard || handoffCard) return false;
      if (attachmentsRef.current.length > 0) return false;
      const rest = consumeBtwPrefix(el.value);
      if (rest == null || onBtwCommand(rest, { draft: true }) === false) {
        return false;
      }
      el.value = "";
      resizeComposer(el);
      draftRevisionRef.current += 1;
      setDraft("");
      onDraftChange?.("");
      syncHasValue("", attachmentsRef.current);
      setSlash(null);
      setMention(null);
      return true;
    },
    [
      handoffCard,
      inboxCard,
      noteCard,
      onBtwCommand,
      onDraftChange,
      syncHasValue,
    ],
  );

  const pickSkill = useCallback(
    (skill: Skill) => {
      const el = ref.current;
      const token = slashRef.current;
      if (!el || !token) {
        setSlash(null);
        setCreatingSkill(false);
        return;
      }
      if (skill.kind === "builtin" && skill.name === MCP_COMMAND.name) {
        const next = `${el.value.slice(0, token.start)}${el.value.slice(token.end).replace(/^\s/, "")}`;
        el.value = next;
        resizeComposer(el);
        mcpInsertAt.current = token.start;
        el.setSelectionRange(token.start, token.start);
        setDraft(next);
        onDraftChange?.(next);
        syncHasValue(next, attachmentsRef.current);
        setSlash(null);
        openMcpPicker();
        return;
      }
      const sessionFolderCommand =
        skill.kind === "builtin" &&
        skill.name === SESSION_FOLDER_COMMAND.name &&
        !!onPlaceInFolder;
      if (sessionFolderCommand) {
        const next = replaceSlashToken(
          el.value,
          token,
          SESSION_FOLDER_COMMAND.invocation,
        );
        el.value = next;
        resizeComposer(el);
        let cursor = token.start + SESSION_FOLDER_COMMAND.invocation.length + 1;
        if (next[cursor] === " ") cursor += 1;
        el.setSelectionRange(cursor, cursor);
        setDraft(next);
        syncHasValue(next, attachmentsRef.current);
        setSlash(null);
        setCreatingSkill(false);
        openSessionFolderPicker();
        return;
      }
      const next = replaceSlashToken(el.value, token, skill.invocation);
      el.value = next;
      resizeComposer(el);
      let cursor = token.start + skill.invocation.length + 1;
      if (next[cursor] === " ") cursor += 1;
      el.setSelectionRange(cursor, cursor);
      setDraft(next);
      syncHasValue(next, attachmentsRef.current);
      setSlash(null);
      setCreatingSkill(false);
      if (skill.kind === "builtin" && skill.name === BTW_COMMAND.name) {
        enterBtwFromPrefix(el);
      }
      el.focus();
    },
    [
      enterBtwFromPrefix,
      mcpInsertAt,
      onDraftChange,
      onPlaceInFolder,
      openMcpPicker,
      openSessionFolderPicker,
      syncHasValue,
    ],
  );

  const pickMention = useCallback(
    (file: ProjectFile) => {
      const el = ref.current;
      const token = mentionRef.current;
      if (!el || !token) {
        setMention(null);
        return;
      }
      if (file.path === SESSION_PICKER_PATH) {
        const next = `${el.value.slice(0, token.start)}@${SESSION_MENTION_PREFIX}${el.value.slice(token.end)}`;
        const cursor = token.start + 1 + SESSION_MENTION_PREFIX.length;
        el.value = next;
        resizeComposer(el);
        el.setSelectionRange(cursor, cursor);
        setDraft(next);
        onDraftChange?.(next);
        syncHasValue(next, attachmentsRef.current);
        setMention(mentionTokenAt(next, cursor));
        el.focus();
        return;
      }
      const label =
        isNoteMentionPath(file.path) || isSessionMentionPath(file.path)
          ? file.relative
          : mentionLabel(file, mentionIndexRef.current);
      const next = replaceMentionToken(el.value, token, label);
      el.value = next;
      resizeComposer(el);
      let cursor = token.start + label.length + 1;
      if (next[cursor] === " ") cursor += 1;
      el.setSelectionRange(cursor, cursor);
      setDraft(next);
      if (isSessionMentionPath(file.path)) onDraftChange?.(next);
      syncHasValue(next, attachmentsRef.current);
      setMention(null);
      el.focus();
    },
    [onDraftChange, syncHasValue],
  );

  const pickAppWindow = async (window: AppWindow, allowControl = false) => {
    const el = ref.current;
    const token = mentionRef.current;
    if (!el || !token) return;
    const draft = el.value;
    const selection = await appWindows.select(window, allowControl);
    if (!selection || ref.current !== el || el.value !== draft) return;
    const label = appWindowToken(window).slice(1);
    const next = replaceMentionToken(draft, token, label);
    el.value = next;
    resizeComposer(el);
    const cursor = token.start + label.length + 2;
    el.setSelectionRange(cursor, cursor);
    setDraft(next);
    onDraftChange?.(next);
    syncHasValue(next, attachmentsRef.current);
    setMention(null);
    el.focus();
  };
  const removeAppWindow = () => {
    void appWindows.revoke();
    const el = ref.current;
    if (!el) return;
    let next = el.value;
    for (const token of appWindowTokens(next)) next = next.replace(token, "");
    el.value = next;
    setDraft(next);
    onDraftChange?.(next);
    syncHasValue(next, attachmentsRef.current);
  };

  const removeSessionReference = useCallback(
    (label: string) => {
      const el = ref.current;
      if (!el) return;
      const token = sessionReferenceTokens(el.value).find(
        (item) => item.label === label,
      );
      if (!token) return;
      const next = removeSessionReferenceToken(el.value, token);
      el.value = next;
      resizeComposer(el);
      el.setSelectionRange(token.start, token.start);
      setDraft(next);
      onDraftChange?.(next);
      syncHasValue(next, attachmentsRef.current);
      setMention(null);
      el.focus();
    },
    [onDraftChange, syncHasValue],
  );

  const applyInsertedText = useCallback(
    (next: string) => {
      setDraft(next);
      onDraftChange?.(next);
      syncHasValue(next, attachmentsRef.current);
    },
    [onDraftChange, syncHasValue],
  );
  useSessionInsertEvents({
    field: ref,
    sessionId,
    remote,
    apply: applyInsertedText,
  });

  useComposerAutofocus({
    field: ref,
    focused,
    disabled,
    question,
    busy,
    focusToken,
  });

  const fileDrag = useFileDrop({
    anchor: boxRef,
    enabled: enabled && !disabled,
    state: fileDropStateRef,
    read: readDroppedAttachments,
    onError: setPasteError,
  });
  const restoreDraft = useCallback(
    (
      text: string,
      nextAttachments: Attachment[],
      borrowedIds: ReadonlySet<string> = borrowedAttachmentIdsRef.current,
    ) => {
      setDraft(text);
      onDraftChange?.(text);
      if (ref.current) {
        ref.current.value = text;
        resizeComposer(ref.current);
      }

      const nextIds = new Set(nextAttachments.map((file) => file.id));
      for (const file of attachmentsRef.current) {
        if (
          nextIds.has(file.id) ||
          borrowedAttachmentIdsRef.current.delete(file.id)
        ) {
          continue;
        }
        revokeAttachment(file);
      }
      borrowedAttachmentIdsRef.current = new Set(
        nextAttachments
          .filter((file) => borrowedIds.has(file.id))
          .map((file) => file.id),
      );
      attachmentsRef.current = nextAttachments;
      setAttachments(nextAttachments);
      syncHasValue(text, nextAttachments);
      ref.current?.focus();
    },
    [onDraftChange, syncHasValue],
  );

  const exitEditMode = useCallback(() => {
    draftRevisionRef.current += 1;
    pasteGenerationRef.current += 1;
    if (ref.current) {
      ref.current.value = "";
      ref.current.style.height = "auto";
    }
    setDraft("");
    onDraftChange?.("");
    const previous = attachmentsRef.current;
    for (const file of previous) {
      if (!borrowedAttachmentIdsRef.current.delete(file.id)) {
        revokeAttachment(file);
      }
    }
    attachmentsRef.current = [];
    setAttachments([]);
    setResendEdited(false);
    onEditingLastTurnChange?.(false);
    setPlusOpen(false);
    setSlash(null);
    setMention(null);
    setMcpPickerOpen(false);
    setSelectedMcp([]);
    syncHasValue("", []);
    ref.current?.focus();
  }, [
    onDraftChange,
    onEditingLastTurnChange,
    setMcpPickerOpen,
    setSelectedMcp,
    syncHasValue,
  ]);

  const recallLastTurn = useCallback(() => {
    if (!editLastTurnSupported || !lastTurnRecall) return;
    if (resendEdited) {
      exitEditMode();
      return;
    }
    restoreDraft(
      lastTurnRecall.text,
      lastTurnRecall.attachments,
      new Set(lastTurnRecall.attachments.map((file) => file.id)),
    );
    setResendEdited(true);
    onEditingLastTurnChange?.(true);
  }, [
    editLastTurnSupported,
    exitEditMode,
    lastTurnRecall,
    onEditingLastTurnChange,
    resendEdited,
    restoreDraft,
  ]);

  useEffect(() => {
    draftRevisionRef.current += 1;
    setResendEdited(false);
    onEditingLastTurnChange?.(false);
  }, [sessionId, onEditingLastTurnChange]);

  useEffect(() => {
    if (editLastTurnSupported) return;
    setResendEdited(false);
    onEditingLastTurnChange?.(false);
  }, [editLastTurnSupported, onEditingLastTurnChange]);

  useEffect(() => {
    if (!editLastTurnSupported || !onRecallLastTurnReady) return;
    onRecallLastTurnReady(recallLastTurn);
  }, [editLastTurnSupported, onRecallLastTurnReady, recallLastTurn]);

  const submit = (value: string) => {
    if (disabled || worktreeRemoved || submitLockRef.current) return;
    // Whatever was heard so far goes with the message.
    detachDictation();
    submitLockRef.current = true;
    void completeSubmit(value).finally(() => {
      submitLockRef.current = false;
    });
  };
  const completeSubmit = async (submittedValue: string) => {
    let pending = pasteFlightRef.current;
    const generation = pasteGenerationRef.current;
    while (pending) {
      await pending;
      // A reset or an earlier send retired this draft while the read was out.
      if (pasteGenerationRef.current !== generation) return;
      pending = pasteFlightRef.current;
    }
    const value = ref.current?.value ?? submittedValue;
    if (disabled || worktreeRemoved) return;
    if (isMcpCommand(value)) {
      mcpInsertAt.current = 0;
      if (ref.current) {
        ref.current.value = "";
        ref.current.style.height = "auto";
      }
      setDraft("");
      onDraftChange?.("");
      setSlash(null);
      syncHasValue("", attachments);
      openMcpPicker();
      return;
    }
    const draftCommand = canSaveDraft
      ? consumeDraftCommand(value)
      : { text: value, matched: false };
    if ((draftSelected || draftCommand.matched) && onSaveDraft) {
      const files = attachmentsRef.current;
      const text = draftCommand.text;
      if (!text.trim() && files.length === 0) return;
      const accepted = onSaveDraft(
        mcpContextText(taggedMcpServers(text, selectedMcp), text),
        files,
      );
      if (accepted === false || !ref.current) return;
      pasteGenerationRef.current += 1;
      ref.current.value = "";
      ref.current.style.height = "auto";
      setDraft("");
      onDraftChange?.("");
      setAttachments([]);
      setDraftSelected(false);
      setSelectedMcp([]);
      setPlusOpen(false);
      setSlash(null);
      setMention(null);
      setCreatingSkill(false);
      setCreateError(null);
      syncHasValue("", []);
      return;
    }
    const folderCommand = consumeSessionFolderCommand(value);
    const btwCommand = consumeBtwCommand(value);
    if (
      btwCommand.matched &&
      onBtwCommand &&
      attachmentsRef.current.length === 0 &&
      !inboxCard &&
      !noteCard &&
      !handoffCard
    ) {
      const accepted = onBtwCommand(btwCommand.text);
      if (accepted === false) return;
      pasteGenerationRef.current += 1;
      if (ref.current) {
        ref.current.value = "";
        ref.current.style.height = "auto";
      }
      setDraft("");
      onDraftChange?.("");
      setPlusOpen(false);
      setSlash(null);
      setMention(null);
      setCreatingSkill(false);
      setCreateError(null);
      syncHasValue("", []);
      return;
    }
    if (folderCommand.matched && onPlaceInFolder && !sessionFolderSelected) {
      openSessionFolderPicker();
      return;
    }

    if (isCompactCommand(value)) {
      if (!onCompactContext?.()) return;
      if (!ref.current) return;
      pasteGenerationRef.current += 1;
      ref.current.value = "";
      ref.current.style.height = "auto";
      setDraft("");
      onDraftChange?.("");
      setPlusOpen(false);
      setSlash(null);
      setMention(null);
      setCreatingSkill(false);
      setCreateError(null);
      syncHasValue("", attachmentsRef.current);
      return;
    }

    const command = consumePlanCommand(
      folderCommand.matched && sessionFolderSelected
        ? folderCommand.text
        : value,
    );
    const orchestratorCommand =
      !remote && !hideTopBar && !command.planning
        ? consumeOrchestratorCommand(command.text)
        : { text: command.text, matched: false };
    const text = isNativeCommandPrompt(orchestratorCommand.text, harness)
      ? orchestratorCommand.text
      : composeInboxMessage(inboxCard, orchestratorCommand.text);
    const submittedText =
      operatorSelected && !consumeOperatorCommand(text).matched
        ? `/operator ${text}`
        : text;
    const files = attachmentsRef.current;
    if (
      appWindows.selecting ||
      (!text && files.length === 0 && !noteCard && !handoffCard)
    )
      return;
    // Clear the parent draft before onSubmit. The app can synchronously remount
    // the composer when the first message leaves an empty session (EmptySession →
    // docked layout). If draftRef still holds the sent text, the new instance
    // resurrects it as initialDraft.
    const resendDraftRevision = draftRevisionRef.current;
    const resendBorrowedAttachmentIds = new Set(
      borrowedAttachmentIdsRef.current,
    );
    const resendSelectedMcp = selectedMcp;
    onDraftChange?.("");
    const accepted = onSubmit(
      mcpContextText(
        taggedMcpServers(submittedText, selectedMcp),
        withAppWindow(submittedText, appWindows.selection),
      ),
      files,
      {
        intent:
          planSelected || command.planning
            ? "plan"
            : orchestrationSelected || orchestratorCommand.matched
              ? "orchestrate"
              : "default",
        ...(resendEdited
          ? {
              resendEdited: true,
              onResendRejected: ({ providerRewound }) => {
                if (draftRevisionRef.current !== resendDraftRevision) return;
                restoreDraft(text, files, resendBorrowedAttachmentIds);
                setSelectedMcp(resendSelectedMcp);
                setResendEdited(!providerRewound);
                onEditingLastTurnChange?.(!providerRewound);
              },
            }
          : {}),
      },
    );
    // The app can reject a turn before it is recorded (for example while an
    // orchestration is paused). Keep the user's text, files and selected mode
    // intact so resolving the blocker never destroys their work.
    if (accepted === false) {
      restoreDraft(text, files);
      return;
    }
    pasteGenerationRef.current += 1;
    if (ref.current) {
      ref.current.value = "";
      ref.current.style.height = "auto";
    }
    setDraft("");
    onDraftChange?.("");
    borrowedAttachmentIdsRef.current.clear();
    attachmentsRef.current = [];
    setAttachments([]);
    setSelectedMcp([]);
    setResendEdited(false);
    onEditingLastTurnChange?.(false);
    setPlanSelected(false);
    setOperatorSelected(false);
    setOrchestrationSelected(false);
    setSessionFolderSelected(false);
    setSessionFolderOpen(false);
    setPlusOpen(false);
    setSlash(null);
    setMention(null);
    setCreatingSkill(false);
    setCreateError(null);
    setPasteError(null);
    syncHasValue("", []);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (disabled) return;
    if (isImeComposition(e.nativeEvent)) return;
    if (creatingSkill) return;
    if (voice.handleKeyDown(e)) return;
    if (ghost && !e.currentTarget.value && !slash && !mention) {
      if (
        e.key === "Tab" &&
        !e.shiftKey &&
        !e.altKey &&
        !e.metaKey &&
        !e.ctrlKey
      ) {
        e.preventDefault();
        takeGhost();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        nextPrompt.dismiss();
        return;
      }
    }
    if (
      e.key === "Enter" &&
      !e.shiftKey &&
      consumeBtwCommand(e.currentTarget.value).matched
    ) {
      e.preventDefault();
      submit(e.currentTarget.value);
      return;
    }

    if (
      e.key === " " &&
      runsSessionFolderCommandOnSpace({
        text: e.currentTarget.value,
        selectionStart: e.currentTarget.selectionStart,
        selectionEnd: e.currentTarget.selectionEnd,
        altKey: e.altKey,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
      })
    ) {
      e.preventDefault();
      openSessionFolderPicker();
      return;
    }

    if (mentionOpen && sessionMentionQuery != null) {
      if (sessionPickerRef.current?.handleKey(e)) return;
    } else if (mentionOpen) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (rankedFiles.length + appOptions.length === 0) return;
        setMentionActive(
          (index) => (index + 1) % (rankedFiles.length + appOptions.length),
        );
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        if (rankedFiles.length + appOptions.length === 0) return;
        setMentionActive(
          (index) =>
            (index - 1 + (rankedFiles.length + appOptions.length)) %
            (rankedFiles.length + appOptions.length),
        );
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMention(null);
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        const file = rankedFiles[mentionActive];
        if (file) pickMention(file);
        else if (appOptions[mentionActive - rankedFiles.length])
          void pickAppWindow(appOptions[mentionActive - rankedFiles.length]);
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        const file = rankedFiles[mentionActive];
        if (file) {
          e.preventDefault();
          pickMention(file);
          return;
        }
        const app = appOptions[mentionActive - rankedFiles.length];
        if (app) {
          e.preventDefault();
          void pickAppWindow(app, e.metaKey || e.ctrlKey);
          return;
        }
        setMention(null);
      }
    }

    if (
      e.key === "Enter" &&
      !e.shiftKey &&
      (isCompactCommand(e.currentTarget.value) ||
        isMcpCommand(e.currentTarget.value) ||
        isSessionFolderCommand(e.currentTarget.value))
    ) {
      e.preventDefault();
      submit(e.currentTarget.value);
      return;
    }

    if (slash) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (rankedSkills.length === 0) return;
        setSkillActive((index) => (index + 1) % rankedSkills.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        if (rankedSkills.length === 0) return;
        setSkillActive(
          (index) => (index - 1 + rankedSkills.length) % rankedSkills.length,
        );
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setSlash(null);
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        const skill = rankedSkills[skillActive];
        if (skill) pickSkill(skill);
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        const skill = rankedSkills[skillActive];
        if (skill) {
          e.preventDefault();
          pickSkill(skill);
          return;
        }
        if (!slash.query) {
          e.preventDefault();
          return;
        }
        setSlash(null);
      }
    }

    if (
      e.key === "ArrowUp" &&
      editLastTurnSupported &&
      navigationEmpty &&
      e.currentTarget.selectionStart === 0 &&
      e.currentTarget.selectionEnd === 0
    ) {
      e.preventDefault();
      recallLastTurn();
      return;
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit(e.currentTarget.value);
    }
  };

  const onComposerKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    if (
      !draftWorkspace ||
      !onWorkspaceModeChange ||
      !enabled ||
      busy ||
      isImeComposition(e.nativeEvent) ||
      !isWorkspaceModeShortcut(e)
    ) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const next =
      (workspaceMode ?? "current") === "current" ? "worktree" : "current";
    if (next === "worktree" && !resolvedWorktreeBase) return;
    onWorkspaceModeChange(
      next,
      next === "worktree" ? resolvedWorktreeBase : undefined,
    );
    ref.current?.focus();
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) =>
    handleComposerPaste(e, {
      pasteGenerationRef,
      attachmentsSupported,
      rememberAttachmentRead,
      addAttachments,
      setPasteError,
    });

  const attachFromPicker = () => {
    if (!attachmentsSupported) return;
    void pickAttachments().then((files) => {
      addAttachments(files);
      ref.current?.focus();
    });
  };

  // A folder travels as a local path, which a connected machine cannot open.
  const foldersSupported = attachmentsSupported && !remote;
  const attachFolderFromPicker = () => {
    if (!foldersSupported) return;
    void pickFolderAttachments().then((files) => {
      addAttachments(files);
      ref.current?.focus();
    });
  };

  return (
    <div
      data-composer
      className={`relative shrink-0 ${shell || compact ? "" : "p-1.5 pt-0"}`}
      onMouseDown={disabled ? undefined : onFocus}
      onKeyDownCapture={disabled ? undefined : onComposerKeyDown}
    >
      {question && onQuestionReply ? (
        <QuestionForm
          key={`${question.requestId}:${question.questions.map((entry) => entry.id).join(":")}`}
          prompt={question}
          onReply={onQuestionReply}
          onInteraction={onQuestionInteraction}
        />
      ) : null}
      {children}
      {usageLimit ? (
        <UsageLimitNotice
          limit={usageLimit}
          onResume={onUsageLimitResume}
          onResumeAtReset={onUsageLimitResumeAtReset}
          onDismiss={onUsageLimitDismiss}
          details={usageLimitDetails}
        />
      ) : hideQuotaHold ? null : (
        <SessionProviderHold
          harness={harness}
          providerAccountId={providerAccountId}
          cwd={cwd}
          queuedCount={queuedMessages.length}
          queueOverride={queueHoldOverride}
        />
      )}
      <MessageQueue
        messages={queuedMessages}
        status={queueStatus}
        sendingId={sendingQueuedMessageId}
        notice={
          !usageLimit && !hideQuotaHold && onRunQueueAnyway ? (
            <QueuedHoldNotice
              harness={harness}
              providerAccountId={providerAccountId}
              cwd={cwd}
              override={queueHoldOverride}
              onRunAnyway={onRunQueueAnyway}
            />
          ) : undefined
        }
        onDelete={onDeleteQueuedMessage}
        onEdit={onEditQueuedMessage}
        onEditingChange={onQueuedMessageEditingChange}
        onSteer={onSteerQueuedMessage}
        onResume={onResumeQueue}
      />
      <div className="relative overflow-visible">
        {mcpPickerOpen ? (
          <div className="absolute inset-x-0 bottom-full z-30 mb-1">
            <McpServerPicker
              connections={mcp.connections}
              harness={harness}
              claudeStatus={mcp.status}
              loading={mcp.loading}
              error={mcp.error}
              onPick={mcp.pick}
              onManage={mcp.manage}
              onDismiss={mcp.dismiss}
            />
          </div>
        ) : sessionFolderOpen ? (
          <div className="absolute inset-x-0 bottom-full z-30 mb-1">
            <SessionFolderPicker
              folders={sessionFolders}
              onPick={(target) => {
                setSessionFolderOpen(false);
                setSessionFolderSelected(true);
                onPlaceInFolder?.(target);
                const el = ref.current;
                if (!el) return;
                const cursor = el.selectionStart ?? el.value.length;
                if (/^\s*\/add-to-folder$/i.test(el.value)) {
                  el.value = `${el.value} `;
                  resizeComposer(el);
                  setDraft(el.value);
                  syncHasValue(el.value, attachmentsRef.current);
                  el.setSelectionRange(el.value.length, el.value.length);
                } else {
                  el.setSelectionRange(cursor, cursor);
                }
                requestAnimationFrame(() => el.focus());
              }}
              onDismiss={() => {
                setSessionFolderOpen(false);
                ref.current?.focus();
              }}
            />
          </div>
        ) : skillPickerOpen ? (
          <div className="absolute inset-x-0 bottom-full z-30 mb-1">
            <SkillPicker
              skills={rankedSkills}
              query={slash?.query ?? ""}
              active={skillActive}
              creating={creatingSkill}
              cwd={executionCwd}
              error={createError}
              busy={createBusy}
              onActive={setSkillActive}
              onPick={pickSkill}
              onStartCreate={() => {
                setCreatingSkill(true);
                setCreateError(null);
              }}
              onCancelCreate={() => {
                setCreatingSkill(false);
                setCreateError(null);
                const el = ref.current;
                if (el) syncTokensFromTextarea(el);
                el?.focus();
              }}
              onCreate={(name, scope) => {
                setCreateBusy(true);
                setCreateError(null);
                void createBlankSkill({ cwd: executionCwd, name, scope })
                  .then((path) => {
                    const el = ref.current;
                    const token = slashRef.current;
                    if (el && token) {
                      const rest = el.value.slice(token.end).replace(/^\s/, "");
                      const next = `${el.value.slice(0, token.start)}${rest}`;
                      el.value = next;
                      resizeComposer(el);
                      el.setSelectionRange(token.start, token.start);
                      setDraft(next);
                      syncHasValue(next, attachments);
                    }
                    setCreatingSkill(false);
                    setSlash(null);
                    setCreateError(null);
                    void skillCatalog
                      .refresh({ refresh: true })
                      .catch(() => undefined);
                    onOpenFile?.(path);
                    el?.focus();
                  })
                  .catch((err: unknown) => {
                    setCreateError(
                      err instanceof Error ? err.message : String(err),
                    );
                  })
                  .finally(() => setCreateBusy(false));
              }}
            />
          </div>
        ) : null}
        {mentionOpen && !pickerOpen && sessionMentionQuery != null ? (
          <div className="absolute inset-x-0 bottom-full z-30 mb-1">
            <SessionReferencePicker
              query={sessionMentionQuery}
              currentSessionId={sessionId}
              currentCwd={cwd}
              handleRef={sessionPickerRef}
              onPick={(label) =>
                pickMention({
                  name: label,
                  path: `${SESSION_PATH_PREFIX}${label}`,
                  relative: label,
                })
              }
              onClose={() => setMention(null)}
            />
          </div>
        ) : mentionOpen && !pickerOpen ? (
          <div className="absolute inset-x-0 bottom-full z-30 mb-1">
            {!remote &&
            sessionId &&
            !rankedFiles.length &&
            (appOptions.length || mention?.query.startsWith("app/")) ? null : (
              <FileMentionPicker
                files={rankedFiles}
                query={mention?.query ?? ""}
                active={mentionActive}
                loading={
                  looksLikeProject(executionCwd) &&
                  peekProjectFiles(executionCwd) == null
                }
                includeNotes={notesEnabled}
                onActive={setMentionActive}
                onPick={pickMention}
              />
            )}
            {sessionId ? (
              <AppWindowPicker
                windows={appOptions}
                active={mentionActive - rankedFiles.length}
                onActive={(index) =>
                  setMentionActive(index + rankedFiles.length)
                }
                onPick={(window, control) =>
                  void pickAppWindow(window, control)
                }
                loading={appWindows.loading}
                error={appWindows.listError}
              />
            ) : null}
          </div>
        ) : null}
        {live && sessionId ? <LiveVoicePill sessionId={sessionId} /> : null}
        <div
          ref={boxRef}
          data-composer-box
          data-composer-editing={resendEdited ? "" : undefined}
          data-file-drag={fileDrag ? "" : undefined}
          className={`relative z-10 border bg-content/3 backdrop-blur-sm ${
            resendEdited
              ? "edit-last-turn-composer rounded-lg"
              : "rounded-lg border-content/10 has-focus:border-content/20"
          } ${
            fileDrag
              ? "border-accent/60"
              : resendEdited
                ? ""
                : "border-content/10 has-focus:border-content/20"
          }`}
        >
          {fileDrag ? (
            <div className="pointer-events-none absolute inset-0 z-20 grid place-items-center rounded-lg bg-accent/8 text-[12px] text-content/70">
              Drop files or folders to attach
            </div>
          ) : null}
          {hideTopBar ? null : (
            <ComposerTopBar
              cwd={cwd}
              recents={recents}
              projectLogoPath={projectLogoPath}
              enabled={enabled}
              busy={busy}
              remote={remote}
              hideProjectPicker={hideProjectPicker}
              hideBranchPicker={hideBranchPicker}
              draftWorkspace={draftWorkspace}
              executionCwd={executionCwd}
              workspaceMode={workspaceMode}
              resolvedWorktreeBase={resolvedWorktreeBase}
              worktreeRemoved={worktreeRemoved}
              branch={branch}
              context={context}
              compactSupported={compactSupported}
              onCwdChange={onCwdChange}
              onNewTerminal={onNewTerminal}
              onWorkspaceModeChange={onWorkspaceModeChange}
              onWorktreeBaseChange={onWorktreeBaseChange}
              onWorktreeChange={onWorktreeChange}
              onManageWorktrees={onManageWorktrees}
              onBranchChange={onBranchChange}
              onCompactContext={onCompactContext}
              onClose={() => ref.current?.focus()}
            />
          )}

          {appWindows.selection ? (
            <SharedAppWindow
              selection={appWindows.selection}
              disabled={appWindows.selecting}
              onControl={(allowed) =>
                void appWindows.select(appWindows.selection!.window, allowed)
              }
              onRemove={removeAppWindow}
              onStop={
                busy
                  ? () => {
                      removeAppWindow();
                      onStop?.();
                    }
                  : undefined
              }
            />
          ) : null}
          {appWindows.error && !mentionOpen ? (
            <p role="alert" className="px-3 py-2 text-xs text-red-400">
              {appWindows.error}
            </p>
          ) : null}
          {attachments.length > 0 ? (
            <div className="flex flex-wrap gap-1.5 px-3 pt-2">
              {attachments.map((file) => (
                <AttachmentChip
                  key={file.id}
                  attachment={file}
                  onRemove={() => removeAttachment(file.id)}
                />
              ))}
            </div>
          ) : null}

          {pasteError ? (
            <p role="alert" className="px-3 pt-2 text-xs text-red-400">
              {pasteError}
            </p>
          ) : null}

          {inboxCard ? (
            <InboxMiniCard card={inboxCard} onDismiss={onInboxCardDismiss} />
          ) : null}

          {noteCard ? (
            <NoteMiniCard card={noteCard} onDismiss={onNoteCardDismiss} />
          ) : null}

          {handoffCard ? (
            <HandoffMiniCard
              card={handoffCard}
              onDismiss={onHandoffCardDismiss}
            />
          ) : null}

          <SessionReferenceTray
            plans={sessionReferencePlans}
            loading={sessionReferencesLoading}
            onRemove={removeSessionReference}
            onOpen={(id, blockId) =>
              requestOpenReferencedSession({ sessionId: id, blockId })
            }
          />

          <div className="relative">
            <div
              ref={highlightRef}
              aria-hidden
              style={{ textIndent: modeIndent }}
              className={`composer-highlight pointer-events-none absolute inset-0 max-h-40 overflow-hidden whitespace-pre-wrap wrap-break-word px-3 text-sm leading-5.5 text-content font-sans ${
                shell ? "py-4" : "py-3"
              }`}
            >
              <ComposerHighlight
                text={draft}
                mode={leadingMode}
                names={skillNames}
                mentions={mentionIndex.labels}
                mcpTags={selectedMcp}
              />
            </div>
            <textarea
              ref={ref}
              data-composer-empty={navigationEmpty ? "true" : undefined}
              style={{ textIndent: modeIndent }}
              rows={1}
              spellCheck={autocorrect}
              autoCorrect={autocorrect ? "on" : "off"}
              defaultValue={mountDraft}
              placeholder={
                ghost ??
                (worktreeRemoved
                  ? "Select a branch or worktree to continue…"
                  : inboxCard
                    ? "Add a note, or send to start…"
                    : noteCard
                      ? "Add a message, or send…"
                      : handoffCard
                        ? "Add context, or send to continue…"
                        : (placeholder ??
                          (shell
                            ? "Ask, build, / for commands, @ for references... "
                            : "Ask, build, / for commands, @ for references... ")))
              }
              aria-label={inputAriaLabel}
              disabled={disabled}
              className={`composer-field scrollbar-none relative max-h-40 w-full resize-none overflow-x-hidden whitespace-pre-wrap wrap-break-word bg-transparent px-3 text-sm leading-5.5 outline-none placeholder:overflow-hidden placeholder:text-ellipsis placeholder:whitespace-nowrap font-sans ${
                shell ? "py-4" : "py-3"
              } ${ghost ? "pr-14" : ""}`}
              onFocus={onFocus}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              onScroll={(e) => syncHighlightScroll(e.currentTarget)}
              onClick={(e) => syncTokensFromTextarea(e.currentTarget)}
              onKeyUp={(e) => syncTokensFromTextarea(e.currentTarget)}
              onSelect={(e) => syncTokensFromTextarea(e.currentTarget)}
              onInput={(e) => {
                const el = e.currentTarget;
                // Typing takes over from dictation and keeps what was heard.
                voice.noteInput();
                if (enterBtwFromPrefix(el)) return;
                resizeComposer(el);
                draftRevisionRef.current += 1;
                setDraft(el.value);
                setSelectedMcp((current) => {
                  const retained = current.filter(
                    (tag) => taggedMcpServers(el.value, [tag]).length > 0,
                  );
                  return retained.length === current.length
                    ? current
                    : retained;
                });
                setPasteError(null);
                if (
                  sessionFolderSelected &&
                  !consumeSessionFolderCommand(el.value).matched
                ) {
                  setSessionFolderSelected(false);
                }
                syncHasValue(el.value, attachments);
                syncTokensFromTextarea(el);
              }}
            />
            {ghost ? (
              <button
                type="button"
                title="Use this suggestion (Tab). Escape hides it."
                aria-label="Use suggested message"
                onMouseDown={(e) => e.preventDefault()}
                onClick={takeGhost}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded border border-content/15 px-1.5 text-[10.5px] font-medium leading-4 text-content/45 transition-colors hover:border-content/30 hover:text-content/80"
              >
                Tab
              </button>
            ) : null}
          </div>

          <ComposerVoiceStatus voice={voice} />

          <div className="flex items-center gap-1 px-2 pb-2">
            <ComposerPlusMenu
              compact={compact}
              open={plusOpen}
              onOpenChange={setPlusOpen}
              harness={harness}
              remote={remote}
              remoteAttachments={!!remoteFeatures?.attachments}
              remotePlan={!!remoteFeatures?.plan}
              hideTopBar={hideTopBar}
              draftAvailable={canSaveDraft && !!onSaveDraft}
              attachmentsSupported={attachmentsSupported}
              foldersSupported={foldersSupported}
              modes={modes}
              onAttach={attachFromPicker}
              onAttachFolder={attachFolderFromPicker}
              onToggleMode={toggleMode}
            />
            <ComposerModePills
              compact={compact}
              modes={modes}
              onClear={clearMode}
            />
            <div
              className="composer-toolbar flex min-w-0 flex-1 items-center"
              onWheel={(e) => {
                if (
                  e.target instanceof Element &&
                  e.target.closest(
                    "[data-model-picker], [data-model-control], [data-access-picker], [data-model-settings]",
                  )
                ) {
                  return;
                }
                const el = e.currentTarget;
                if (el.scrollWidth <= el.clientWidth) return;
                if (e.deltaX === 0 && e.deltaY !== 0) el.scrollLeft += e.deltaY;
              }}
            >
              <div className="flex shrink-0 items-center gap-1">
                {modelLeading}
                <ModelPicker
                  harness={harness}
                  model={model}
                  values={modelSettings}
                  allowedHarnesses={allowedModelHarnesses}
                  project={cwd}
                  hideSettings={controlsBeside}
                  hotkeys={hotkeys && enabled}
                  onChange={onModelChange}
                  onSettingsChange={(settings) =>
                    onModelSettingsChange?.(settings)
                  }
                  onClose={() => ref.current?.focus()}
                />
                {controlsBeside ? (
                  <ModelControlPills
                    harness={harness}
                    model={model}
                    values={modelSettings}
                    onSettingsChange={(settings) =>
                      onModelSettingsChange?.(settings)
                    }
                    onClose={() => ref.current?.focus()}
                  />
                ) : null}
                {!compact && harness !== "fx" ? (
                  <AccessPicker
                    value={runtimeMode}
                    harness={harness}
                    busy={busy}
                    onChange={onRuntimeModeChange}
                    onClose={() => ref.current?.focus()}
                  />
                ) : null}
              </div>
            </div>

            {resendEdited ? (
              <button
                type="button"
                title="Stop editing last message"
                aria-label="Stop editing last message"
                onMouseDown={(event) => event.preventDefault()}
                onClick={exitEditMode}
                className="edit-last-turn-button flex h-6.5 shrink-0 items-center gap-1 rounded-md border border-current/20 px-2 text-[11px] font-medium transition-[background-color,color,border-color] hover:border-current/35 hover:bg-content/15 hover:text-content focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
              >
                <X className="size-3" strokeWidth={1.8} />
                <span>Cancel edit</span>
              </button>
            ) : null}
            <div className="flex shrink-0 items-center gap-1">
              <ComposerVoiceButtons
                voice={voice}
                disabled={disabled || worktreeRemoved}
              />
              {live && sessionId ? (
                <LiveVoiceButton
                  sessionId={sessionId}
                  disabled={disabled || worktreeRemoved}
                />
              ) : null}
              <ComposerAction
                busy={busy}
                disabled={disabled}
                hasValue={hasValue && !worktreeRemoved}
                allowBusySubmit={allowBusySubmit}
                label={draftActive ? "Save draft" : "Send"}
                onSend={() => submit(ref.current?.value ?? "")}
                onStop={() => onStop?.()}
              />
            </div>
          </div>
        </div>
        {runnerLive && runnerEnabled && !remote ? (
          <ComposerRunner
            boxRef={boxRef}
            cwd={cwd}
            busy={busy}
            enabled={enabled}
            onExited={() => setRunnerLive(false)}
          />
        ) : null}
      </div>
      {arrangement ? (
        <ArrangementHint
          arrangement={arrangement}
          onUse={() => applyArrangement(arrangement)}
          onDismiss={() => setArrangementDismissed(true)}
        />
      ) : null}
    </div>
  );
}
