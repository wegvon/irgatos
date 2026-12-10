import {
  appendUser,
  generateHarnessTitle,
  stopStreaming,
} from "../../../integrations/harness";
import { appendPreparingHandoff } from "../../../features/sessions/model/handoff";
import {
  formatSessionTitle,
  canReplaceSessionTitle,
  type Attachment,
  type Block,
  type HarnessId,
  type PendingHarnessSwitch,
  type QueuedMessage,
  type Session,
  type TurnIntent,
} from "../../../features/sessions/model/session";
import { acknowledgeIrgatMessage } from "../../../features/irgats/model/irgatMessaging";
import type { EditedResendAttempt } from "../../../features/sessions/model/editLastTurn";
import { dequeueQueuedMessage } from "../../../features/sessions/model/messageQueue";
import { shouldGenerateSessionTitle } from "../../../features/sessions/model/sessionTitle";
import { resolveLinkedWorkItem } from "../../../features/sessions/model/sessionWorkItem";
import { type SubmitOptions, withPlanBuildTarget } from "./sessionHelpers";
import type { SessionTurnContext } from "./sessionTurnContext";

/** What a starting turn writes into its session's transcript. */
export type SubmittedTurn = {
  draftBlock?: Block;
  options?: SubmitOptions;
  isFirstTurn: boolean;
  titleSeed: string;
  providerAccountId?: string;
  createDraftWorktree: boolean;
  rawCommand: boolean;
  editedResend?: EditedResendAttempt | null;
  approvedPlan?: Block;
  intent: TurnIntent;
  live: boolean;
  queuedIrgatMessage?: QueuedMessage;
  visibleText: string;
  visible: Attachment[];
  cards: NonNullable<Parameters<typeof appendUser>[3]>;
  pendingSwitch: PendingHarnessSwitch | null;
};

/**
 * The session once a turn is committed: the user's message shown (or the
 * queued one acknowledged), the draft and cards consumed, and the
 * harness switch, plan build or edited resend applied.
 */
export function committedTurnSession(s: Session, turn: SubmittedTurn): Session {
  const {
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
  } = turn;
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
    worktreePreparing: createDraftWorktree ? true : selected.worktreePreparing,
    inboxCard: rawCommand || options?.ciRepair ? s.inboxCard : undefined,
    noteCard: rawCommand || options?.ciRepair ? s.noteCard : undefined,
    handoffCard: rawCommand || options?.ciRepair ? s.handoffCard : undefined,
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
    ? acknowledgeIrgatMessage({ ...next, title: titled }, queuedIrgatMessage, {
        mode: "new-turn",
        text: visibleText,
        attachments: visible,
        cards,
      })
    : appendUser({ ...next, title: titled }, visibleText, visible, cards);
}

/** What a turn's title (and linked work item) is generated from. */
export type TurnTitleRequest = {
  sessionId: string;
  gen: number;
  harness: HarnessId;
  live: boolean;
  isFirstTurn: boolean;
  placeholderTitle: boolean;
  titleSeed: string;
  harnessText: string;
  attachments: Attachment[];
  providerAccountId?: string;
  options?: SubmitOptions;
};

/** Names a new chat (or refreshes its title) from the turn's message. */
export function launchTurnTitleGeneration(
  ctx: Pick<SessionTurnContext, "turnGen" | "setSessions">,
  request: TurnTitleRequest,
  workCwd: string,
): void {
  const { turnGen, setSessions } = ctx;
  const {
    sessionId,
    gen,
    harness,
    live,
    isFirstTurn,
    placeholderTitle,
    titleSeed,
    harnessText,
    attachments,
    providerAccountId,
    options,
  } = request;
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
  void generateHarnessTitle(harness, {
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
}
