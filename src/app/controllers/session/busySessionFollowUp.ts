import { steerSessionTurn } from "../../../features/local-engine/model/localEngineRouting";
import { canSteerHarness, isLiveHarness, appendSteerUser } from "../../../integrations/harness";
import {
  type Attachment,
  type QueuedMessage,
  type Session,
  type TurnIntent,
} from "../../../features/sessions/model/session";
import { loadFollowUpBehavior } from "../../../features/settings/model/settings";
import { upsertSession } from "../../../features/sessions/data/sessionStore";
import { acknowledgeIrgatMessage } from "../../../features/irgats/model/irgatMessaging";
import {
  displayAttachments,
  prepareAttachments,
} from "../../../features/sessions/model/attachments";
import {
  canSteerQueuedHead,
  keepUnsentMessage,
  dequeueQueuedMessage,
} from "../../../features/sessions/model/messageQueue";
import {
  deliverQueuedFollowUp,
  steerFollowUp,
} from "../../../features/sessions/model/queuedFollowUp";
import { preparePrompt } from "../../../features/sessions/model/promptPreparation";
import { inboxAskPrompt } from "../../../features/inbox/model/inboxAsk";
import type { SubmissionAcceptance } from "../../model/submissionAcceptance";
import { type SubmitOptions, userTurnCards } from "./sessionHelpers";
import type { SessionTurnContext } from "./sessionTurnContext";

export type BusyFollowUpContext = Pick<
  SessionTurnContext,
  | "sessionsRef"
  | "setSessions"
  | "turnGen"
  | "flushHarnessEvents"
  | "enqueueHarnessEvent"
  | "dismissNoticesForContinuedSession"
>;

/** A message submitted while its session's turn is still running. */
export type BusyFollowUp = {
  sessionId: string;
  current: Session;
  text: string;
  attachments: Attachment[];
  options?: SubmitOptions;
  intent: TurnIntent;
  noteCard: QueuedMessage["noteCard"];
  handoffCard: QueuedMessage["handoffCard"];
  rawCommand: boolean;
  submittedText: string;
  harnessText: string;
  initialWorkCwd: string;
  operatorMatched: boolean;
  irgat: boolean;
};

/** Steers a busy Irgat's queued head into its running turn. */
export function steerQueuedIrgatMessage(
  ctx: BusyFollowUpContext,
  turn: BusyFollowUp,
): SubmissionAcceptance {
  const { sessionsRef, setSessions, turnGen, flushHarnessEvents } = ctx;
  const {
    sessionId,
    current,
    attachments,
    options,
    noteCard,
    rawCommand,
    submittedText,
    harnessText,
    initialWorkCwd,
    operatorMatched,
  } = turn;
  const message = current.queuedMessages?.find(
    (entry) => entry.id === options?.queuedMessageId,
  );
  if (
    !message ||
    !canSteerQueuedHead(current) ||
    !canSteerHarness(current.harness) ||
    operatorMatched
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

/**
 * Queues a follow-up behind the running turn, or steers it into that turn,
 * per the session's follow-up behavior.
 */
export function followUpBusySession(
  ctx: BusyFollowUpContext,
  turn: BusyFollowUp,
): SubmissionAcceptance {
  const {
    sessionsRef,
    setSessions,
    turnGen,
    flushHarnessEvents,
    enqueueHarnessEvent,
    dismissNoticesForContinuedSession,
  } = ctx;
  const {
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
    operatorMatched,
    irgat,
  } = turn;
  // Internal prompts (e.g. follow-through nudges) must never be queued or
  // appended as visible user bubbles when a turn is still busy.
  if (options?.internal) return false;
  if (
    operatorMatched &&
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
    operatorMatched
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
