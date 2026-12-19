import { useEffect, useState, useSyncExternalStore } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Clock, File, GitPullRequest, MessageSquare } from "../../../shared/ui/icons";
import {
  cardSession,
  declinedHabitCards,
  declineHabitCard,
  dismissedPlaybookCards,
  dismissPlaybookCard,
  openCardSession,
  subscribeCardSessions,
  type IrgatCard,
} from "../model/irgatCards";
import {
  appendPlaybookRule,
  editIrgatFile,
  FILE_PATH,
  hasPlaybookRule,
  readAgentFile,
  subscribeIrgatFiles,
} from "../model/irgatFiles";
import {
  habitScheduleLabel,
  HABITS_MAX,
  loadHabits,
  newHabit,
  updateHabits,
  type HabitSchedule,
} from "../model/irgatHabits";

const CARD =
  "flex min-w-0 flex-col gap-1 rounded-lg border border-content/10 bg-content/[0.02] px-3 py-2";

/**
 * The cards a Irgat put under its reply with `app chat.card`: a PR, a
 * session, replies to tap, a habit to start, or a rule to save to its
 * PLAYBOOK.md. Each shows its state as it
 * is now, not as it was when it was posted.
 */
export function IrgatChatCards({
  cards,
  turnId,
  irgatId,
  sessionId,
  onReply,
}: {
  cards: readonly IrgatCard[];
  /** The turn they belong to; with the index, names a habit card. */
  turnId: string;
  /** The Irgat whose chat this is, for starting a suggested habit. */
  irgatId?: string;
  /** The chat where the card was shown, so habits report back to it. */
  sessionId?: string;
  /** Sends a tapped reply; absent once the conversation has moved on. */
  onReply?: (text: string) => void;
}) {
  if (!cards.length) return null;
  return (
    <div data-irgat-cards className="flex flex-col gap-2 px-4 pt-1 pb-3">
      {cards.map((card, index) => {
        const key = `${turnId}:${index}`;
        switch (card.type) {
          case "pr":
            return <PrCard key={key} card={card} />;
          case "session":
            return <SessionCard key={key} card={card} />;
          case "choices":
            return <ChoicesCard key={key} options={card.options} onReply={onReply} />;
          case "habit":
            return (
              <HabitCard
                key={key}
                cardKey={key}
                card={card}
                irgatId={irgatId}
                sessionId={sessionId}
              />
            );
          case "playbook_rule":
            return <PlaybookRuleCard key={key} cardKey={key} card={card} irgatId={irgatId} />;
        }
      })}
    </div>
  );
}

function PrCard({ card }: { card: Extract<IrgatCard, { type: "pr" }> }) {
  const url = card.repo ? `https://github.com/${card.repo}/pull/${card.number}` : undefined;
  return (
    <button
      type="button"
      data-irgat-card="pr"
      disabled={!url}
      onClick={() => url && void openUrl(url).catch(() => undefined)}
      className={`${CARD} text-left ${url ? "hover:bg-content/[0.05]" : "cursor-default"}`}
    >
      <span className="flex min-w-0 items-center gap-1.5 text-[13px] text-content/90">
        <GitPullRequest aria-hidden className="size-3.5 shrink-0 text-content/55" />
        <span className="truncate">
          {card.repo ? `${card.repo} ` : ""}#{card.number}
        </span>
      </span>
      {card.note ? <span className="text-[12px] leading-5 text-content/55">{card.note}</span> : null}
    </button>
  );
}

function useCardSession(sessionId: string) {
  return useSyncExternalStore(subscribeCardSessions, () => cardSession(sessionId));
}

function SessionCard({ card }: { card: Extract<IrgatCard, { type: "session" }> }) {
  const session = useCardSession(card.sessionId);
  const state = !session
    ? "Not available"
    : session.needsInput
      ? "Waiting for you"
      : session.busy
        ? "Working"
        : "Finished";
  const tone = !session
    ? "bg-content/20"
    : session.needsInput
      ? "bg-amber-400"
      : session.busy
        ? "animate-pulse bg-accent"
        : "bg-emerald-400";
  return (
    <button
      type="button"
      data-irgat-card="session"
      disabled={!session}
      onClick={() => session && openCardSession(session.id)}
      className={`${CARD} text-left ${session ? "hover:bg-content/[0.05]" : "cursor-default"}`}
    >
      <span className="flex min-w-0 items-center gap-1.5 text-[13px] text-content/90">
        <MessageSquare aria-hidden className="size-3.5 shrink-0 text-content/55" strokeWidth={1.75} />
        <span className="min-w-0 flex-1 truncate">{session?.title ?? "Session"}</span>
        <span className="flex shrink-0 items-center gap-1 text-[11px] text-content/50">
          <span aria-hidden className={`size-1.5 rounded-full ${tone}`} />
          {state}
        </span>
      </span>
      {card.note || session?.lastLine ? (
        <span className="line-clamp-2 text-[12px] leading-5 text-content/55">
          {card.note ?? session?.lastLine}
        </span>
      ) : null}
    </button>
  );
}

function ChoicesCard({
  options,
  onReply,
}: {
  options: readonly string[];
  onReply?: (text: string) => void;
}) {
  // Disabled once the conversation moved on; the replies stay readable.
  return (
    <div data-irgat-card="choices" className="flex flex-wrap gap-1.5">
      {options.map((option) => (
        <button
          key={option}
          type="button"
          disabled={!onReply}
          onClick={() => onReply?.(option)}
          className="rounded-full border border-content/15 px-3 py-1 text-[12.5px] text-content/85 enabled:hover:bg-content/[0.06] disabled:opacity-50"
        >
          {option}
        </button>
      ))}
    </div>
  );
}

type HabitState = "loading" | "open" | "started" | "declined";

function HabitCard({
  card,
  cardKey,
  irgatId,
  sessionId,
}: {
  card: { name: string; instructions: string; schedule: HabitSchedule };
  cardKey: string;
  irgatId?: string;
  sessionId?: string;
}) {
  const [state, setState] = useState<HabitState>(() =>
    declinedHabitCards().has(cardKey) ? "declined" : irgatId ? "loading" : "open",
  );
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!irgatId) return;
    let live = true;
    const check = () =>
      loadHabits(irgatId)
        .then((habits) => {
          if (!live) return;
          if (habits.some((habit) => habit.fromCard === cardKey)) setState("started");
          else setState((current) => (current === "loading" ? "open" : current));
        })
        .catch(() => live && setState((current) => (current === "loading" ? "open" : current)));
    void check();
    const stop = subscribeIrgatFiles(() => void check());
    return () => {
      live = false;
      stop();
    };
  }, [irgatId, cardKey]);

  const start = async () => {
    if (!irgatId || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await updateHabits(irgatId, (habits) => {
        // Started already, from here or another window.
        if (habits.some((habit) => habit.fromCard === cardKey))
          return { habits, result: undefined };
        if (habits.length >= HABITS_MAX)
          throw new Error(`A Irgat can have at most ${HABITS_MAX} habits`);
        const habit = {
          ...newHabit(
            {
              name: card.name,
              instructions: card.instructions,
              schedule: card.schedule,
              ...(sessionId ? { sourceSessionId: sessionId } : {}),
            },
            Date.now(),
          ),
          fromCard: cardKey,
        };
        return { habits: [...habits, habit], result: undefined };
      });
      setState("started");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not start the habit.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-irgat-card="habit" data-habit-state={state} className={CARD}>
      <span className="flex min-w-0 items-center gap-1.5 text-[13px] text-content/90">
        <Clock aria-hidden className="size-3.5 shrink-0 text-content/55" />
        <span className="min-w-0 flex-1 truncate">{card.name}</span>
        <span className="shrink-0 text-[11px] text-content/50">
          {habitScheduleLabel(card.schedule)}
        </span>
      </span>
      <span className="line-clamp-3 whitespace-pre-wrap text-[12px] leading-5 text-content/55">
        {card.instructions}
      </span>
      {state === "started" ? (
        <span className="text-[11.5px] text-emerald-400">Started</span>
      ) : state === "declined" ? (
        <span className="text-[11.5px] text-content/45">Not started</span>
      ) : state === "open" ? (
        <span className="mt-1 flex gap-2">
          <button
            type="button"
            disabled={!irgatId || busy}
            aria-busy={busy || undefined}
            onClick={() => void start()}
            className="rounded-md bg-content px-2.5 py-0.5 text-[11.5px] text-background-base hover:bg-content/80 disabled:opacity-50"
          >
            Start
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              declineHabitCard(cardKey);
              setState("declined");
            }}
            className="rounded-md bg-content/10 px-2.5 py-0.5 text-[11.5px] text-content/70 hover:bg-content/20"
          >
            No thanks
          </button>
        </span>
      ) : null}
      {error ? <span className="text-[11.5px] text-red-400">{error}</span> : null}
    </div>
  );
}

type RuleState = "loading" | "open" | "saved" | "dismissed";

function PlaybookRuleCard({
  card,
  cardKey,
  irgatId,
}: {
  card: Extract<IrgatCard, { type: "playbook_rule" }>;
  cardKey: string;
  irgatId?: string;
}) {
  const [state, setState] = useState<RuleState>(() =>
    dismissedPlaybookCards().has(cardKey) ? "dismissed" : irgatId ? "loading" : "open",
  );
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!irgatId) return;
    let live = true;
    // Saved from here, another window or by hand: the file says so.
    const check = () =>
      readAgentFile(irgatId, FILE_PATH.playbook)
        .then(({ text }) => {
          if (!live) return;
          if (hasPlaybookRule(text ?? "", card.section, card.rule)) setState("saved");
          else setState((current) => (current === "loading" ? "open" : current));
        })
        .catch(() => live && setState((current) => (current === "loading" ? "open" : current)));
    void check();
    const stop = subscribeIrgatFiles(() => void check());
    return () => {
      live = false;
      stop();
    };
  }, [irgatId, card.section, card.rule]);

  const save = async () => {
    if (!irgatId || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await editIrgatFile(irgatId, "playbook", (current) =>
        appendPlaybookRule(current, card.section, card.rule),
      );
      setState("saved");
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : typeof reason === "string"
            ? reason
            : "Could not save to PLAYBOOK.md.",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-irgat-card="playbook_rule" data-rule-state={state} className={CARD}>
      <span className="flex min-w-0 items-center gap-1.5 text-[13px] text-content/90">
        <File aria-hidden className="size-3.5 shrink-0 text-content/55" />
        <span className="min-w-0 flex-1 truncate">{card.title}</span>
        <span className="shrink-0 text-[11px] text-content/50">Playbook rule</span>
      </span>
      <span className="truncate text-[11px] text-content/45">Under “{card.section}”</span>
      <span className="whitespace-pre-wrap text-[12px] leading-5 text-content/75">{card.rule}</span>
      {card.reason ? (
        <span className="text-[11.5px] leading-5 text-content/50">{card.reason}</span>
      ) : null}
      {state === "saved" ? (
        <span className="text-[11.5px] text-emerald-400">Saved to PLAYBOOK.md</span>
      ) : state === "dismissed" ? (
        <span className="text-[11.5px] text-content/45">Not saved</span>
      ) : state === "open" ? (
        <span className="mt-1 flex gap-2">
          <button
            type="button"
            disabled={!irgatId || busy}
            aria-busy={busy || undefined}
            onClick={() => void save()}
            className="rounded-md bg-content px-2.5 py-0.5 text-[11.5px] text-background-base hover:bg-content/80 disabled:opacity-50"
          >
            Save to Playbook
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              dismissPlaybookCard(cardKey);
              setState("dismissed");
            }}
            className="rounded-md bg-content/10 px-2.5 py-0.5 text-[11.5px] text-content/70 hover:bg-content/20"
          >
            Dismiss
          </button>
        </span>
      ) : null}
      {error ? <span className="text-[11.5px] text-red-400">{error}</span> : null}
    </div>
  );
}
