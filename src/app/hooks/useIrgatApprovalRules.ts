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
 * The approval blocks to answer now: each once, by its own block id. Request
 * ids start again at 1 whenever a provider process restarts, a chat rotates
 * or a Local Engine turn begins, so they cannot tell two approvals apart.
 * Ids of blocks no longer waiting are dropped, so the set stays small.
 */
export function newRuledApprovals(
  sessions: readonly Session[],
  answered: Set<string>,
  irgats = listIrgats(),
  chiefId = mainIrgatId(),
): { session: Session; block: Block; decision: "allow" | "handoff" }[] {
  const waiting = new Set<string>();
  for (const session of sessions)
    for (const block of session.blocks)
      if (block.approval && !block.approval.decided) waiting.add(block.id);
  for (const id of answered) if (!waiting.has(id)) answered.delete(id);
  if (!irgats.some((irgat) => irgat.rules)) return [];
  const due: { session: Session; block: Block; decision: "allow" | "handoff" }[] = [];
  for (const session of sessions) {
    const rules = irgatRulesFor(session, irgats);
    const scope = irgatPathScopeFor(session, chiefId, irgats);
    for (const { block, decision } of ruledApprovals(session, rules, scope)) {
      if (answered.has(block.id)) continue;
      answered.add(block.id);
      due.push({ session, block, decision });
    }
  }
  return due;
}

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
    for (const { session, block, decision } of newRuledApprovals(sessions, answered.current))
      answerRef.current(session, block, decision);
  }, [sessions]);
}
