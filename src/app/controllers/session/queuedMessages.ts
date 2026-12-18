import type { Dispatch, RefObject, SetStateAction } from "react";
import type { SubmissionAcceptance } from "../../model/submissionAcceptance";
import { canSteerHarness } from "../../../integrations/harness";
import type {
  Attachment,
  Session,
} from "../../../features/sessions/model/session";
import { CONTINUE_PROMPT } from "../../../features/sessions/model/inFlight";
import {
  canSteerQueuedHead,
  dispatchableQueuedMessage,
  retryUnsentMessages,
} from "../../../features/sessions/model/messageQueue";
import { consumeOperatorCommand } from "../../../features/sessions/model/operatorCommand";
import { irgatForSession } from "../../../features/irgats/model/irgat";
import { resumeIrgatUsageLimit } from "../../../features/irgats/model/irgatUsageLimit";
import { type SubmitOptions, providerOnHold } from "./sessionHelpers";

export type ResumeSessionQueueContext = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  onSubmit: (
    sessionId: string,
    text: string,
    attachments?: Attachment[] | undefined,
    options?: SubmitOptions | undefined,
  ) => boolean;
};

export function resumeSessionQueue(
  ctx: ResumeSessionQueueContext,
  sessionId: string,
) {
  const { sessionsRef, setSessions, onSubmit } = ctx;
  const session = sessionsRef.current.find((entry) => entry.id === sessionId);
  if (
    !session ||
    (session.busy &&
      !irgatForSession(sessionId) &&
      !session.queuedMessages?.some((message) => message.error)) ||
    session.queueStatus !== "paused" ||
    !session.queuedMessages?.length
  ) {
    return;
  }
  if (irgatForSession(sessionId)) {
    setSessions((prev) =>
      prev.map((entry) =>
        entry.id === sessionId
          ? entry.usageLimit
            ? resumeIrgatUsageLimit(entry)
            : {
                ...entry,
                queueStatus: "active",
                queuedMessages: entry.queuedMessages?.map((message) => ({
                  ...message,
                  error: undefined,
                })),
              }
          : entry,
      ),
    );
    return;
  }
  // A message the provider never accepted: Retry sends it, not a continue.
  if (session.queuedMessages.some((message) => message.error)) {
    setSessions((prev) =>
      prev.map((entry) =>
        entry.id === sessionId ? retryUnsentMessages(entry) : entry,
      ),
    );
    return;
  }
  setSessions((prev) =>
    prev.map((entry) =>
      entry.id === sessionId ? { ...entry, queueStatus: "resuming" } : entry,
    ),
  );
  onSubmit(sessionId, CONTINUE_PROMPT, [], {
    followUpBehavior: "steer",
  });
}

export type DispatchQueuedMessagesContext = {
  sessions: Session[];
  setSessions: Dispatch<SetStateAction<Session[]>>;
  queueDispatchingRef: RefObject<Set<string>>;
  sessionsRef: RefObject<Session[]>;
  submitSession: (
    sessionId: string,
    text: string,
    attachments?: Attachment[],
    options?: SubmitOptions,
  ) => SubmissionAcceptance;
  setQueueDispatchVersion: Dispatch<SetStateAction<number>>;
};

/** Sends each idle session's next queued message, or steers a running Irgat turn with it. */
export function dispatchQueuedMessages(ctx: DispatchQueuedMessagesContext) {
  const {
    sessions,
    setSessions,
    queueDispatchingRef,
    sessionsRef,
    submitSession,
    setQueueDispatchVersion,
  } = ctx;
  const timers: number[] = [];
  const scheduled = new Set<string>();
  for (const session of sessions) {
    const queued = session.queuedMessages ?? [];
    if (queued.length === 0) continue;

    if (!session.busy && session.queueStatus === "resuming") {
      setSessions((prev) =>
        prev.map((entry) =>
          entry.id === session.id ? { ...entry, queueStatus: "active" } : entry,
        ),
      );
      continue;
    }
    // Its provider is out of quota: the prompt waits for the reset.
    if (!session.busy && providerOnHold(session)) continue;
    const idleCandidate = dispatchableQueuedMessage(session);
    const steerCandidate =
      !idleCandidate &&
      irgatForSession(session.id) &&
      canSteerQueuedHead(session) &&
      canSteerHarness(session.harness) &&
      !consumeOperatorCommand(queued[0].text).matched
        ? queued[0]
        : undefined;
    const next = idleCandidate ?? steerCandidate;
    if (!next || queueDispatchingRef.current.has(session.id)) {
      continue;
    }

    queueDispatchingRef.current.add(session.id);
    scheduled.add(session.id);
    timers.push(
      window.setTimeout(async () => {
        scheduled.delete(session.id);
        const latest = sessionsRef.current.find(
          (entry) => entry.id === session.id,
        );
        const latestIdle = latest
          ? dispatchableQueuedMessage(latest)
          : undefined;
        const latestFirst = latest?.queuedMessages?.[0];
        const latestSteer =
          !latestIdle &&
          latest &&
          latestFirst &&
          irgatForSession(latest.id) &&
          canSteerQueuedHead(latest) &&
          canSteerHarness(latest.harness) &&
          !consumeOperatorCommand(latestFirst.text).matched
            ? latestFirst
            : undefined;
        const head = latestIdle ?? latestSteer;
        if (
          !latest ||
          !head ||
          head.id !== next.id ||
          (!latest.busy && providerOnHold(latest))
        ) {
          queueDispatchingRef.current.delete(session.id);
          return;
        }
        const steering = latest.busy;
        if (steering)
          setSessions((prev) =>
            prev.map((entry) =>
              entry.id === session.id
                ? { ...entry, sendingQueuedMessageId: head.id }
                : entry,
            ),
          );
        try {
          const accepted = await submitSession(
            session.id,
            head.text,
            head.attachments,
            {
              queuedMessageId: head.id,
              followUpBehavior: steering ? "steer" : undefined,
              noteCard: head.noteCard,
              handoffCard: head.handoffCard,
              intent: head.intent,
              ...(head.irgatSessionCompletion
                ? {
                    irgatSessionCompletion: head.irgatSessionCompletion,
                    appRequestId: head.id,
                  }
                : {}),
            },
          );
          // A preflight rejection must not repeatedly retry or hide the message.
          if (!accepted && irgatForSession(session.id)) {
            const current = sessionsRef.current.find(
              (entry) => entry.id === session.id,
            );
            if (
              current &&
              (steering
                ? canSteerQueuedHead(current) &&
                  current.queuedMessages?.[0]?.id === head.id
                : dispatchableQueuedMessage(current)?.id === head.id)
            ) {
              setSessions((prev) =>
                prev.map((entry) =>
                  entry.id === session.id
                    ? {
                        ...entry,
                        queueStatus: "paused",
                        queuedMessages: entry.queuedMessages?.map((message) =>
                          message.id === head.id
                            ? {
                                ...message,
                                error:
                                  "Delivery is unavailable. Retry when the agent is ready.",
                              }
                            : message,
                        ),
                      }
                    : entry,
                ),
              );
            }
          }
          if (accepted || steering)
            setQueueDispatchVersion((value) => value + 1);
        } catch (error) {
          setSessions((prev) =>
            prev.map((entry) =>
              entry.id === session.id
                ? {
                    ...entry,
                    queueStatus: "paused",
                    queuedMessages: entry.queuedMessages?.map((message) =>
                      message.id === head.id
                        ? {
                            ...message,
                            error:
                              error instanceof Error
                                ? error.message
                                : String(error),
                          }
                        : message,
                    ),
                  }
                : entry,
            ),
          );
        } finally {
          queueDispatchingRef.current.delete(session.id);
          if (steering)
            setSessions((prev) =>
              prev.map((entry) =>
                entry.id === session.id
                  ? { ...entry, sendingQueuedMessageId: undefined }
                  : entry,
              ),
            );
        }
      }, 0),
    );
  }
  return () => {
    for (const timer of timers) window.clearTimeout(timer);
    for (const id of scheduled) queueDispatchingRef.current.delete(id);
  };
}
