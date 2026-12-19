import type { SubmissionAcceptance } from "../../model/submissionAcceptance";
import {
  type Attachment,
  sessionWorkCwd,
} from "../../../features/sessions/model/session";
import { autoReviewAppliesToTurn } from "../../../features/code-pipeline/model/autoReview";
import { turnAwaitsAnswer } from "../../../features/sessions/model/interactiveQuestion";
import { isHiddenRun } from "../../../features/irgats/model/irgatHabits";
import {
  remoteSessionActions,
  submitWhenRemoteReady,
} from "../../../features/connections/model/remoteSessionActions";
import {
  applyAdhdCommand,
  parseAdhdCommand,
} from "../../../features/adhd/model/adhdMode";
import {
  applyPonytailCommand,
  parsePonytailCommand,
} from "../../../features/ponytail/model/ponytailMode";
import type { SubmitOptions } from "./sessionHelpers";
import type { SessionTurnContext } from "./sessionTurnContext";

/**
 * Sends a turn of a session whose project lives on a remote host to that
 * host's pane, wrapping its settle callback so Auto Review still runs.
 */
export function submitRemoteSessionTurn(
  ctx: Pick<SessionTurnContext, "sessionsRef" | "turnGen" | "autoReview">,
  sessionId: string,
  text: string,
  attachments: Attachment[],
  options?: SubmitOptions,
): SubmissionAcceptance {
  const { sessionsRef, turnGen, autoReview } = ctx;
  if (remoteModeCommand(sessionId, text, attachments, options)) return true;
  const remoteGen = (turnGen.current.get(sessionId) ?? 0) + 1;
  turnGen.current.set(sessionId, remoteGen);
  if (!options?.autoReviewBounce) autoReview?.noteUserTurn(sessionId);
  const wrappedOptions: SubmitOptions | undefined = autoReview
    ? {
        ...options,
        onSettled: (outcome) => {
          options?.onSettled?.(outcome);
          if (turnGen.current.get(sessionId) !== remoteGen) return;
          const ended = sessionsRef.current.find((s) => s.id === sessionId);
          if (
            ended &&
            autoReviewAppliesToTurn({
              completed: outcome.status === "completed",
              sessionId,
              ephemeral: !!ended.ephemeral,
              inboxAsk: !!ended.inboxAsk,
              habitRun: isHiddenRun(sessionId),
              managed: !!options?.managed,
              appRequest: !!options?.appRequestId,
              plan: (options?.intent ?? "default") === "plan",
              orchestration: (options?.intent ?? "default") === "orchestrate",
              awaitingAnswer: turnAwaitsAnswer(ended),
            })
          ) {
            void autoReview.afterTurn({
              sessionId,
              turn: remoteGen,
              projectCwd: ended.cwd,
              workCwd: sessionWorkCwd(ended),
              title: ended.title,
              bounce: !!options?.autoReviewBounce,
            });
          }
        },
      }
    : options;
  const pane = remoteSessionActions(sessionId);
  if (pane) return !!pane.submit(text, attachments, wrappedOptions);
  // Launched in the background: its pane has not mounted yet.
  return submitWhenRemoteReady(sessionId, (ready) =>
    ready.submit(text, attachments, wrappedOptions),
  );
}

/**
 * ADHD and Ponytail commands only change this app's per-chat state, which the
 * next remote turn carries to the host; the remote agent never sees them.
 * The status-bar chips show the change.
 */
function remoteModeCommand(
  sessionId: string,
  text: string,
  attachments: Attachment[],
  options?: SubmitOptions,
): boolean {
  if (
    options?.managed ||
    options?.internal ||
    options?.irgatSessionCompletion ||
    options?.queuedMessageId ||
    options?.resendEdited ||
    (options?.intent ?? "default") !== "default" ||
    attachments.length
  )
    return false;
  const adhd = parseAdhdCommand(text);
  if (adhd && adhd.action !== "usage")
    return applyAdhdCommand(sessionId, adhd) !== null;
  const ponytail = parsePonytailCommand(text);
  if (ponytail && ponytail.action !== "usage")
    return applyPonytailCommand(sessionId, ponytail) !== null;
  return false;
}
