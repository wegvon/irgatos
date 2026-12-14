import {
  respondHarnessApproval,
  respondHarnessQuestion,
  steerHarnessTurn,
  TurnNotReadyError,
  type ApprovalDecision,
} from "../../../integrations/harness";
import type { UserQuestionReply } from "../../sessions/model/userQuestion";
import { localEngineTransport } from "./localEngineTransport";

/** The in-window harness calls, sent to the local engine instead while it
 * runs the chat's turn. */
export function steerSessionTurn(
  input: Parameters<typeof steerHarnessTurn>[0],
): Promise<void> {
  const engine = localEngineTransport();
  if (!engine.owns(input.sessionId)) return steerHarnessTurn(input);
  return engine
    .steer(input.sessionId, input.text, input.attachments ?? [])
    .then((sent) => {
      // The engine has not started the run yet: keep the message for later.
      if (!sent) throw new TurnNotReadyError();
    });
}

export function respondSessionApproval(
  ...args: Parameters<typeof respondHarnessApproval>
): void {
  const [harness, sessionId, requestId, decision, always] = args;
  if (
    !localEngineTransport().approve(
      sessionId,
      requestId,
      decision as ApprovalDecision,
    )
  )
    respondHarnessApproval(harness, sessionId, requestId, decision, always);
}

export function respondSessionQuestion(
  ...args: Parameters<typeof respondHarnessQuestion>
): void {
  const [harness, sessionId, requestId, reply] = args;
  if (
    !localEngineTransport().answer(
      sessionId,
      requestId,
      reply as UserQuestionReply,
    )
  )
    respondHarnessQuestion(harness, sessionId, requestId, reply);
}
