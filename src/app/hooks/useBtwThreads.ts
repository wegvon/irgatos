import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  btwTurnHarness,
  replaceBtwThread,
  supportsBtwHarness,
} from "../../features/sessions/model/btw";
import { harnessForTurn } from "../../features/sessions/model/secondOpinion";
import type {
  Block,
  BtwThread,
  HarnessId,
  Session,
} from "../../features/sessions/model/session";
import { stopHarnessTextPrompts } from "../../integrations/harness";
import {
  changeSideQuestionModel,
  retrySideQuestion,
  runSideQuestion,
  stopSideQuestion,
  submitSideQuestion,
} from "../controllers/sessionController";

type BtwUpdate = (thread: BtwThread | undefined) => BtwThread | undefined;

/** Applies `update` to one side thread on a user block; null when nothing changed. */
export function withBtwThreadUpdate(
  sessions: readonly Session[],
  sessionId: string,
  userBlockId: string,
  threadId: string,
  update: BtwUpdate,
): { next: Session[]; updated: Session } | null {
  let updated: Session | undefined;
  const next = sessions.map((session) => {
    if (session.id !== sessionId) return session;
    const blockIndex = session.blocks.findIndex(
      (block) => block.id === userBlockId && block.role === "user",
    );
    if (blockIndex < 0) return session;
    const block = session.blocks[blockIndex];
    const current = block.btwThreads?.find((thread) => thread.id === threadId);
    const nextThread = update(current);
    if (!nextThread) return session;
    const nextBlock = current
      ? replaceBtwThread(block, nextThread)
      : {
          ...block,
          btwThreads: [...(block.btwThreads ?? []), nextThread],
        };
    const blocks = session.blocks.slice();
    blocks[blockIndex] = nextBlock;
    updated = { ...session, blocks };
    return updated;
  });
  return updated ? { next, updated } : null;
}

/** Drops one side thread from a user block; null when it was not there. */
export function withoutBtwThread(
  sessions: readonly Session[],
  sessionId: string,
  userBlockId: string,
  threadId: string,
): { next: Session[]; updated: Session } | null {
  let updated: Session | undefined;
  const next = sessions.map((session) => {
    if (session.id !== sessionId) return session;
    const blockIndex = session.blocks.findIndex(
      (block) => block.id === userBlockId && block.role === "user",
    );
    if (blockIndex < 0) return session;
    const block = session.blocks[blockIndex];
    const threads = block.btwThreads ?? [];
    if (!threads.some((thread) => thread.id === threadId)) return session;
    const nextThreads = threads.filter((thread) => thread.id !== threadId);
    const nextBlock = {
      ...block,
      btwThreads: nextThreads.length > 0 ? nextThreads : undefined,
    };
    const blocks = session.blocks.slice();
    blocks[blockIndex] = nextBlock;
    updated = { ...session, blocks };
    return updated;
  });
  return updated ? { next, updated } : null;
}

type Options = {
  sessions: Session[];
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  persistSession: (session: Session | undefined) => void;
};

/** "By the way" side questions asked beside a turn, and their in-flight requests. */
export function useBtwThreads({
  sessions,
  sessionsRef,
  setSessions,
  persistSession,
}: Options) {
  const btwRequestsRef = useRef(
    new Map<string, { sessionId: string; controller: AbortController }>(),
  );

  useEffect(() => {
    const liveSessionIds = new Set(sessions.map((session) => session.id));
    for (const [key, request] of btwRequestsRef.current) {
      if (liveSessionIds.has(request.sessionId)) continue;
      request.controller.abort();
      btwRequestsRef.current.delete(key);
    }
  }, [sessions]);

  useEffect(
    () => () => {
      for (const request of btwRequestsRef.current.values()) {
        request.controller.abort();
      }
      btwRequestsRef.current.clear();
      void stopHarnessTextPrompts();
    },
    [],
  );

  const commit = useCallback(
    (result: { next: Session[]; updated: Session } | null) => {
      if (!result) return undefined;
      sessionsRef.current = result.next;
      setSessions(result.next);
      persistSession(result.updated);
      return result.updated;
    },
    [persistSession, sessionsRef, setSessions],
  );

  const updateBtwThread = useCallback(
    (
      sessionId: string,
      userBlockId: string,
      threadId: string,
      update: BtwUpdate,
    ): Session | undefined =>
      commit(
        withBtwThreadUpdate(
          sessionsRef.current,
          sessionId,
          userBlockId,
          threadId,
          update,
        ),
      ),
    [commit, sessionsRef],
  );

  const removeBtwThread = useCallback(
    (
      sessionId: string,
      userBlockId: string,
      threadId: string,
    ): Session | undefined =>
      commit(
        withoutBtwThread(sessionsRef.current, sessionId, userBlockId, threadId),
      ),
    [commit, sessionsRef],
  );

  const runBtwRequest = useCallback(
    (input: {
      sessionId: string;
      userBlockId: string;
      source: Session;
      thread: BtwThread;
      harness: HarnessId;
    }) => runSideQuestion({ updateBtwThread, btwRequestsRef }, input),
    [updateBtwThread],
  );

  const onBtwSubmit = useCallback(
    (
      sessionId: string,
      turn: Block[],
      threadId: string,
      messageId: string,
      text: string,
      model?: string,
      modelSettings?: Record<string, string>,
    ) =>
      submitSideQuestion(
        { sessionsRef, updateBtwThread, runBtwRequest },
        sessionId,
        turn,
        threadId,
        messageId,
        text,
        model,
        modelSettings,
      ),
    [runBtwRequest, sessionsRef, updateBtwThread],
  );

  const onBtwModelChange = useCallback(
    (
      sessionId: string,
      turn: Block[],
      threadId: string,
      model: string,
      modelSettings: Record<string, string>,
    ) =>
      changeSideQuestionModel(
        { sessionsRef, updateBtwThread },
        sessionId,
        turn,
        threadId,
        model,
        modelSettings,
      ),
    [sessionsRef, updateBtwThread],
  );

  const onBtwDelete = useCallback(
    (sessionId: string, turn: Block[], threadId: string) => {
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
        !sourceUserId
      ) {
        return;
      }
      const requestKey = `${sessionId}:${threadId}`;
      btwRequestsRef.current.get(requestKey)?.controller.abort();
      btwRequestsRef.current.delete(requestKey);
      removeBtwThread(sessionId, sourceUserId, threadId);
    },
    [removeBtwThread, sessionsRef],
  );

  // Stopping keeps whatever the side answer had streamed, like stopping a
  // main turn, and leaves the thread ready for the next question.
  const onBtwStop = useCallback(
    (sessionId: string, turn: Block[], threadId: string) =>
      stopSideQuestion(
        { btwRequestsRef, updateBtwThread },
        sessionId,
        turn,
        threadId,
      ),
    [updateBtwThread],
  );

  const onBtwRetry = useCallback(
    (sessionId: string, turn: Block[], threadId: string) =>
      retrySideQuestion(
        { sessionsRef, updateBtwThread, runBtwRequest },
        sessionId,
        turn,
        threadId,
      ),
    [runBtwRequest, sessionsRef, updateBtwThread],
  );

  return { onBtwSubmit, onBtwModelChange, onBtwDelete, onBtwStop, onBtwRetry };
}
