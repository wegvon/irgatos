import { useEffect, useMemo, useState } from "react";
import {
  AGENT_STATUS_LABEL,
  formatAgentDuration,
  formatCost,
  type AgentStatus,
} from "../../agent-tree/model/agentTree";
import { findIrgat, irgatForSession, irgatLook } from "../../irgats/model/irgat";
import type { Session } from "../../sessions/model/session";
import { cardTrace, traceTotals, type TraceStep } from "../model/cardTrace";

const DOT: Record<AgentStatus, string> = {
  running: "animate-pulse bg-accent",
  needs_you: "bg-amber-400",
  done: "bg-emerald-400",
  failed: "bg-red-400",
  stopped: "bg-content/40",
};

const ROLE_WORD: Partial<Record<TraceStep["role"], string>> = {
  irgat: "Irgat",
  worker: "Worker",
  subagent: "Subagent",
};

function irgatNameOf(sessionId: string): string | undefined {
  const irgat = irgatForSession(sessionId);
  return irgat ? irgatLook(irgat).name : undefined;
}

function irgatSessionOf(irgatId: string): string | undefined {
  return findIrgat(irgatId)?.sessionId;
}

/** Ticks while something in the story is still working. */
function useNow(live: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live]);
  return now;
}

/**
 * The card's work as one story in its dialog: who asked for it, the agent on
 * it, and whom that agent handed parts to, each with its state and time.
 */
export function CardTrace({
  sessionId,
  sessions,
  onOpen,
}: {
  sessionId: string;
  sessions: readonly Session[];
  onOpen?: (sessionId: string) => void;
}) {
  const live = sessions.some((session) => session.busy);
  const now = useNow(live);
  const steps = useMemo(
    () =>
      cardTrace(sessionId, sessions, {
        irgatName: irgatNameOf,
        irgatSession: irgatSessionOf,
      }),
    // The story changes with the sessions, not with the clock.
    [sessionId, sessions],
  );
  // One step is already the session above; the story starts at two.
  if (steps.length < 2) return null;
  const totals = traceTotals(steps, now);
  return (
    <section
      aria-label="How it went"
      data-card-trace
      className="flex flex-col gap-1.5 rounded-lg border border-content/10 px-3 py-2.5"
    >
      <span className="flex items-center gap-2 text-[11px] text-content/45">
        <span className="flex-1">How it went</span>
        {totals.workedMs > 0 ? <span>{formatAgentDuration(totals.workedMs)}</span> : null}
        {totals.costUsd !== undefined ? <span>{formatCost(totals.costUsd)}</span> : null}
      </span>
      <ol className="flex flex-col">
        {steps.map((step) => {
          const worked =
            (step.workedMs ?? 0) +
            (step.activeSince ? Math.max(0, now - step.activeSince) : 0);
          const canOpen = !!onOpen && !!step.sessionId && !step.focus;
          const role = ROLE_WORD[step.role];
          return (
            <li key={step.id} data-trace-step={step.id} data-trace-focus={step.focus || undefined}>
              <button
                type="button"
                disabled={!canOpen}
                onClick={() => canOpen && onOpen(step.sessionId!)}
                title={step.error ?? step.task}
                style={{ paddingLeft: `${Math.min(step.depth, 6) * 14 + 6}px` }}
                className={`group flex w-full min-w-0 items-start gap-2 rounded-md py-1 pr-1.5 text-left ${
                  step.focus ? "bg-content/[0.05]" : ""
                } ${canOpen ? "hover:bg-content/[0.06]" : "cursor-default"}`}
              >
                <span
                  aria-label={AGENT_STATUS_LABEL[step.status]}
                  className={`mt-[7px] size-1.5 shrink-0 rounded-full ${DOT[step.status]}`}
                />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="flex min-w-0 items-center gap-1.5 text-[12.5px] leading-5 text-content/90">
                    {step.depth > 0 ? (
                      <span aria-hidden className="text-content/30">
                        {step.asked ? "asked →" : "↳"}
                      </span>
                    ) : null}
                    <span className="truncate">{step.name}</span>
                    {role ? (
                      <span className="shrink-0 rounded bg-content/8 px-1 text-[10px] text-content/50">
                        {role}
                      </span>
                    ) : null}
                    {step.focus ? (
                      <span className="shrink-0 text-[10.5px] text-content/40">this card</span>
                    ) : null}
                  </span>
                  <span className="truncate text-[11.5px] leading-4 text-content/45">
                    {step.status === "failed" && step.error ? step.error : step.task}
                  </span>
                </span>
                <span className="mt-0.5 flex shrink-0 items-center gap-1.5 text-[11px] text-content/45">
                  {worked > 0 ? <span>{formatAgentDuration(worked)}</span> : null}
                  {step.costUsd !== undefined ? <span>{formatCost(step.costUsd)}</span> : null}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
