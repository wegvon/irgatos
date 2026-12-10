import type { RefObject } from "react";
import { runHarnessTextPrompt } from "../../../integrations/harness";
import { nativeModelId } from "../../../features/sessions/model/models";
import {
  type HarnessId,
  type Session,
  sessionWorkCwd,
  HARNESS_TITLE,
  type BtwThread,
} from "../../../features/sessions/model/session";
import { isIrgatSession } from "../../../features/irgats/model/irgat";
import {
  applyBtwHarnessEvent,
  buildBtwPrompt,
  sealBtwResponseBlocks,
  supportsBtwHarness,
} from "../../../features/sessions/model/btw";

export type RunSideQuestionContext = {
  updateBtwThread: (
    sessionId: string,
    userBlockId: string,
    threadId: string,
    update: (thread: BtwThread | undefined) => BtwThread | undefined,
  ) => Session | undefined;
  btwRequestsRef: RefObject<
    Map<string, { sessionId: string; controller: AbortController }>
  >;
};

export function runSideQuestion(
  ctx: RunSideQuestionContext,
  input: {
    sessionId: string;
    userBlockId: string;
    source: Session;
    thread: BtwThread;
    harness: HarnessId;
  },
) {
  const { updateBtwThread, btwRequestsRef } = ctx;
  const harness = input.harness;
  if (!supportsBtwHarness(harness)) return;
  const cwd = sessionWorkCwd(input.source);
  const model = nativeModelId(input.thread.model ?? input.source.model).trim();
  if (!cwd || cwd === "~") {
    updateBtwThread(
      input.sessionId,
      input.userBlockId,
      input.thread.id,
      (thread) =>
        thread
          ? {
              ...thread,
              status: "error",
              updatedAt: Date.now(),
              error:
                "A project working directory is required for this question.",
            }
          : undefined,
    );
    return;
  }
  if (!model && harness === "codex") {
    updateBtwThread(
      input.sessionId,
      input.userBlockId,
      input.thread.id,
      (thread) =>
        thread
          ? {
              ...thread,
              status: "error",
              updatedAt: Date.now(),
              error: "The selected Codex model is unavailable.",
            }
          : undefined,
    );
    return;
  }

  let prompt: string;
  try {
    prompt = buildBtwPrompt({
      blocks: input.source.blocks,
      thread: input.thread,
      cwd,
    });
  } catch (error) {
    updateBtwThread(
      input.sessionId,
      input.userBlockId,
      input.thread.id,
      (thread) =>
        thread
          ? {
              ...thread,
              status: "error",
              updatedAt: Date.now(),
              error:
                error instanceof Error
                  ? error.message
                  : "The completed turn is no longer available.",
            }
          : undefined,
    );
    return;
  }

  const key = `${input.sessionId}:${input.thread.id}`;
  btwRequestsRef.current.get(key)?.controller.abort();
  const controller = new AbortController();
  btwRequestsRef.current.set(key, {
    sessionId: input.sessionId,
    controller,
  });

  const userMessageId =
    input.thread.messages[input.thread.messages.length - 1]?.id ??
    input.thread.id;
  const responseModel = model || input.source.model;

  void runHarnessTextPrompt({
    harness,
    cwd,
    providerAccountId: input.source.providerAccountId,
    model: model || undefined,
    modelSettings: input.thread.modelSettings ?? input.source.modelSettings,
    ephemeral: false,
    codexStore: isIrgatSession(input.source.id) ? "irgat" : undefined,
    threadId: input.thread.providerThreadId,
    onThreadId: (providerThreadId) => {
      if (controller.signal.aborted) return;
      updateBtwThread(
        input.sessionId,
        input.userBlockId,
        input.thread.id,
        (thread) =>
          thread && thread.providerThreadId !== providerThreadId
            ? {
                ...thread,
                providerThreadId,
                updatedAt: Date.now(),
              }
            : thread,
      );
    },
    onEvent: (event) => {
      if (controller.signal.aborted) return;
      updateBtwThread(
        input.sessionId,
        input.userBlockId,
        input.thread.id,
        (thread) =>
          thread?.status === "running"
            ? {
                ...thread,
                updatedAt: Date.now(),
                pendingBlocks: applyBtwHarnessEvent(
                  thread.pendingBlocks ?? [],
                  event,
                  harness,
                  responseModel,
                  userMessageId,
                ),
              }
            : undefined,
      );
    },
    intent: "plan",
    prompt,
    signal: controller.signal,
  })
    .then((output) => {
      if (controller.signal.aborted) return;
      const text = output.trim();
      if (!text) {
        throw new Error(
          `${HARNESS_TITLE[harness]} returned an empty side answer.`,
        );
      }
      updateBtwThread(
        input.sessionId,
        input.userBlockId,
        input.thread.id,
        (thread) => {
          if (!thread) return undefined;
          const pendingBlocks = thread.pendingBlocks ?? [];
          const blocks =
            pendingBlocks.length > 0
              ? sealBtwResponseBlocks(
                  pendingBlocks,
                  harness,
                  responseModel,
                  userMessageId,
                )
              : undefined;
          return {
            ...thread,
            status: "ready",
            updatedAt: Date.now(),
            pendingBlocks: undefined,
            messages: [
              ...thread.messages,
              {
                id: crypto.randomUUID(),
                role: "assistant",
                text,
                createdAt: Date.now(),
                ...(blocks?.length ? { blocks } : {}),
              },
            ],
            error: undefined,
          };
        },
      );
    })
    .catch((error: unknown) => {
      if (controller.signal.aborted) return;
      const message =
        error instanceof Error
          ? error.message
          : `${HARNESS_TITLE[harness]} could not answer this side question.`;
      updateBtwThread(
        input.sessionId,
        input.userBlockId,
        input.thread.id,
        (thread) =>
          thread
            ? {
                ...thread,
                status: "error",
                updatedAt: Date.now(),
                pendingBlocks: undefined,
                error: message,
              }
            : undefined,
      );
    })
    .finally(() => {
      if (btwRequestsRef.current.get(key)?.controller === controller) {
        btwRequestsRef.current.delete(key);
      }
    });
}
