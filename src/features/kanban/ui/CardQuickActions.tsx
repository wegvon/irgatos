import { useState, type MouseEvent } from "react";
import { projectName } from "../../../shared/lib/paths";
import { parseCardBrief } from "../model/cardLinks";
import { cardSessionView, type LiveCardSession } from "../model/cardSession";
import type { KanbanCard } from "../model/kanban";

export type CardQuickHandlers = {
  /** Sends a message to the card's session, opening it if it was closed. */
  onSendToSession?: (sessionId: string, text: string) => Promise<void>;
  /** Hands work to the main Irgat in its chat. */
  onAskMainIrgat?: (text: string) => Promise<void>;
};

export const CONTINUE_PROMPT = "Continue where you left off.";

export function finishInSessionPrompt(card: Pick<KanbanCard, "title">): string {
  return `Finish this task completely: "${card.title}". Make the decisions you need on your own, check the result, then tell me in plain words what you did.`;
}

/** What the main Irgat gets for a card with no session behind it. */
export function finishByIrgatPrompt(
  card: Pick<KanbanCard, "id" | "title" | "notes" | "brief">,
  project: string,
): string {
  const notes = card.notes.trim() ? `\n\nNotes on the card:\n${card.notes.trim()}` : "";
  const brief = parseCardBrief(card.brief);
  const summary = brief
    ? `\n\nThe card's brief so far:\n${JSON.stringify(brief, null, 2)}`
    : "";
  return `Please get this board card done in ${projectName(project)} (${project}): "${card.title}" (card id ${card.id}).${notes}${summary}\n\nStart the work yourself or with sessions, link any session you start to the card, keep the card moving on the board with kanban.move, and move it to Done with kanban.done once it is finished and checked. Tell me in plain words when it is done or if you need a decision from me.`;
}

/**
 * Continue, Let AI finish and Complete, on a card. Allow and Deny for a
 * waiting permission sit beside them, from CardApprovalActions.
 */
export function CardQuickActions({
  card,
  project,
  live,
  done,
  waiting = false,
  handlers,
  onComplete,
}: {
  card: KanbanCard;
  project: string;
  live: LiveCardSession | undefined;
  /** The card is already in Done. */
  done: boolean;
  /** It waits on cards that are not done yet, so agents should not start it. */
  waiting?: boolean;
  handlers: CardQuickHandlers;
  /** Moves the card to Done. */
  onComplete?: () => void | Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (done) return null;
  const state = card.session ? cardSessionView(card.session, live).state : null;
  const running = state === "running";
  const waitingApproval = !!live?.approval;
  const session = card.session && state !== "missing" ? card.session.id : null;
  const canContinue =
    !!session && !!handlers.onSendToSession && !running && !waitingApproval && !waiting;
  const canFinish =
    !running &&
    !waitingApproval &&
    !waiting &&
    (session ? !!handlers.onSendToSession : !!handlers.onAskMainIrgat);

  const run = (work: () => Promise<void> | void) => async (event: MouseEvent) => {
    event.stopPropagation();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  const button =
    "inline-flex h-5 shrink-0 items-center rounded-md px-1.5 text-[10.5px] font-medium disabled:opacity-50";
  if (!canContinue && !canFinish && !onComplete) return null;
  return (
    <span
      data-no-drag
      data-card-actions={card.id}
      className="flex w-full min-w-0 flex-wrap items-center gap-1"
      onKeyDown={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {canContinue ? (
        <button
          type="button"
          data-no-drag
          disabled={busy}
          title="Ask the session to carry on"
          onClick={run(() => handlers.onSendToSession!(session!, CONTINUE_PROMPT))}
          className={`${button} bg-content/10 text-content/75 hover:bg-content/20`}
        >
          Continue
        </button>
      ) : null}
      {canFinish ? (
        <button
          type="button"
          data-no-drag
          disabled={busy}
          title={
            session
              ? "Ask the session to finish the task on its own"
              : "Hand this card to your main Irgat to get done"
          }
          onClick={run(() =>
            session
              ? handlers.onSendToSession!(session, finishInSessionPrompt(card))
              : handlers.onAskMainIrgat!(finishByIrgatPrompt(card, project)),
          )}
          className={`${button} bg-accent/15 text-accent hover:bg-accent/25`}
        >
          Let AI finish
        </button>
      ) : null}
      {onComplete ? (
        <button
          type="button"
          data-no-drag
          disabled={busy}
          title="Move the card to Done"
          onClick={run(() => onComplete())}
          className={`${button} bg-emerald-500/12 text-emerald-400 hover:bg-emerald-500/20`}
        >
          Complete
        </button>
      ) : null}
      {error ? (
        <span role="alert" className="w-full truncate text-[10.5px] text-red-400" title={error}>
          {error}
        </span>
      ) : null}
    </span>
  );
}
