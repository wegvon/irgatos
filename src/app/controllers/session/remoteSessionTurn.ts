import type { SubmissionAcceptance } from "../../model/submissionAcceptance";
import {
  type Attachment,
  sessionWorkCwd,
} from "../../../features/sessions/model/session";
import { autoReviewAppliesToTurn } from "../../../features/code-pipeline/model/autoReview";
import { isHiddenRun } from "../../../features/irgats/model/irgatHabits";
import {
  remoteSessionActions,
  submitWhenRemoteReady,
} from "../../../features/connections/model/remoteSessionActions";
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
