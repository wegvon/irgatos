import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Session } from "../../sessions/model/session";
import type { UserQuestionReply } from "../../sessions/model/userQuestion";
import {
  approvalAsk,
  questionAsk,
  voiceLang,
  type VoiceAsk,
} from "../model/voiceAsk";
import { loadVoiceSettings } from "../model/voiceSettings";
import {
  deskActive,
  deskApprove,
  deskCommand,
  deskIntro,
  deskItems,
  deskReply,
  deskVersion,
  noteAsked,
  subscribeDesk,
  type DeskItem,
} from "../model/waitingDesk";

type Collected = Map<string, { ids: string[]; custom?: string } | "skip">;

type Lang = ReturnType<typeof voiceLang>;

/**
 * One item of a "bekleyen ne var" round, from another session: asked like the
 * session's own, with the round's own commands ("sonra", "yeter") on top.
 */
function deskAsk(
  item: DeskItem,
  total: number,
  lang: Lang,
  collected: Collected,
  bump: () => void,
): VoiceAsk | null {
  let line: string | null = null;
  let ask: VoiceAsk | null = null;
  if (item.request.kind === "approval") {
    const requestId = item.request.requestId;
    const block = item.session.blocks.find(
      (entry) => entry.approval?.requestId === requestId && !entry.approval.decided,
    );
    if (!block) return null;
    ask = approvalAsk(block, item.name, lang, (decision) => {
      line = deskApprove(item, decision, lang);
    });
  } else {
    ask = questionAsk(item.request.prompt, item.name, lang, collected, (reply) => {
      line = deskReply(item, reply, lang);
    });
  }
  if (!ask) return null;
  const base = ask;
  const intro = deskIntro(lang, total);
  return {
    id: `desk:${item.key}:${base.id}`,
    text: intro ? `${intro} ${base.text}` : base.text,
    answer: (spoken) => {
      noteAsked(item.key);
      const command = deskCommand(spoken, item, lang);
      if (command) {
        bump();
        return command;
      }
      line = null;
      const again = base.answer(spoken);
      bump();
      return again ?? line;
    },
  };
}

/**
 * What the agent waits on the user for, as voice mode asks it: a step to
 * approve first, then a question card, one question at a time. During a
 * "bekleyen ne var" round, other sessions' requests follow once this
 * session's own are settled.
 */
export function useVoiceAsk(
  session: Pick<Session, "id" | "blocks" | "pendingQuestion" | "worktreeRemoved">,
  agentName: string | undefined,
  approve: (requestId: number, decision: "allow" | "deny") => void,
  answer: (requestId: number, reply: UserQuestionReply) => void,
): VoiceAsk | null {
  const [answered, setAnswered] = useState(0);
  const collected = useRef<{ requestId: number; answers: Collected } | null>(null);
  const deskCollected = useRef<{ key: string; answers: Collected } | null>(null);
  const desk = useSyncExternalStore(subscribeDesk, deskVersion, deskVersion);
  const callbacks = useRef({ approve, answer });
  callbacks.current = { approve, answer };
  return useMemo((): VoiceAsk | null => {
    void answered; // Moves the card on to the next question.
    void desk; // A round started, moved on, or ended.
    const lang = voiceLang(loadVoiceSettings().locale);
    const fromDesk = (): VoiceAsk | null => {
      if (!deskActive()) return null;
      const items = deskItems().filter((item) => item.session.id !== session.id);
      const item = items[0];
      if (!item) return null;
      if (deskCollected.current?.key !== item.key)
        deskCollected.current = { key: item.key, answers: new Map() };
      return deskAsk(item, items.length, lang, deskCollected.current.answers, () =>
        setAnswered((count) => count + 1),
      );
    };
    if (session.worktreeRemoved) return fromDesk();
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
    if (!pending) return fromDesk();
    if (collected.current?.requestId !== pending.requestId)
      collected.current = { requestId: pending.requestId, answers: new Map() };
    const ask = questionAsk(pending, name, lang, collected.current.answers, (reply) =>
      callbacks.current.answer(pending.requestId, reply),
    );
    if (!ask) return fromDesk();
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
    desk,
    session.id,
    session.blocks,
    session.pendingQuestion,
    session.worktreeRemoved,
  ]);
}
