import { useCallback, useEffect } from "react";
import { useUsageLimitSnapshot } from "../../features/quotas/hooks/useUsageLimitHold";
import {
  canSteerQueuedMessage,
  dequeueQueuedMessage,
  queuedMessageForSubmit,
} from "../../features/sessions/model/messageQueue";
import {
  type DispatchQueuedMessagesContext,
  type ResumeSessionQueueContext,
} from "../controllers/session/queuedMessages";
import {
  dispatchQueuedMessages,
  resumeSessionQueue,
  type TakeOverLocalEngineTurnContext,
} from "../controllers/sessionController";

type Options = DispatchQueuedMessagesContext &
  ResumeSessionQueueContext &
  Pick<
    TakeOverLocalEngineTurnContext,
    "enqueueHarnessEvent" | "flushHarnessEvents"
  > & {
    /** Not read: a change sends the next queued message again. */
    queueDispatchVersion: number;
    usageLimitSnapshot: ReturnType<typeof useUsageLimitSnapshot>;
  };

/** Sending, editing, steering and resuming a session's queued messages. */
export function useQueuedMessages({
  enqueueHarnessEvent,
  flushHarnessEvents,
  onSubmit,
  queueDispatchingRef,
  queueDispatchVersion,
  sessions,
  sessionsRef,
  setQueueDispatchVersion,
  setSessions,
  submitSession,
  usageLimitSnapshot,
}: Options) {
  useEffect(
    () =>
      dispatchQueuedMessages({
        sessions,
        setSessions,
        queueDispatchingRef,
        sessionsRef,
        submitSession,
        setQueueDispatchVersion,
      }),
    [
      submitSession,
      sessions,
      queueDispatchVersion,
      usageLimitSnapshot,
      setSessions,
      queueDispatchingRef,
      sessionsRef,
      setQueueDispatchVersion,
    ],
  );

  const onDeleteQueuedMessage = useCallback(
    (sessionId: string, messageId: string) => {
      setSessions((prev) =>
        prev.map((session) =>
          session.id === sessionId
            ? dequeueQueuedMessage(session, messageId)
            : session,
        ),
      );
    },
    [setSessions],
  );

  const onQueuedMessageEditingChange = useCallback(
    (sessionId: string, messageId?: string) => {
      setSessions((prev) =>
        prev.map((session) =>
          session.id === sessionId
            ? { ...session, editingQueuedMessageId: messageId }
            : session,
        ),
      );
    },
    [setSessions],
  );

  const onEditQueuedMessage = useCallback(
    (sessionId: string, messageId: string, text: string) => {
      setSessions((prev) =>
        prev.map((session) =>
          session.id === sessionId
            ? {
                ...session,
                queuedMessages: session.queuedMessages?.map((message) =>
                  message.id === messageId
                    ? { ...message, text, error: undefined }
                    : message,
                ),
                editingQueuedMessageId: undefined,
              }
            : session,
        ),
      );
    },
    [setSessions],
  );

  const onSteerQueuedMessage = useCallback(
    (sessionId: string, messageId: string) => {
      const session = sessionsRef.current.find(
        (entry) => entry.id === sessionId,
      );
      const queued = session?.queuedMessages?.find(
        (entry) => entry.id === messageId,
      );
      if (session?.busy && queued && !canSteerQueuedMessage(queued)) {
        enqueueHarnessEvent(sessionId, {
          type: "status",
          text:
            queued.intent === "orchestrate"
              ? "Orchestration planning will start after the current turn finishes."
              : "The plan will start after the current turn finishes.",
        });
        flushHarnessEvents();
        return;
      }
      if (session?.sendingQueuedMessageId === messageId) return;
      const message = session
        ? queuedMessageForSubmit(session, messageId, "steer")
        : undefined;
      if (!session || !message) return;
      onSubmit(sessionId, message.text, message.attachments, {
        followUpBehavior: "steer",
        queuedMessageId: message.id,
        noteCard: message.noteCard,
        handoffCard: message.handoffCard,
        intent: message.intent,
      });
    },
    [sessionsRef, onSubmit, enqueueHarnessEvent, flushHarnessEvents],
  );

  const onResumeQueue = useCallback(
    (sessionId: string) =>
      resumeSessionQueue(
        {
          sessionsRef,
          setSessions,
          onSubmit,
        },
        sessionId,
      ),
    [onSubmit, sessionsRef, setSessions],
  );

  return {
    onDeleteQueuedMessage,
    onEditQueuedMessage,
    onQueuedMessageEditingChange,
    onResumeQueue,
    onSteerQueuedMessage,
  };
}
