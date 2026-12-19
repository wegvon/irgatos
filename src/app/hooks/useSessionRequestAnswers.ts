import { useCallback, useEffect, useRef } from "react";
import { remoteProjectFor } from "../../features/connections/model/remoteProjects";
import {
  answerRemoteRunning,
  remoteRunningTarget,
} from "../../features/connections/model/remoteRunningSessions";
import { remoteSessionActions } from "../../features/connections/model/remoteSessionActions";
import { irgatForSession, irgatLook } from "../../features/irgats/model/irgat";
import { respondSessionQuestion } from "../../features/local-engine/model/localEngineRouting";
import { answerTextQuestion } from "../../features/sessions/model/interactiveQuestion";
import {
  sessionDisplayTitle,
  type Session,
} from "../../features/sessions/model/session";
import {
  deskSessionsChanged,
  registerDesk,
} from "../../features/voice/model/waitingDesk";
import {
  keepHarnessQuestionOpen,
  type ApprovalAnswer,
  type UserQuestionReply,
} from "../../integrations/harness";
import { answerApproval } from "../controllers/sessionController";
import { useIrgatApprovalRules } from "./useIrgatApprovalRules";

type SessionRequestAnswersOptions = Parameters<typeof answerApproval>[0] & {
  sessions: Session[];
  promptableSessions: Session[];
};

/**
 * Answers to what a turn asks the user: tool approvals (an Irgat's own rules
 * settle some first), questions, and the voice desk that reads both out.
 */
export function useSessionRequestAnswers({
  sessions,
  promptableSessions,
  remoteRunningRef,
  sessionsRef,
  decideIrgatBlockRef,
  appendLiveRef,
  submitSessionRef,
  setRuntimeMode,
}: SessionRequestAnswersOptions) {
  const onApproval = useCallback(
    (sessionId: string, requestId: number, decision: ApprovalAnswer) =>
      answerApproval(
        {
          remoteRunningRef,
          sessionsRef,
          decideIrgatBlockRef,
          appendLiveRef,
          submitSessionRef,
          setRuntimeMode,
        },
        sessionId,
        requestId,
        decision,
      ),
    [
      appendLiveRef,
      decideIrgatBlockRef,
      remoteRunningRef,
      sessionsRef,
      setRuntimeMode,
      submitSessionRef,
    ],
  );

  // What an Irgat's rules settle never reaches the user; a step left to
  // them is turned down and noted in the chat once the turn ends.
  useIrgatApprovalRules(sessions, (session, block, decision) => {
    onApproval(
      session.id,
      block.approval!.requestId,
      decision === "allow" ? "allow" : "deny",
    );
    if (decision === "handoff")
      appendLiveRef.current(session.id, {
        id: crypto.randomUUID(),
        role: "system",
        text: `Left for you: ${block.tool?.title || block.text}. Your rules for this Irgat hand this kind of step to you.`,
      });
  });

  const onQuestionReply = useCallback(
    (sessionId: string, requestId: number, reply: UserQuestionReply) => {
      if (answerTextQuestion(sessionsRef.current, sessionId, requestId, reply, submitSessionRef.current))
        return;
      if (remoteRunningTarget(sessionId)) {
        void answerRemoteRunning(remoteRunningRef.current, sessionId, {
          type: "answer",
          requestId,
          reply,
        }).catch(() => {});
        return;
      }
      const session = sessionsRef.current.find((s) => s.id === sessionId);
      if (!session || session.worktreeRemoved) return;
      if (remoteProjectFor(session.cwd)) {
        remoteSessionActions(sessionId)?.answer(requestId, reply);
        return;
      }
      respondSessionQuestion(session.harness, sessionId, requestId, reply);
    },
    [remoteRunningRef, sessionsRef, submitSessionRef],
  );

  // Voice mode's "bekleyen ne var" round answers requests in any session.
  const deskActions = useRef({ onApproval, onQuestionReply });
  deskActions.current = { onApproval, onQuestionReply };
  useEffect(
    () =>
      registerDesk({
        sessions: () => sessionsRef.current,
        approve: (sessionId, requestId, decision) =>
          deskActions.current.onApproval(sessionId, requestId, decision),
        reply: (sessionId, requestId, reply) =>
          deskActions.current.onQuestionReply(sessionId, requestId, reply),
        name: (session) => {
          const irgat = irgatForSession(session.id);
          return irgat
            ? irgatLook(irgat).name
            : `“${sessionDisplayTitle(session.title, session.harness)}”`;
        },
      }),
    [sessionsRef],
  );
  useEffect(() => deskSessionsChanged(), [promptableSessions]);

  const onQuestionInteraction = useCallback(
    (sessionId: string, requestId: number) => {
      const session = sessionsRef.current.find((s) => s.id === sessionId);
      if (session && remoteProjectFor(session.cwd)) return;
      if (session && !session.worktreeRemoved)
        keepHarnessQuestionOpen(session.harness, sessionId, requestId);
    },
    [sessionsRef],
  );

  return { onApproval, onQuestionReply, onQuestionInteraction };
}
