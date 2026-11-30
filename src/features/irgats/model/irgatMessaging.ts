import {
  appendSteerUser,
  appendUser,
} from "../../../integrations/harness/core/apply";
import { displayAttachments } from "../../sessions/model/attachments";
import {
  canDispatchQueuedHead,
  dequeueQueuedMessage,
} from "../../sessions/model/messageQueue";
import type {
  Attachment,
  Block,
  QueuedMessage,
  Session,
} from "../../sessions/model/session";
import { toolCallLabel } from "../../sessions/model/transcriptActivity";
import { refusesSteering } from "../../../integrations/harness/core/registry";

type UserCards = Parameters<typeof appendUser>[3];
export type MessageDelivery = {
  status: "pending" | "paused" | "failed";
  error?: string;
  /** While the Irgat works: what it is doing and when it reads this message. */
  note?: string;
};

function clockTime(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/**
 * One line for a message waiting on a busy Irgat: since when it works, its
 * current step, and when it reads the message. Providers that take messages
 * mid-turn read it once the step ends; the rest (Antigravity, among others)
 * only once the whole turn ends, so the line says Stop sends it now.
 */
export function busyNote(session: Session): string | undefined {
  if (!session.busy) return undefined;
  const queued = new Set(
    (session.queuedMessages ?? []).flatMap((message) =>
      message.blockId ? [message.blockId] : [],
    ),
  );
  let since: number | undefined;
  let step: string | undefined;
  for (let i = session.blocks.length - 1; i >= 0; i--) {
    const block = session.blocks[i];
    if (queued.has(block.id)) continue;
    // The latest tool call of the turn is the step it is on.
    if (!step && block.tool) step = toolCallLabel(block, session.cwd);
    if (block.role === "user" && !block.internal) {
      since = block.startedAt;
      break;
    }
  }
  const parts = [since ? `Working since ${clockTime(since)}` : "Working"];
  if (step) parts.push(`now: ${step}`);
  return refusesSteering(session.harness)
    ? `${parts.join(" · ")}. It reads this when the turn ends; Stop to send it now.`
    : `${parts.join(" · ")}. It reads this when that step ends.`;
}

/**
 * A typed message waits behind a working Irgat, or behind messages that are
 * on their way. Messages held back for the user (a quit cut their turn, or a
 * send failed) do not hold a new one: it goes now, and they keep waiting for
 * Resume.
 */
export function typedMessageWaits(
  session: Pick<Session, "busy" | "queuedMessages" | "queueStatus">,
): boolean {
  return (
    !!session.busy ||
    (!!session.queuedMessages?.length && session.queueStatus !== "paused")
  );
}

/**
 * What Stop does to the messages waiting on the stopped turn. An Irgat whose
 * agent takes no message mid-turn was told "Stop to send it now", so they go.
 * Everywhere else, and for messages already held back, Stop holds them.
 */
export function queueStatusAfterStop(
  session: Pick<Session, "harness" | "queuedMessages" | "queueStatus">,
  isIrgat: boolean,
): "active" | "paused" {
  return isIrgat &&
    refusesSteering(session.harness) &&
    session.queueStatus !== "paused" &&
    !session.queuedMessages?.some((message) => message.error)
    ? "active"
    : "paused";
}

/** Show the message now; the outbox only controls its delivery. */
export function enqueueIrgatMessage(
  session: Session,
  message: QueuedMessage,
  cards?: UserCards,
): Session {
  const appended = appendSteerUser(
    session,
    message.text,
    displayAttachments(message.attachments),
    cards,
  );
  const bubble = {
    ...appended.blocks[appended.blocks.length - 1],
    id: message.id,
  };
  return {
    ...session,
    blocks: [...session.blocks, bubble],
    queuedMessages: [
      ...(session.queuedMessages ?? []),
      { ...message, blockId: bubble.id },
    ],
    queueStatus: session.queueStatus === "paused" ? "paused" : "active",
  };
}

/** Acknowledgement updates the existing bubble instead of appending it again. */
export function acknowledgeIrgatMessage(
  session: Session,
  message: QueuedMessage,
  options: {
    mode: "follow-up" | "new-turn";
    text?: string;
    attachments?: Attachment[];
    cards?: UserCards;
  },
): Session {
  const remaining = dequeueQueuedMessage(session, message.id);
  const append = options.mode === "new-turn" ? appendUser : appendSteerUser;
  const appended = append(
    remaining,
    options.text ?? message.text,
    options.attachments ?? displayAttachments(message.attachments),
    options.cards,
  );
  const accepted = appended.blocks[appended.blocks.length - 1];
  const blocks = message.blockId
    ? remaining.blocks.map((block) =>
        block.id === message.blockId
          ? {
              ...block,
              ...accepted,
              id: block.id,
              sentAt: block.sentAt ?? accepted.sentAt,
            }
          : block,
      )
    : [...remaining.blocks, { ...accepted, id: message.id }];
  return options.mode === "new-turn"
    ? { ...appended, blocks }
    : { ...remaining, blocks };
}

export function irgatMessageDeliveries(
  session: Session,
): ReadonlyMap<string, MessageDelivery> {
  const note = busyNote(session);
  return new Map(
    (session.queuedMessages ?? [])
      .filter((message) => !message.irgatSessionCompletion)
      .map((message) => [
        message.blockId ?? message.id,
        {
          status: message.error
            ? "failed"
            : session.queueStatus === "paused"
              ? "paused"
              : "pending",
          ...(message.error ? { error: message.error } : {}),
          ...(!message.error && session.queueStatus !== "paused" && note
            ? { note }
            : {}),
        },
      ]),
  );
}

/** Ready reports deliver in the background; only waiting or failed ones need a queue row. */
export function visibleIrgatCompletionMessages(
  session: Session,
): QueuedMessage[] {
  const ready = canDispatchQueuedHead(session);
  return (session.queuedMessages ?? []).filter(
    (message) => !!message.irgatSessionCompletion && (!ready || !!message.error),
  );
}

const legacyBubbles = new WeakMap<QueuedMessage, Block>();
/** Older queues had no bubble; pending pasted images also need their saved bytes. */
export function irgatPendingTranscriptBlocks(
  session: Session,
  blocks: Block[],
): Block[] {
  const messages = session.queuedMessages?.filter(
    (message) => !message.irgatSessionCompletion,
  );
  if (!messages?.length) return blocks;
  const byBlock = new Map(
    messages.map((message) => [message.blockId ?? message.id, message]),
  );
  let changed = false;
  const visible = blocks.map((block) => {
    const message = byBlock.get(block.id);
    if (
      !message ||
      !message.attachments.some(
        (file) =>
          file.data &&
          !block.attachments?.some(
            (saved) => saved.id === file.id && saved.data === file.data,
          ),
      )
    )
      return block;
    changed = true;
    return { ...block, attachments: displayAttachments(message.attachments) };
  });
  for (const message of messages) {
    if (message.blockId || blocks.some((block) => block.id === message.id))
      continue;
    let bubble = legacyBubbles.get(message);
    if (!bubble) {
      const preview = enqueueIrgatMessage(
        { ...session, blocks: [], queuedMessages: undefined },
        message,
      );
      bubble = preview.blocks[0];
      legacyBubbles.set(message, bubble);
    }
    visible.push(bubble);
    changed = true;
  }
  return changed ? visible : blocks;
}
