import { useState } from "react";
import { attentionLine, type BriefingRun, type MorningBriefing } from "../model/briefing";

export type BriefingJump = "tasks" | "requests";

type Props = {
  briefing: MorningBriefing;
  now: number;
  /** The native 24/7 heartbeat is running; unknown (previews) hides the pill. */
  dutyActive?: boolean;
  onOpenSession: (sessionId: string) => void;
  /** Scroll Home to the cards already listing these, instead of repeating them. */
  onJump?: (target: BriefingJump) => void;
};

/** Time only within the next or last day; a date beyond that. */
function clock(at: number, now: number): string {
  const time = new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (Math.abs(at - now) < 24 * 60 * 60_000) return time;
  return `${new Date(at).toLocaleDateString([], { day: "numeric", month: "short" })} ${time}`;
}

const DOT = "size-1.5 shrink-0 rounded-full";
const LINK =
  "shrink-0 rounded px-1.5 py-0.5 text-[11px] text-content/55 hover:bg-content/8 hover:text-content";

function RunRow({ run, now }: { run: BriefingRun; now: number }) {
  return (
    <li className="flex min-w-0 items-center gap-2 text-[11.5px]">
      <span className="w-12 shrink-0 tabular-nums text-content/40">{clock(run.at, now)}</span>
      <strong className="shrink-0 font-medium text-content/75">{run.irgatName}</strong>
      <span className="shrink-0 text-content/60">{run.habitName}</span>
      <span className="truncate text-content/40">
        {run.outcome === "posted" ? run.detail ?? "Posted a report" : "Quiet"}
      </span>
    </li>
  );
}

/**
 * The calm top of Fleet › Home: one line for everything that went fine, a
 * second only when something needs the user, and what wakes next.
 */
export function MorningBriefingCard({ briefing, now, dutyActive, onOpenSession, onJump }: Props) {
  const [open, setOpen] = useState(false);
  const ran = [...briefing.posted, ...briefing.quiet].sort((a, b) => b.at - a.at);
  const attention = attentionLine(briefing);
  return (
    <section
      data-home-briefing
      aria-label="Briefing"
      className="flex flex-col gap-1.5 rounded-[10px] border border-stroke bg-content/3 px-3 py-2.5"
    >
      <div className="flex items-center gap-2">
        <h2 className="text-[11px] font-medium uppercase tracking-wide text-content/45">Briefing</h2>
        {dutyActive ? (
          <span
            data-briefing-duty
            title="Habits and task wake-ups keep running while every window is closed."
            className="flex items-center gap-1 rounded-full border border-stroke px-1.5 py-px text-[10.5px] text-content/55"
          >
            <span className={`${DOT} bg-emerald-400`} />
            24/7 Duty active
          </span>
        ) : null}
      </div>

      <div className="flex min-w-0 items-center gap-2 text-[12.5px] text-content/85">
        <span
          className={`${DOT} ${briefing.attention ? "bg-content/25" : "bg-emerald-400"}`}
          data-briefing-calm
        />
        <span className="truncate">{briefing.summary}</span>
        {ran.length ? (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
            className={`ml-auto ${LINK}`}
          >
            {open ? "Hide" : "Which ran"}
          </button>
        ) : null}
      </div>
      {open && ran.length ? (
        <ul data-briefing-runs className="flex flex-col gap-0.5 pl-3.5">
          {ran.map((run) => (
            <RunRow key={`${run.irgatId}:${run.habitId}:${run.at}`} run={run} now={now} />
          ))}
        </ul>
      ) : null}

      {briefing.attention ? (
        <div data-briefing-attention className="flex flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-[12.5px] text-content/85">
            <span className={`${DOT} bg-amber-400`} />
            <span className="truncate">{attention}</span>
            <span className="ml-auto flex items-center gap-1">
              {briefing.waitingUser && onJump ? (
                <button type="button" className={LINK} onClick={() => onJump("tasks")}>
                  Show tasks
                </button>
              ) : null}
              {briefing.pendingRequests && onJump ? (
                <button type="button" className={LINK} onClick={() => onJump("requests")}>
                  Show requests
                </button>
              ) : null}
            </span>
          </div>
          {briefing.failed.length ? (
            <ul className="flex flex-col gap-0.5 pl-3.5">
              {briefing.failed.map((run) => (
                <li
                  key={`${run.irgatId}:${run.habitId}`}
                  data-briefing-failed={run.habitId}
                  className="flex min-w-0 items-center gap-2 text-[11.5px]"
                >
                  <strong className="shrink-0 font-medium text-content/75">{run.irgatName}</strong>
                  <span className="shrink-0 text-content/60">{run.habitName}</span>
                  <span className="truncate text-content/40">
                    {run.detail ?? "Failed"} · {clock(run.at, now)}
                  </span>
                  {run.irgatSessionId ? (
                    <button
                      type="button"
                      className={`ml-auto ${LINK}`}
                      onClick={() => onOpenSession(run.irgatSessionId!)}
                    >
                      Open chat
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {briefing.next ? (
        <p data-briefing-next className="truncate pl-3.5 text-[11.5px] text-content/50">
          {briefing.next.kind === "habit" ? "Next check" : "Next wake-up"}: {briefing.next.irgatName} ·{" "}
          {briefing.next.title} · {clock(briefing.next.at, now)}
        </p>
      ) : null}
    </section>
  );
}
