import type { ReactNode } from "react";
import { spanText, type Shift, type ShiftLane, type ShiftTool } from "../model/shift";

/**
 * "While you were away" on Home: four numbers for the stretch, a lane per
 * agent showing when it worked, asked, failed or is waiting, and the tools
 * the agents reached for. Everything comes from `buildShift`.
 */

const MAX_LANES = 12;
const TICK_STEPS = [15, 30, 60, 120, 180, 240, 360, 720].map((minutes) => minutes * 60_000);

function clock(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function day(at: number): string {
  return new Date(at).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
}

function money(value: number): string {
  return value >= 100 ? `$${Math.round(value)}` : `$${value.toFixed(2)}`;
}

export type ShiftRange = "away" | "12h" | "24h";

export function ShiftSummary({
  shift,
  range,
  awayAt,
  onRange,
}: {
  shift: Shift;
  range: ShiftRange;
  /** When the user last wrote; null hides "Since you left". */
  awayAt: number | null;
  onRange: (range: ShiftRange) => void;
}) {
  const finished = shift.turns - shift.lanes.reduce((sum, lane) => sum + lane.turns.filter((t) => t.running).length, 0);
  const ownPercent = finished ? Math.round((shift.onOwn / finished) * 1000) / 10 : null;
  const chips: { id: ShiftRange; label: string }[] = [
    ...(awayAt != null ? [{ id: "away" as const, label: "Since you left" }] : []),
    { id: "12h", label: "Last 12 h" },
    { id: "24h", label: "Last 24 h" },
  ];
  return (
    <section data-home-shift className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="text-[15px] font-medium text-content">
          {range === "away" ? "While you were away" : range === "12h" ? "The last 12 hours" : "The last 24 hours"}
        </h2>
        <span className="text-[12px] text-content/50">
          {day(shift.from)}, {clock(shift.from)} → now · {shift.lanes.length}{" "}
          {shift.lanes.length === 1 ? "agent" : "agents"} worked
        </span>
        <span className="ml-auto flex gap-1" role="tablist" aria-label="Time range">
          {chips.map((chip) => (
            <button
              key={chip.id}
              type="button"
              role="tab"
              aria-selected={range === chip.id}
              onClick={() => onRange(chip.id)}
              className={`rounded-md px-2 py-0.5 text-[11px] ${
                range === chip.id ? "bg-content/12 text-content" : "text-content/50 hover:bg-content/6 hover:text-content/80"
              }`}
            >
              {chip.label}
            </button>
          ))}
        </span>
      </div>
      <div
        data-home-stats
        className="grid grid-cols-2 overflow-hidden rounded-lg border border-content/10 md:grid-cols-4"
      >
        <Stat label="Turns" value={String(shift.turns)} note={`${shift.lanes.length} ${shift.lanes.length === 1 ? "agent" : "agents"}`} />
        <Stat
          label="Finished on their own"
          value={ownPercent == null ? "–" : `${ownPercent}%`}
          note={
            <>
              no answer needed
              {shift.failed ? <span className="text-rose-400">, {shift.failed} failed</span> : null}
            </>
          }
        />
        <Stat
          label="Waiting on you"
          value={String(shift.waiting)}
          dot={shift.waiting > 0}
          note={
            shift.oldestWaitingSince != null
              ? `oldest since ${clock(shift.oldestWaitingSince)}`
              : shift.waiting
                ? "since just now"
                : "nothing waits"
          }
        />
        <Stat
          label="Spent"
          value={shift.costUsd == null ? "–" : money(shift.costUsd)}
          note={shift.costUsd == null ? "no provider reported a cost" : "where the provider reports it"}
        />
      </div>
    </section>
  );
}

function Stat({ label, value, note, dot }: { label: string; value: string; note: ReactNode; dot?: boolean }) {
  return (
    <div className="flex flex-col gap-0.5 border-content/10 p-3 [&:not(:first-child)]:border-l">
      <span className="flex items-center gap-1.5 text-[11px] text-content/50">
        {dot ? <span aria-hidden className="size-2 rounded-full bg-amber-400" /> : null}
        {label}
      </span>
      <span className="text-[24px] font-semibold tabular-nums leading-tight text-content">{value}</span>
      <span className="text-[11px] text-content/45">{note}</span>
    </div>
  );
}

function ticks(from: number, to: number): number[] {
  const span = Math.max(1, to - from);
  const step = TICK_STEPS.find((candidate) => span / candidate <= 8) ?? TICK_STEPS[TICK_STEPS.length - 1];
  const out: number[] = [];
  for (let at = Math.ceil(from / step) * step; at < to - step / 3; at += step) out.push(at);
  return out;
}

export function ShiftTimeline({ shift, onOpenSession }: { shift: Shift; onOpenSession: (sessionId: string) => void }) {
  const span = Math.max(1, shift.to - shift.from);
  const x = (at: number) => `${Math.min(100, Math.max(0, ((at - shift.from) / span) * 100))}%`;
  const lanes = shift.lanes.slice(0, MAX_LANES);
  const down = shift.lanes.filter((lane) => lane.failed).length;
  const waiting = shift.lanes.filter((lane) => lane.waiting.length).length;
  return (
    <section data-home-timeline className="flex flex-col gap-2 rounded-lg border border-content/10 p-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 className="text-[13px] font-medium text-content">What each agent did</h2>
        <Legend />
      </div>
      <p className="-mt-1 text-[11.5px] text-content/50">
        {down || waiting ? (
          <>
            {down ? <span className="text-rose-400">{down} ended on an error</span> : null}
            {down && waiting ? " and " : null}
            {waiting ? <span className="text-amber-400">{waiting} {waiting === 1 ? "is" : "are"} waiting on you</span> : null}
            . The rest finished their work.
          </>
        ) : shift.lanes.length ? (
          "Everyone finished their work."
        ) : (
          "No agent worked in this stretch."
        )}
      </p>
      {lanes.map((lane) => (
        <LaneRow key={lane.key} lane={lane} x={x} now={shift.to} onOpen={() => onOpenSession(lane.sessionId)} />
      ))}
      {shift.lanes.length > MAX_LANES ? (
        <span className="text-[11px] text-content/40">+{shift.lanes.length - MAX_LANES} more</span>
      ) : null}
      {lanes.length ? (
        <div className="grid grid-cols-[9rem_minmax(0,1fr)_9rem] gap-3">
          <span />
          <div className="relative h-4">
            {ticks(shift.from, shift.to).map((at) => (
              <span
                key={at}
                className="absolute -translate-x-1/2 font-mono text-[10px] text-content/35"
                style={{ left: x(at) }}
              >
                {clock(at)}
              </span>
            ))}
            <span className="absolute right-0 font-mono text-[10px] font-medium text-content/60">{clock(shift.to)}</span>
          </div>
          <span className="text-right text-[10px] text-content/35">right now</span>
        </div>
      ) : null}
    </section>
  );
}

function Legend() {
  const item = (mark: ReactNode, label: string) => (
    <span className="flex items-center gap-1 text-[11px] text-content/50">
      {mark}
      {label}
    </span>
  );
  return (
    <span className="ml-auto flex flex-wrap gap-3">
      {item(<span className="h-1.5 w-4 rounded-full bg-accent/70" />, "Working")}
      {item(<span className="w-4 border-t border-dotted border-content/40" />, "Idle")}
      {item(<span className="size-2 rounded-full bg-amber-400" />, "Asked you")}
      {item(<span className="size-2 rounded-full bg-rose-400" />, "Failed")}
      {item(<span className="h-1.5 w-4 rounded-full border border-amber-400/70 [background:repeating-linear-gradient(135deg,transparent_0_2px,rgb(251_191_36/0.5)_2px_4px)]" />, "Waiting")}
    </span>
  );
}

function LaneRow({
  lane,
  x,
  now,
  onOpen,
}: {
  lane: ShiftLane;
  x: (at: number) => string;
  now: number;
  onOpen: () => void;
}) {
  const color = lane.color ?? "var(--color-accent, hsl(211 92% 62%))";
  const since = lane.waiting
    .map((entry) => entry.since)
    .filter((at): at is number => at != null)
    .sort((a, b) => a - b)[0];
  return (
    <button
      type="button"
      data-shift-lane={lane.name}
      onClick={onOpen}
      className="grid grid-cols-[9rem_minmax(0,1fr)_9rem] items-center gap-3 rounded-md py-1 text-left hover:bg-content/4"
    >
      <span className="flex min-w-0 items-center gap-2">
        <span aria-hidden className="size-2.5 shrink-0 rounded-sm" style={{ background: color }} />
        <span className="truncate font-mono text-[12px] text-content/85">{lane.name}</span>
      </span>
      <span className="relative h-4">
        <span className="absolute inset-x-0 top-1/2 border-t border-dotted border-content/20" />
        {lane.turns.map((turn) => (
          <span key={`${turn.sessionId}:${turn.start}`}>
            <span
              title={`${clock(turn.start)}–${turn.running ? "now" : clock(turn.end)}${turn.asked ? ` · asked you ${turn.asked}×` : ""}${turn.failed ? " · failed" : ""}`}
              className={`absolute top-1/2 h-1.5 -translate-y-1/2 rounded-full ${turn.running ? "animate-pulse" : ""}`}
              style={{ left: x(turn.start), width: `max(4px, calc(${x(turn.end)} - ${x(turn.start)}))`, background: color, opacity: 0.8 }}
            />
            {turn.asked ? (
              <span
                aria-label="Asked you"
                className="absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border border-background-base bg-amber-400"
                style={{ left: x(turn.end) }}
              />
            ) : null}
            {turn.failed ? (
              <span
                aria-label="Failed"
                className="absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border border-background-base bg-rose-400"
                style={{ left: x(turn.end) }}
              />
            ) : null}
          </span>
        ))}
        {since != null ? (
          <span
            aria-label="Waiting on you"
            className="absolute top-1/2 h-2 -translate-y-1/2 rounded-full border border-amber-400/70 [background:repeating-linear-gradient(135deg,transparent_0_3px,rgb(251_191_36/0.45)_3px_6px)]"
            style={{ left: x(since), width: `max(6px, calc(${x(now)} - ${x(since)}))` }}
          />
        ) : lane.waiting.length ? (
          <span
            aria-label="Waiting on you"
            className="absolute right-0 top-1/2 size-3 -translate-y-1/2 rounded-full border-2 border-amber-400 bg-amber-400/40"
          />
        ) : null}
      </span>
      <LaneStatus lane={lane} since={since} now={now} />
    </button>
  );
}

function LaneStatus({ lane, since, now }: { lane: ShiftLane; since?: number; now: number }) {
  const top = lane.waiting.length ? (
    <span className="text-amber-400">
      {lane.waiting.length} waiting{since != null ? ` · ${spanText(now - since)}` : ""}
    </span>
  ) : lane.running ? (
    <span className="text-content/80">Working</span>
  ) : lane.failed ? (
    <span className="text-rose-400">Ended on an error</span>
  ) : (
    <span className="text-content/70">Finished</span>
  );
  return (
    <span className="flex flex-col items-end text-[11.5px] leading-tight">
      {top}
      <span className="text-[10.5px] text-content/40">
        {lane.turns.length} {lane.turns.length === 1 ? "turn" : "turns"}
        {lane.costUsd > 0 ? ` · ${money(lane.costUsd)}` : ""}
      </span>
    </span>
  );
}

export function ShiftTools({ tools }: { tools: readonly ShiftTool[] }) {
  if (!tools.length) return null;
  const failing = tools.filter((tool) => tool.failed).length;
  return (
    <section data-home-tools className="flex flex-col gap-2 rounded-lg border border-content/10 p-3">
      <div className="flex items-baseline gap-2">
        <h2 className="text-[13px] font-medium text-content">Tools the agents used</h2>
        <span className="text-[11.5px] text-content/50">
          {failing ? `${failing} had failed calls` : "no failed calls"}
        </span>
      </div>
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {tools.slice(0, 12).map((tool) => (
          <div
            key={tool.tool}
            data-shift-tool={tool.tool}
            className="flex items-start gap-2 rounded-md border border-content/8 px-2.5 py-2"
          >
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-[12.5px] text-content/90">{tool.tool}</span>
              <span className="truncate text-[11px] text-content/45">
                {tool.calls} {tool.calls === 1 ? "call" : "calls"} · {tool.by.slice(0, 2).join(", ")}
                {tool.by.length > 2 ? ` +${tool.by.length - 2}` : ""}
              </span>
              {tool.failed ? (
                <span className="text-[11px] text-rose-400">
                  {tool.failed} failed
                </span>
              ) : null}
            </span>
            {tool.failed ? <span aria-label="Had failures" className="mt-1 size-1.5 shrink-0 rounded-full bg-rose-400" /> : null}
          </div>
        ))}
      </div>
      {tools.length > 12 ? <span className="text-[11px] text-content/40">+{tools.length - 12} more</span> : null}
    </section>
  );
}
