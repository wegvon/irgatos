import type { Session } from "../../../features/sessions/model/session";
import { recordGoalContext } from "../../../features/goals/model/goalContext";
import { recordAdhdContext } from "../../../features/adhd/model/adhdMode";
import { recordPonytailContext } from "../../../features/ponytail/model/ponytailMode";
import { recordStandingPrompt } from "../../../features/sessions/model/standingPrompt";
import {
  irgatContext,
  irgatTurn,
  recordAgentContext,
} from "../../../features/irgats/model/irgatFiles";
import { placeGroupTurnContext } from "../../../features/irgats/model/irgatGroupContext";
import {
  loadIrgatRotation,
  restartRotation,
  saveIrgatRotation,
} from "../../../features/irgats/model/irgatRotation";
import { markMailHintSent } from "../../../features/mail/model/mail";
import type { TurnAppContext, TurnAppContextInput } from "./turnAppContext";
import type { SessionTurnContext } from "./sessionTurnContext";

/**
 * Claude may find the resumed conversation gone and retry in a fresh
 * one: that one gets the whole soul and the chat so far, not just this
 * message. A turn that already starts fresh never needs it.
 */
export function freshTurnText(
  built: TurnAppContext,
  turn: Pick<
    TurnAppContextInput,
    "sessionId" | "current" | "irgat" | "rawCommand" | "irgatRotation"
  >,
): (() => string | undefined) | undefined {
  const { sessionId, current, irgat, rawCommand, irgatRotation } = turn;
  const {
    appContext,
    agentContextAt,
    agentFiles,
    agentLook,
    otherIrgats,
    groupSeat,
    baseText,
  } = built;
  return (
    rawCommand || irgatRotation
      ? undefined
      : () => {
          const context = [...appContext];
          if (agentFiles && agentLook && built.agentPlan && !built.agentPlan.soul) {
            const full = { soul: true, memory: true, state: true };
            const whole = irgatContext(
              agentLook,
              agentFiles,
              full,
              otherIrgats,
            );
            if (whole) {
              if (agentContextAt >= 0) context[agentContextAt] = whole;
              else context.push(whole);
              built.agentPlan = full;
            }
          }
          const restart = restartRotation(
            { blocks: current.blocks },
            irgat ? loadIrgatRotation(sessionId) : undefined,
            Date.now(),
          );
          if (restart && irgat)
            saveIrgatRotation(sessionId, restart.rotation);
          const brief = restart?.brief(irgat ? sessionId : undefined);
          if (irgat)
            return irgatTurn(
              baseText,
              brief ? [brief, ...context] : context,
            );
          if (groupSeat)
            return placeGroupTurnContext(
              baseText,
              brief ? [brief, ...context] : context,
            );
          return [brief, baseText, ...context].filter(Boolean).join("\n\n");
        }
  );
}

/** Records what the provider was handed this turn, so it is not repeated. */
export function recordTurnContext(
  ctx: Pick<SessionTurnContext, "sessionsRef">,
  built: TurnAppContext,
  sessionId: string,
  current: Session,
  providerFailureSeen: boolean,
): void {
  const { sessionsRef } = ctx;
  const {
    mailLink,
    mailHintProvider,
    adhdPlan,
    ponytailPlan,
    goalPlan,
    standingPlan,
    agentFiles,
    handedFiles,
  } = built;
  if (mailLink) markMailHintSent(sessionId, mailHintProvider);
  if (adhdPlan.state && !providerFailureSeen) {
    recordAdhdContext(
      sessionId,
      sessionsRef.current.find((session) => session.id === sessionId)
        ?.providerSessionId ?? current.providerSessionId,
      adhdPlan.state,
    );
  }
  if (ponytailPlan.state && !providerFailureSeen) {
    recordPonytailContext(
      sessionId,
      sessionsRef.current.find((session) => session.id === sessionId)
        ?.providerSessionId ?? current.providerSessionId,
      ponytailPlan.state,
      ponytailPlan.level,
    );
  }
  if (goalPlan.version && !providerFailureSeen)
    recordGoalContext(sessionId, goalPlan.version);
  if (standingPlan.version && !providerFailureSeen) {
    recordStandingPrompt(
      sessionId,
      sessionsRef.current.find((session) => session.id === sessionId)
        ?.providerSessionId ?? current.providerSessionId,
      standingPlan.version,
    );
  }
  if (agentFiles) {
    recordAgentContext(
      sessionId,
      sessionsRef.current.find((session) => session.id === sessionId)
        ?.providerSessionId ?? current.providerSessionId,
      handedFiles ?? agentFiles,
      built.agentPlan,
    );
  }
}
