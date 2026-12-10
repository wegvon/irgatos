import { useEffect, useRef } from "react";
import { listIrgats } from "../../features/irgats/model/irgat";
import {
  irgatPathScopeFor,
  irgatRulesFor,
  ruledApprovals,
} from "../../features/irgats/model/irgatRules";
import { mainIrgatId } from "../../features/irgats/model/mainIrgat";
import type { Block, Session } from "../../features/sessions/model/session";

/**
 * Answers the approvals an Irgat's rules cover as soon as they appear, so the
 * user is only asked what the rules leave to them. Each request is answered
 * once; one the user already answered is left alone.
 */
export function useIrgatApprovalRules(
  sessions: readonly Session[],
  answer: (
    session: Session,
    block: Block,
    decision: "allow" | "handoff",
  ) => void,
) {
  const answered = useRef(new Set<string>());
  const answerRef = useRef(answer);
  answerRef.current = answer;
  useEffect(() => {
    const irgats = listIrgats();
    if (!irgats.some((irgat) => irgat.rules)) return;
    const chiefId = mainIrgatId();
    for (const session of sessions) {
      const rules = irgatRulesFor(session, irgats);
      const scope = irgatPathScopeFor(session, chiefId, irgats);
      for (const { block, decision } of ruledApprovals(session, rules, scope)) {
        const key = `${session.id}:${block.approval!.requestId}`;
        if (answered.current.has(key)) continue;
        answered.current.add(key);
        answerRef.current(session, block, decision);
      }
    }
  }, [sessions]);
}
