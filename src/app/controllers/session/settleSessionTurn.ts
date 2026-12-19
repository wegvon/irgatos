import type { ControlOutcome } from "../../../features/orchestration/model/orchestration";
import {
  type TurnIntent,
  sessionWorkCwd,
} from "../../../features/sessions/model/session";
import { holdAccountId } from "../../../features/quotas/model/usageLimitStore";
import { followThroughNudge } from "../../../features/irgats/model/irgatFollowThrough";
import {
  lastTurnMetrics,
  recordUsage,
  turnWeight,
} from "../../../features/quotas/model/irgatUsageShare";
import {
  outsideActionsIn,
  recordOutsideActions,
} from "../../../features/irgats/model/outsideActions";
import type { EditedResendAttempt } from "../../../features/sessions/model/editLastTurn";
import {
  completionGateStatus,
  gateAppliesToTurn,
  loadProjectGate,
  loadSessionGate,
  resolveCompletionGate,
} from "../../../features/sessions/model/completionGate";
import { autoReviewAppliesToTurn } from "../../../features/code-pipeline/model/autoReview";
import { turnAwaitsAnswer } from "../../../features/sessions/model/interactiveQuestion";
import {
  findIrgat,
  isIrgatSession,
  irgatForSession,
  irgatLook,
} from "../../../features/irgats/model/irgat";
import {
  hiddenRunIrgat,
  isHiddenRun,
} from "../../../features/irgats/model/irgatHabits";
import { owningIrgatId } from "../../../features/irgats/model/irgatContextScope";
import type { SubmitOptions } from "./sessionHelpers";
import type { SessionTurnContext } from "./sessionTurnContext";

/** How a local turn ended, as its settle step sees it. */
export type SettledTurn = {
  sessionId: string;
  gen: number;
  options?: SubmitOptions;
  intent: TurnIntent;
  proposalId?: string;
  editedResend?: EditedResendAttempt | null;
  controlOutcome: ControlOutcome;
  controlText: string;
};

/**
 * Runs once a local turn has ended: tells the caller how it went, then
 * starts the Completion Gate and Auto Review, records usage and outside
 * actions, and nudges an Irgat that ended on a promise to follow through.
 */
export function settleSessionTurn(
  ctx: Pick<
    SessionTurnContext,
    | "sessionsRef"
    | "turnGen"
    | "editedResends"
    | "completionGate"
    | "autoReview"
    | "submitSessionRef"
  >,
  turn: SettledTurn,
): void {
  const {
    sessionsRef,
    turnGen,
    editedResends,
    completionGate,
    autoReview,
    submitSessionRef,
  } = ctx;
  const {
    sessionId,
    gen,
    options,
    intent,
    proposalId,
    editedResend,
    controlOutcome,
    controlText,
  } = turn;
  editedResend?.reject();
  if (editedResend) editedResends.finish(sessionId);
  options?.onSettled?.(
    turnGen.current.get(sessionId) !== gen
      ? { status: "cancelled", text: controlText }
      : controlOutcome,
  );
  if (turnGen.current.get(sessionId) !== gen) return;
  const ended = sessionsRef.current.find((s) => s.id === sessionId);
  const gate = ended
    ? resolveCompletionGate(
        loadProjectGate(ended.cwd),
        loadSessionGate(sessionId),
      )
    : null;
  const shouldAutoReview =
    !!ended &&
    !!autoReview &&
    autoReviewAppliesToTurn({
      completed: controlOutcome.status === "completed",
      sessionId,
      ephemeral: !!ended.ephemeral,
      inboxAsk: !!ended.inboxAsk,
      habitRun: isHiddenRun(sessionId),
      managed: !!options?.managed,
      appRequest: !!options?.appRequestId,
      plan: intent === "plan",
      orchestration: !!proposalId,
      awaitingAnswer: turnAwaitsAnswer(ended),
    });
  if (
    ended &&
    gate &&
    gateAppliesToTurn({
      completed: controlOutcome.status === "completed",
      remote: false,
      ephemeral: !!ended.ephemeral,
      inboxAsk: !!ended.inboxAsk,
      habitRun: isHiddenRun(sessionId),
      managed: !!options?.managed,
      appRequest: !!options?.appRequestId,
      plan: intent === "plan",
      orchestration: !!proposalId,
    })
  ) {
    void completionGate
      .afterTurn({
        sessionId,
        turn: gen,
        cwd: sessionWorkCwd(ended),
        gate,
        bounce: !!options?.completionGateBounce,
      })
      .then(() => {
        if (
          shouldAutoReview &&
          turnGen.current.get(sessionId) === gen &&
          completionGateStatus(sessionId)?.state === "verified"
        ) {
          void autoReview?.afterTurn({
            sessionId,
            turn: gen,
            projectCwd: ended.cwd,
            workCwd: sessionWorkCwd(ended),
            title: ended.title,
            bounce: !!options?.autoReviewBounce,
          });
        }
      });
  } else {
    if (options?.completionGateBounce) {
      completionGate.clear(sessionId);
    }
    if (shouldAutoReview && ended) {
      void autoReview?.afterTurn({
        sessionId,
        turn: gen,
        projectCwd: ended.cwd,
        workCwd: sessionWorkCwd(ended),
        title: ended.title,
        bounce: !!options?.autoReviewBounce,
      });
    }
  }
  // Remember what this turn did outside the Mac, for every Irgat to see.
  if (ended && controlOutcome.status !== "cancelled") {
    let start = ended.blocks.length;
    for (let i = ended.blocks.length - 1; i >= 0; i--) {
      const block = ended.blocks[i];
      if (block.role === "user" && !block.internal) {
        start = i + 1;
        break;
      }
    }
    const owner =
      irgatForSession(sessionId) ??
      findIrgat(hiddenRunIrgat(sessionId) ?? "");
    // Who spent this turn, for each Irgat's share of the plan.
    recordUsage({
      at: Date.now(),
      harness: ended.harness,
      accountId: holdAccountId(
        ended.harness,
        ended.providerAccountId,
        ended.cwd,
      ),
      ...(owner ? { irgatId: owner.id } : {}),
      name: owner ? irgatLook(owner).name : ended.title || "Chats",
      weight: turnWeight(lastTurnMetrics(ended.blocks)),
    });
    recordOutsideActions(
      outsideActionsIn(
        ended.blocks.slice(start),
        owner ? irgatLook(owner).name : ended.title || "A chat",
        sessionId,
        sessionWorkCwd(ended),
        undefined,
        owner?.id ?? owningIrgatId(sessionId),
      ),
    );
  }
  // An Irgat that ended on "I'll check…" gets one hidden nudge once React
  // has committed the settled, non-busy session state.
  if (
    ended &&
    controlOutcome.status === "completed" &&
    !ended.ephemeral &&
    !isHiddenRun(sessionId) &&
    !options?.managed &&
    !options?.appRequestId &&
    isIrgatSession(sessionId)
  ) {
    globalThis.setTimeout(() => {
      if (turnGen.current.get(sessionId) !== gen) return;
      const latest = sessionsRef.current.find((s) => s.id === sessionId);
      if (!latest || latest.busy || latest.queuedMessages?.length) return;
      const nudge = followThroughNudge(latest.blocks);
      if (!nudge) return;
      void Promise.resolve(
        submitSessionRef.current(sessionId, nudge, [], { internal: true }),
      ).catch(() => undefined);
    }, 0);
  }
}
