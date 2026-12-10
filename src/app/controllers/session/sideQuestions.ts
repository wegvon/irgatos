import type { RefObject } from "react";
import {
  resolveModel,
  nativeModelId,
  preferredModelSettings,
} from "../../../features/sessions/model/models";
import type {
  Block,
  HarnessId,
  Session,
  BtwThread,
} from "../../../features/sessions/model/session";
import { harnessForTurn } from "../../../features/sessions/model/secondOpinion";
import {
  sealBtwResponseBlocks,
  supportsBtwHarness,
  btwTurnHarness,
} from "../../../features/sessions/model/btw";

export type SubmitSideQuestionContext = {
  sessionsRef: RefObject<Session[]>;
  updateBtwThread: (
    sessionId: string,
    userBlockId: string,
    threadId: string,
    update: (thread: BtwThread | undefined) => BtwThread | undefined,
  ) => Session | undefined;
  runBtwRequest: (input: {
    sessionId: string;
    userBlockId: string;
    source: Session;
    thread: BtwThread;
    harness: HarnessId;
  }) => void;
};

export function submitSideQuestion(
  ctx: SubmitSideQuestionContext,
  sessionId: string,
  turn: Block[],
  threadId: string,
  messageId: string,
  text: string,
  model?: string,
  modelSettings?: Record<string, string>,
) {
  const { sessionsRef, updateBtwThread, runBtwRequest } = ctx;
  const source = sessionsRef.current.find(
    (session) => session.id === sessionId,
  );
  const sourceUserId = turn.find((block) => block.role === "user")?.id;
  const sourceEndBlockId = turn[turn.length - 1]?.id;
  const turnHarness = source
    ? harnessForTurn(source.blocks, turn, source.harness)
    : undefined;
  const turnModel = turn.find((block) => block.role === "user")?.turnModel?.id;
  const sourceBlockEarly = source?.blocks.find(
    (block) => block.id === sourceUserId && block.role === "user",
  );
  const existingEarly = sourceBlockEarly?.btwThreads?.find(
    (thread) => thread.id === threadId,
  );
  const requestHarness = source
    ? supportsBtwHarness(turnHarness)
      ? turnHarness
      : (existingEarly?.harness ??
        btwTurnHarness(source.blocks, turn, source.harness))
    : undefined;
  if (
    !source ||
    !supportsBtwHarness(requestHarness) ||
    source.worktreeRemoved ||
    !sourceUserId ||
    !sourceEndBlockId
  ) {
    return false;
  }
  const sourceBlock = sourceBlockEarly;
  if (!sourceBlock) return false;
  const existing = existingEarly;
  const selectedModel =
    model?.trim() ||
    existing?.model ||
    turnModel ||
    nativeModelId(source.model).trim();
  const selectedModelSettings =
    modelSettings ??
    existing?.modelSettings ??
    preferredModelSettings(
      resolveModel(requestHarness!, selectedModel || source.model),
      source.modelSettings,
    );
  if (existing?.status === "running") return false;
  if (existing && existing.sourceEndBlockId !== sourceEndBlockId) {
    return false;
  }
  const now = Date.now();
  const thread: BtwThread = existing
    ? {
        ...existing,
        harness: existing.harness ?? turnHarness,
        model: selectedModel || undefined,
        modelSettings: selectedModelSettings,
        status: "running",
        updatedAt: now,
        error: undefined,
        pendingBlocks: [],
        messages: [
          ...existing.messages,
          { id: messageId, role: "user", text, createdAt: now },
        ],
      }
    : {
        id: threadId,
        sourceEndBlockId,
        createdAt: now,
        updatedAt: now,
        status: "running",
        pendingBlocks: [],
        harness: requestHarness,
        ...(selectedModel ? { model: selectedModel } : {}),
        modelSettings: selectedModelSettings,
        messages: [{ id: messageId, role: "user", text, createdAt: now }],
      };
  const updated = updateBtwThread(
    sessionId,
    sourceUserId,
    threadId,
    () => thread,
  );
  if (!updated) return false;
  runBtwRequest({
    sessionId,
    userBlockId: sourceUserId,
    source,
    thread,
    harness: thread.harness ?? requestHarness!,
  });
  return true;
}

export type RetrySideQuestionContext = {
  sessionsRef: RefObject<Session[]>;
  updateBtwThread: (
    sessionId: string,
    userBlockId: string,
    threadId: string,
    update: (thread: BtwThread | undefined) => BtwThread | undefined,
  ) => Session | undefined;
  runBtwRequest: (input: {
    sessionId: string;
    userBlockId: string;
    source: Session;
    thread: BtwThread;
    harness: HarnessId;
  }) => void;
};

export function retrySideQuestion(
  ctx: RetrySideQuestionContext,
  sessionId: string,
  turn: Block[],
  threadId: string,
) {
  const { sessionsRef, updateBtwThread, runBtwRequest } = ctx;
  const source = sessionsRef.current.find(
    (session) => session.id === sessionId,
  );
  const sourceUserId = turn.find((block) => block.role === "user")?.id;
  const turnHarness = source
    ? harnessForTurn(source.blocks, turn, source.harness)
    : undefined;
  const sourceBlock = source?.blocks.find(
    (block) => block.id === sourceUserId && block.role === "user",
  );
  const existing = sourceBlock?.btwThreads?.find(
    (thread) => thread.id === threadId,
  );
  const threadHarness = source
    ? (existing?.harness ??
      btwTurnHarness(source.blocks, turn, source.harness) ??
      turnHarness)
    : undefined;
  if (
    !source ||
    !supportsBtwHarness(threadHarness) ||
    source.worktreeRemoved ||
    !sourceUserId
  ) {
    return;
  }
  if (!sourceBlock || !existing || existing.status !== "error") return;
  const thread: BtwThread = {
    ...existing,
    status: "running",
    updatedAt: Date.now(),
    error: undefined,
    pendingBlocks: [],
  };
  const updated = updateBtwThread(
    sessionId,
    sourceUserId,
    threadId,
    () => thread,
  );
  if (!updated) return;
  runBtwRequest({
    sessionId,
    userBlockId: sourceUserId,
    source: updated,
    thread,
    harness: thread.harness ?? threadHarness!,
  });
}

export type StopSideQuestionContext = {
  btwRequestsRef: RefObject<
    Map<string, { sessionId: string; controller: AbortController }>
  >;
  updateBtwThread: (
    sessionId: string,
    userBlockId: string,
    threadId: string,
    update: (thread: BtwThread | undefined) => BtwThread | undefined,
  ) => Session | undefined;
};

export function stopSideQuestion(
  ctx: StopSideQuestionContext,
  sessionId: string,
  turn: Block[],
  threadId: string,
) {
  const { btwRequestsRef, updateBtwThread } = ctx;
  const sourceUserId = turn.find((block) => block.role === "user")?.id;
  if (!sourceUserId) return;
  const key = `${sessionId}:${threadId}`;
  btwRequestsRef.current.get(key)?.controller.abort();
  btwRequestsRef.current.delete(key);
  updateBtwThread(sessionId, sourceUserId, threadId, (thread) => {
    if (!thread || thread.status !== "running") return thread;
    const harness = thread.harness;
    const userMessageId =
      thread.messages[thread.messages.length - 1]?.id ?? thread.id;
    const pending = thread.pendingBlocks ?? [];
    const blocks =
      pending.length > 0 && harness
        ? sealBtwResponseBlocks(
            pending,
            harness,
            thread.model ?? "",
            userMessageId,
          )
        : [];
    const text = blocks
      .filter((block) => block.role === "assistant")
      .map((block) => block.text)
      .join("\n\n")
      .trim();
    const now = Date.now();
    return {
      ...thread,
      status: "ready",
      updatedAt: now,
      pendingBlocks: undefined,
      error: undefined,
      messages: blocks.length
        ? [
            ...thread.messages,
            {
              id: crypto.randomUUID(),
              role: "assistant",
              text,
              createdAt: now,
              blocks,
            },
          ]
        : thread.messages,
    };
  });
}

export type ChangeSideQuestionModelContext = {
  sessionsRef: RefObject<Session[]>;
  updateBtwThread: (
    sessionId: string,
    userBlockId: string,
    threadId: string,
    update: (thread: BtwThread | undefined) => BtwThread | undefined,
  ) => Session | undefined;
};

export function changeSideQuestionModel(
  ctx: ChangeSideQuestionModelContext,
  sessionId: string,
  turn: Block[],
  threadId: string,
  model: string,
  modelSettings: Record<string, string>,
) {
  const { sessionsRef, updateBtwThread } = ctx;
  const source = sessionsRef.current.find(
    (session) => session.id === sessionId,
  );
  const sourceUserId = turn.find((block) => block.role === "user")?.id;
  const turnHarness = source
    ? harnessForTurn(source.blocks, turn, source.harness)
    : undefined;
  const nextModel = model.trim();
  const sourceBlock = source?.blocks.find(
    (block) => block.id === sourceUserId && block.role === "user",
  );
  const threadHarness = source
    ? (sourceBlock?.btwThreads?.find((thread) => thread.id === threadId)
        ?.harness ??
      btwTurnHarness(source.blocks, turn, source.harness) ??
      turnHarness)
    : undefined;
  if (
    !source ||
    !supportsBtwHarness(threadHarness) ||
    source.worktreeRemoved ||
    !sourceUserId ||
    !nextModel
  ) {
    return;
  }
  updateBtwThread(sessionId, sourceUserId, threadId, (thread) =>
    thread
      ? {
          ...thread,
          model: nextModel,
          modelSettings,
          updatedAt: Date.now(),
        }
      : undefined,
  );
}
