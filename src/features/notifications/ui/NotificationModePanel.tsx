import { useEffect, useState, useSyncExternalStore } from "react";
import { mainIrgatId } from "../../irgats/model/mainIrgat";
import { openNotificationTarget } from "../model/notifications";
import {
  clearFocusSummary,
  focusSummaryLine,
  formatFocusRemaining,
  isFocusActive,
  loadNotificationModeState,
  NOTIFICATION_MODES,
  setFocusAllowMainIrgat,
  setNotificationMode,
  startFocusMode,
  stopFocusMode,
  subscribeNotificationMode,
  type NotificationMode,
} from "../model/notificationMode";

const HOUR = 3_600_000;
const HELD_ROWS = 5;

export const MODE_COPY: Record<
  NotificationMode,
  { short: string; long: string; help: string }
> = {
  needs_you: {
    short: "Needs you",
    long: "Needs you only",
    help: "Only approvals, questions and reminders.",
  },
  irgats_only: {
    short: "Irgats",
    long: "Irgats only",
    help: "Only your Irgats and reminders; code projects stay quiet.",
  },
  all: {
    short: "All",
    long: "All",
    help: "Everything, following each project's own settings.",
  },
};

/** The stored state plus a clock, so a timed Focus counts down and ends on screen. */
export function useNotificationMode() {
  const state = useSyncExternalStore(
    subscribeNotificationMode,
    loadNotificationModeState,
  );
  const [now, setNow] = useState(Date.now);
  const until = state.focus?.until;
  useEffect(() => {
    if (until == null) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [until]);
  const focusActive = isFocusActive(state, now);
  return {
    state,
    now,
    focusActive,
    summary: focusSummaryLine(state.suppressed),
    remaining:
      focusActive && until != null ? formatFocusRemaining(until, now) : null,
  };
}

const pill =
  "h-6 whitespace-nowrap rounded-md px-2 text-[12px] focus-visible:outline-2 focus-visible:outline-accent";

export function NotificationModePanel({
  labels = "short",
  onOpenFleet,
  onOpenChat,
}: {
  labels?: "short" | "long";
  onOpenFleet?: () => void;
  /** Called after a held chat is opened, e.g. to close the popover. */
  onOpenChat?: () => void;
}) {
  const { state, focusActive, summary, remaining } = useNotificationMode();
  const hasMain = !!mainIrgatId();
  const allowMain = !!state.focus?.allowMainIrgat;
  const [allowNext, setAllowNext] = useState(false);
  // Newest first; waiting-on-you before finished.
  const held = [...(state.suppressed?.items ?? [])]
    .reverse()
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "input" ? -1 : 1));
  const heldRows = held.slice(0, HELD_ROWS);
  const moreHeld = held.length - heldRows.length;
  const start = (duration: number | null) =>
    startFocusMode(duration, { allowMainIrgat: allowNext });

  return (
    <div className="flex flex-col gap-3 text-[12px]">
      <section aria-label="Notification mode" className="flex flex-col gap-1.5">
        <div
          role="radiogroup"
          aria-label="Notification mode"
          className="flex gap-0.5 rounded-lg bg-content/5 p-0.5"
        >
          {NOTIFICATION_MODES.map((mode) => (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={state.mode === mode}
              title={MODE_COPY[mode].help}
              onClick={() => setNotificationMode(mode)}
              className={`${pill} flex-1 ${
                state.mode === mode
                  ? "bg-content/12 text-content"
                  : "text-content/60 hover:text-content"
              }`}
            >
              {MODE_COPY[mode][labels]}
            </button>
          ))}
        </div>
        <p className="text-[11px] text-content/50">
          {MODE_COPY[state.mode].help}
        </p>
      </section>

      <section aria-label="Focus mode" className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-content/80">Focus · mute all</span>
          {focusActive ? (
            <span className="text-[11px] text-accent">
              {remaining ? `${remaining} left` : "On until you end it"}
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-1">
          {focusActive ? (
            <button
              type="button"
              onClick={stopFocusMode}
              className={`${pill} bg-accent/15 text-accent hover:bg-accent/25`}
            >
              End focus
            </button>
          ) : (
            <>
              {[
                ["1h", HOUR],
                ["2h", 2 * HOUR],
                ["Until off", null],
              ].map(([label, duration]) => (
                <button
                  key={label}
                  type="button"
                  onClick={() => start(duration as number | null)}
                  className={`${pill} bg-content/5 text-content/75 hover:bg-content/10 hover:text-content`}
                >
                  {label}
                </button>
              ))}
            </>
          )}
        </div>
        {hasMain ? (
          <label className="flex cursor-pointer items-center gap-2 text-[11px] text-content/60">
            <input
              type="checkbox"
              checked={focusActive ? allowMain : allowNext}
              onChange={(event) =>
                focusActive
                  ? setFocusAllowMainIrgat(event.target.checked)
                  : setAllowNext(event.target.checked)
              }
              className="accent-[var(--color-accent)]"
            />
            Allow Asistan approvals
          </label>
        ) : null}
      </section>

      {summary ? (
        <section
          aria-label="Held while focusing"
          className="flex flex-col gap-1 rounded-md bg-content/5 px-2 py-1.5"
        >
          <div className="flex items-center justify-between gap-2">
            <span role="status" className="text-content/75">
              {summary}
            </span>
            <span className="flex gap-1">
              {onOpenFleet ? (
                <button
                  type="button"
                  onClick={onOpenFleet}
                  className={`${pill} text-content/70 hover:bg-content/10 hover:text-content`}
                >
                  Open Fleet
                </button>
              ) : null}
              <button
                type="button"
                onClick={clearFocusSummary}
                className={`${pill} text-content/70 hover:bg-content/10 hover:text-content`}
              >
                Dismiss
              </button>
            </span>
          </div>
          <ul className="flex flex-col">
            {heldRows.map((item) => (
              <li key={`${item.sessionId}:${item.kind}`}>
                <button
                  type="button"
                  title="Open this chat"
                  onClick={() => {
                    openNotificationTarget(item.sessionId);
                    onOpenChat?.();
                  }}
                  className="flex w-full items-center gap-2 rounded px-1 py-0.5 text-left text-[11px] text-content/65 hover:bg-content/10 hover:text-content"
                >
                  <span
                    className={`size-1.5 shrink-0 rounded-full ${
                      item.kind === "input" ? "bg-accent" : "bg-content/30"
                    }`}
                  />
                  <span className="min-w-0 flex-1 truncate">
                    {item.title || "Chat"}
                  </span>
                  <span className="shrink-0 text-content/40">
                    {item.kind === "input" ? "waiting" : "finished"}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {moreHeld ? (
            <p className="px-1 text-[11px] text-content/40">+{moreHeld} more</p>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
