import { useMemo, useRef, useState } from "react";
import type { Session } from "../../sessions/model/session";
import type { UserQuestionReply } from "../../sessions/model/userQuestion";
import {
  approvalAsk,
  questionAsk,
  voiceLang,
  type VoiceAsk,
} from "../model/voiceAsk";
import { loadVoiceSettings } from "../model/voiceSettings";

type Collected = Map<string, { ids: string[]; custom?: string } | "skip">;

/**
 * What the agent waits on the user for, as voice mode asks it: a step to
 * approve first, then a question card, one question at a time.
 */
export function useVoiceAsk(
  session: Pick<Session, "blocks" | "pendingQuestion" | "worktreeRemoved">,
  agentName: string | undefined,
  approve: (requestId: number, decision: "allow" | "deny") => void,
  answer: (requestId: number, reply: UserQuestionReply) => void,
): VoiceAsk | null {
  const [answered, setAnswered] = useState(0);
  const collected = useRef<{ requestId: number; answers: Collected } | null>(null);
  const callbacks = useRef({ approve, answer });
  callbacks.current = { approve, answer };
  return useMemo((): VoiceAsk | null => {
    void answered; // Moves the card on to the next question.
    if (session.worktreeRemoved) return null;
    const lang = voiceLang(loadVoiceSettings().locale);
    const name = agentName ?? (lang === "tr" ? "Ajan" : "The agent");
    const waiting = session.blocks.find(
      (block) => block.approval && !block.approval.decided,
    );
    if (waiting?.approval) {
      const requestId = waiting.approval.requestId;
      return approvalAsk(waiting, name, lang, (decision) =>
        callbacks.current.approve(requestId, decision),
      );
    }
    const pending = session.pendingQuestion;
    if (!pending) return null;
    if (collected.current?.requestId !== pending.requestId)
      collected.current = { requestId: pending.requestId, answers: new Map() };
    const ask = questionAsk(pending, name, lang, collected.current.answers, (reply) =>
      callbacks.current.answer(pending.requestId, reply),
    );
    if (!ask) return null;
    return {
      ...ask,
      answer: (spoken) => {
        const again = ask.answer(spoken);
        setAnswered((count) => count + 1);
        return again;
      },
    };
  }, [
    agentName,
    answered,
    session.blocks,
    session.pendingQuestion,
    session.worktreeRemoved,
  ]);
}
