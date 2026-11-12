import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  findIrgat,
  irgatForSession,
  irgatLook,
  listIrgats,
} from "../../irgats/model/irgat";
import { habitScheduleLabel, loadHabits, type Habit } from "../../irgats/model/irgatHabits";
import { loadOutsideActions } from "../../irgats/model/outsideActions";
import {
  loadTeamMemory,
  subscribeTeamMemory,
} from "../../irgats/model/teamMemory";
import { memoryLines } from "../../irgats/model/irgatMemory";
import { IrgatRailMascot } from "../../irgats/ui/IrgatRailMascot";
import { getCachedRateLimits } from "../../providers/model/rateLimitsCache";
import type { RateLimitProvider } from "../../providers/model/rateLimits";
import { usageShares } from "../../quotas/model/irgatUsageShare";
import { sessionDisplayTitle, type Session } from "../../sessions/model/session";
import { fleetRequests } from "../model/fleet";
import {
  addWidget,
  removeWidget,
  subscribeWidgets,
  WIDGET_KINDS,
  widgetsSnapshot,
  type Widget,
  type WidgetKind,
} from "../model/widgets";
import { busyNote } from "../../irgats/model/irgatMessaging";

/**
 * Home: what needs the user, what the Irgats are doing, what got done, and
 * the board of widgets the Irgats keep current, on one page. Everything here
 * is read from what the app already keeps; nothing is computed by a model.
 */
type Props = {
  sessions: readonly Session[];
  unseenFinishedIds: ReadonlySet<string>;
  now: number;
  onOpenSession: (sessionId: string) => void;
};

function who(session: Session): string {
  const irgat = irgatForSession(session.id);
  return irgat ? irgatLook(irgat).name : sessionDisplayTitle(session.title, session.harness);
}

function Section({ title, extra, children }: { title: string; extra?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2" data-home-section={title}>
      <div className="flex items-center gap-2">
        <h2 className="text-[11px] font-medium uppercase tracking-wide text-content/45">{title}</h2>
        {extra}
      </div>
      {children}
    </section>
  );
}

function Row({ children, onClick }: { children: ReactNode; onClick?: () => void }) {
  const body = (
    <span className="flex min-w-0 flex-1 items-center gap-2 text-[12.5px] text-content/85">{children}</span>
  );
  return onClick ? (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center rounded-md px-2 py-1.5 text-left hover:bg-content/6"
    >
      {body}
    </button>
  ) : (
    <div className="flex items-center rounded-md px-2 py-1.5">{body}</div>
  );
}

function when(at: number, now: number): string {
  const date = new Date(at);
  const today = new Date(now).toDateString() === date.toDateString();
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return today ? time : `${date.toLocaleDateString([], { day: "numeric", month: "short" })} ${time}`;
}

const PROVIDERS: { id: RateLimitProvider; name: string }[] = [
  { id: "claude", name: "Claude" },
  { id: "codex", name: "Codex" },
];

/** Each provider's weekly use, split between the Irgats behind it (an estimate). */
function planShares(now: number) {
  return PROVIDERS.flatMap(({ id, name }) => {
    const limits = getCachedRateLimits(id);
    const week = limits.status === "ok" ? limits.weekly : null;
    if (!week || week.resetsAt == null) return [];
    const since = week.resetsAt - week.windowMinutes * 60_000;
    const shares = usageShares(id, "default", since).slice(0, 5);
    return [{ name, used: Math.round(week.usedPercent), shares, resetsAt: week.resetsAt, now }];
  });
}

export function HomeView({ sessions, unseenFinishedIds, now, onOpenSession }: Props) {
  const visible = sessions.filter((session) => !session.ephemeral && !session.inboxAsk);
  const waiting = visible.flatMap((session) =>
    fleetRequests(session).map((request) => ({ session, request })),
  );
  const working = visible.filter((session) => session.busy);
  const finished = visible.filter((session) => unseenFinishedIds.has(session.id) && !session.busy);
  const irgats = listIrgats();
  const [habits, setHabits] = useState<{ irgatId: string; habit: Habit }[]>([]);
  useEffect(() => {
    let live = true;
    void Promise.all(
      irgats.map(async (irgat) =>
        (await loadHabits(irgat.id).catch(() => [] as Habit[])).map((habit) => ({ irgatId: irgat.id, habit })),
      ),
    ).then((lists) => {
      if (live) setHabits(lists.flat());
    });
    return () => {
      live = false;
    };
    // Habits are read again each minute with the clock.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [now, irgats.length]);
  const nextHabits = habits
    .filter(({ habit }) => habit.enabled && habit.nextRunAt > now && habit.schedule.scheduleKind !== "event")
    .sort((a, b) => a.habit.nextRunAt - b.habit.nextRunAt)
    .slice(0, 4);
  const widgets = useSyncExternalStore(subscribeWidgets, widgetsSnapshot, () => []);
  const team = useSyncExternalStore(subscribeTeamMemory, loadTeamMemory, () => "");
  const teamFacts = memoryLines(team).filter((fact) => !fact.struck);
  const outside = useMemo(() => loadOutsideActions(now).slice(-8).reverse(), [now]);
  const plans = useMemo(() => planShares(now), [now]);

  return (
    <div data-fleet-home className="min-h-0 flex-1 overflow-y-auto overscroll-none">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-5 py-5">
        <p className="text-[14px] text-content">
          {waiting.length || working.length
            ? `${waiting.length ? `${waiting.length} ${waiting.length === 1 ? "thing waits" : "things wait"} on you` : "Nothing waits on you"} · ${working.length} ${working.length === 1 ? "agent" : "agents"} working`
            : "All caught up."}
        </p>

        <div className="grid gap-6 md:grid-cols-2">
          {waiting.length ? (
            <Section title="Waiting on you">
              {waiting.slice(0, 6).map(({ session, request }) => (
                <Row key={`${session.id}:${request.requestId}`} onClick={() => onOpenSession(session.id)}>
                  <strong className="shrink-0 font-medium">{who(session)}</strong>
                  <span className="truncate text-content/60">
                    {request.kind === "approval"
                      ? `wants to ${request.label}`
                      : request.prompt.title ?? request.prompt.questions[0]?.prompt ?? "asks something"}
                  </span>
                </Row>
              ))}
            </Section>
          ) : null}
          {working.length ? (
            <Section title="Working now">
              {working.slice(0, 6).map((session) => (
                <Row key={session.id} onClick={() => onOpenSession(session.id)}>
                  <strong className="shrink-0 font-medium">{who(session)}</strong>
                  <span className="truncate text-content/55">
                    {(busyNote(session) ?? "Working").replace(/\. It reads this.*$/, "")}
                  </span>
                </Row>
              ))}
            </Section>
          ) : null}
          {finished.length ? (
            <Section title="Finished since you looked">
              {finished.slice(0, 6).map((session) => (
                <Row key={session.id} onClick={() => onOpenSession(session.id)}>
                  <strong className="shrink-0 font-medium">{who(session)}</strong>
                  <span className="truncate text-content/55">
                    {sessionDisplayTitle(session.title, session.harness)}
                  </span>
                </Row>
              ))}
            </Section>
          ) : null}
          {nextHabits.length ? (
            <Section title="Coming up">
              {nextHabits.map(({ irgatId, habit }) => {
                const irgat = findIrgat(irgatId);
                return (
                  <Row key={`${irgatId}:${habit.id}`}>
                    <strong className="shrink-0 font-medium">{irgat ? irgatLook(irgat).name : "Irgat"}</strong>
                    <span className="truncate text-content/60">{habit.name}</span>
                    <span className="ml-auto shrink-0 text-[11px] text-content/40">
                      {when(habit.nextRunAt, now)} · {habitScheduleLabel(habit.schedule)}
                    </span>
                  </Row>
                );
              })}
            </Section>
          ) : null}
        </div>

        <WidgetBoard widgets={widgets} irgats={irgats.map((irgat) => ({ id: irgat.id, name: irgatLook(irgat).name }))} />

        <Section title="Team">
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3" data-home-team>
            {irgats.map((irgat) => {
              const look = irgatLook(irgat);
              const busy = sessions.some(
                (session) => session.busy && irgatForSession(session.id)?.id === irgat.id,
              );
              const own = habits.filter((entry) => entry.irgatId === irgat.id).length;
              return (
                <div key={irgat.id} className="flex flex-col gap-1.5 rounded-lg border border-content/10 p-2.5">
                  <div className="flex items-center gap-2">
                    <IrgatRailMascot name={look.mascot} color={look.color} status={busy ? "working" : "idle"} />
                    <strong className="text-[12.5px] font-medium text-content">{look.name}</strong>
                    <span className="ml-auto text-[11px] text-content/40">
                      {busy ? "working" : irgat.paused ? "paused" : "idle"}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {(irgat.abilities ?? []).slice(0, 4).map((ability) => (
                      <span key={ability} className="rounded bg-content/6 px-1.5 py-0.5 text-[10.5px] text-content/65">
                        {ability}
                      </span>
                    ))}
                    {irgat.abilities?.length ? null : (
                      <span className="text-[10.5px] text-content/40">No abilities yet: rooms can't pick it</span>
                    )}
                  </div>
                  <span className="text-[10.5px] text-content/40">
                    {irgat.projects.length} {irgat.projects.length === 1 ? "project" : "projects"} · {own}{" "}
                    {own === 1 ? "habit" : "habits"}
                  </span>
                </div>
              );
            })}
          </div>
        </Section>

        <div className="grid gap-6 md:grid-cols-2">
          {plans.length ? (
            <Section title="Plan this week (estimate)">
              {plans.map((plan) => (
                <div key={plan.name} className="flex flex-col gap-1 px-2 text-[12px] text-content/75">
                  <span>
                    {plan.name}: {plan.used}% used
                  </span>
                  {plan.shares.map((share) => (
                    <span key={share.name} className="flex items-center gap-2 text-content/55">
                      <span className="w-28 truncate">{share.name}</span>
                      <span className="h-1.5 flex-1 rounded bg-content/8">
                        <span
                          className="block h-full rounded bg-accent/70"
                          style={{ width: `${Math.round(share.share * 100)}%` }}
                        />
                      </span>
                      <span className="w-10 text-right tabular-nums">~{Math.round(share.share * plan.used)}%</span>
                    </span>
                  ))}
                </div>
              ))}
            </Section>
          ) : null}
          {outside.length ? (
            <Section title="Done outside this Mac">
              {outside.map((action) => (
                <Row key={`${action.at}:${action.what}`}>
                  <strong className="shrink-0 font-medium">{action.who}</strong>
                  <span className="truncate text-content/55">
                    {action.targets[0] ?? action.what}
                  </span>
                  <span className="ml-auto shrink-0 text-[11px] text-content/40">{when(action.at, now)}</span>
                </Row>
              ))}
            </Section>
          ) : null}
          {teamFacts.length ? (
            <Section title="What every Irgat keeps in mind">
              {teamFacts.slice(-8).map((fact) => (
                <Row key={fact.index}>
                  <span className="truncate text-content/70">{fact.text}</span>
                </Row>
              ))}
            </Section>
          ) : null}
        </div>
      </div>
    </div>
  );
}

const KIND_LABEL: Record<WidgetKind, string> = {
  kpi: "Number",
  list: "List",
  text: "Text",
  line: "Line",
  bars: "Bars",
};

const EVERY: Record<string, { label: string; schedule: unknown }> = {
  hourly: { label: "Every hour", schedule: { kind: "hourly", minute: 7 } },
  morning: { label: "Every morning", schedule: { kind: "daily", time: "08:50" } },
  weekdays: { label: "Weekday mornings", schedule: { kind: "weekdays", time: "08:50" } },
};

function WidgetBoard({ widgets, irgats }: { widgets: readonly Widget[]; irgats: { id: string; name: string }[] }) {
  const [adding, setAdding] = useState(false);
  return (
    <Section
      title="Board"
      extra={
        irgats.length ? (
          <button
            type="button"
            onClick={() => setAdding((open) => !open)}
            className="rounded px-1.5 py-0.5 text-[11px] text-content/55 hover:bg-content/8 hover:text-content"
          >
            {adding ? "Cancel" : "+ Widget"}
          </button>
        ) : null
      }
    >
      {adding ? <WidgetForm irgats={irgats} onDone={() => setAdding(false)} /> : null}
      {widgets.length ? (
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4" data-home-widgets>
          {widgets.map((widget) => (
            <WidgetCard key={widget.id} widget={widget} owner={irgats.find((irgat) => irgat.id === widget.irgatId)?.name} />
          ))}
        </div>
      ) : adding ? null : (
        <p className="px-2 text-[12px] text-content/45">
          No widgets yet. Add one, or ask an Irgat: “put open PRs on my board”.
        </p>
      )}
    </Section>
  );
}

function WidgetCard({ widget, owner }: { widget: Widget; owner?: string }) {
  const max = Math.max(1, ...(widget.points ?? []));
  return (
    <div
      data-widget={widget.id}
      className={`group/widget flex min-h-28 flex-col gap-1 rounded-lg border border-content/10 p-3 ${
        widget.kind === "list" || widget.kind === "text" ? "sm:col-span-2" : ""
      }`}
    >
      <div className="flex items-center gap-2">
        <span className="truncate text-[11.5px] text-content/55">{widget.title}</span>
        <button
          type="button"
          aria-label={`Remove ${widget.title}`}
          onClick={() => void removeWidget(widget.id)}
          className="ml-auto text-[11px] text-content/35 opacity-0 hover:text-content group-hover/widget:opacity-100"
        >
          ✕
        </button>
      </div>
      {widget.updatedAt == null ? (
        <span className="text-[12px] text-content/40">Waiting for {owner ?? "its Irgat"}…</span>
      ) : widget.kind === "kpi" ? (
        <div className="flex items-baseline gap-2">
          <span className="text-[26px] font-semibold tabular-nums text-content">{widget.value ?? "–"}</span>
          {widget.change ? <span className="text-[12px] text-content/55">{widget.change}</span> : null}
        </div>
      ) : widget.kind === "list" ? (
        <ul className="flex flex-col gap-0.5">
          {(widget.items ?? []).map((item) => (
            <li key={item.label} className="flex items-center gap-2 text-[12px]">
              <span className={`size-1.5 rounded-full ${item.status === "warn" ? "bg-amber-400" : item.status === "ok" ? "bg-emerald-400" : "bg-content/25"}`} />
              <span className="truncate text-content/80">{item.label}</span>
              {item.value ? <span className="ml-auto text-content/55 tabular-nums">{item.value}</span> : null}
            </li>
          ))}
        </ul>
      ) : widget.kind === "text" ? (
        <p className="text-[12.5px] leading-relaxed text-content/80">{widget.text}</p>
      ) : (
        <div className="flex h-14 items-end gap-0.5" aria-label={`${widget.title} chart`}>
          {(widget.points ?? []).map((point, index) => (
            <span
              key={index}
              title={`${widget.labels?.[index] ?? ""} ${point}`}
              className={`flex-1 rounded-sm ${widget.kind === "bars" ? "bg-accent/70" : "bg-accent/40"}`}
              style={{ height: `${Math.max(4, (point / max) * 100)}%` }}
            />
          ))}
        </div>
      )}
      {widget.note ? <span className="text-[11px] text-content/50">{widget.note}</span> : null}
      <span className="mt-auto text-[10px] text-content/35">
        {owner ?? "An Irgat"}
        {widget.updatedAt ? ` · ${new Date(widget.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}
      </span>
    </div>
  );
}

function WidgetForm({ irgats, onDone }: { irgats: { id: string; name: string }[]; onDone: () => void }) {
  const [title, setTitle] = useState("");
  const [follow, setFollow] = useState("");
  const [irgatId, setIrgatId] = useState(irgats[0]?.id ?? "");
  const [kind, setKind] = useState<WidgetKind>("kpi");
  const [every, setEvery] = useState("morning");
  const [alert, setAlert] = useState("");
  const [error, setError] = useState<string>();
  const field = "h-7 rounded-md border border-content/12 bg-transparent px-2 text-[12px] text-content outline-none focus:border-content/30";
  return (
    <form
      data-widget-form
      className="flex flex-col gap-2 rounded-lg border border-content/12 p-3"
      onSubmit={(event) => {
        event.preventDefault();
        void addWidget({ title, instructions: follow, irgatId, kind, alert: alert || undefined, schedule: EVERY[every].schedule })
          .then(onDone)
          .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)));
      }}
    >
      <input className={field} placeholder="Title, e.g. Open PRs" value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Widget title" />
      <input className={field} placeholder="What to follow, e.g. open pull requests in penduses" value={follow} onChange={(e) => setFollow(e.target.value)} aria-label="What to follow" />
      <div className="flex flex-wrap gap-2">
        <select className={field} value={irgatId} onChange={(e) => setIrgatId(e.target.value)} aria-label="Kept by">
          {irgats.map((irgat) => (
            <option key={irgat.id} value={irgat.id}>{irgat.name}</option>
          ))}
        </select>
        <select className={field} value={kind} onChange={(e) => setKind(e.target.value as WidgetKind)} aria-label="Shown as">
          {WIDGET_KINDS.map((option) => (
            <option key={option} value={option}>{KIND_LABEL[option]}</option>
          ))}
        </select>
        <select className={field} value={every} onChange={(e) => setEvery(e.target.value)} aria-label="Updated">
          {Object.entries(EVERY).map(([key, option]) => (
            <option key={key} value={key}>{option.label}</option>
          ))}
        </select>
      </div>
      <input className={field} placeholder="Tell me in chat when… (optional), e.g. more than 5" value={alert} onChange={(e) => setAlert(e.target.value)} aria-label="Alert" />
      {error ? <p role="alert" className="text-[11.5px] text-red-400">{error}</p> : null}
      <button type="submit" disabled={!title.trim() || !follow.trim() || !irgatId} className="self-start rounded-md bg-content/10 px-3 py-1 text-[12px] text-content hover:bg-content/15 disabled:opacity-40">
        Add widget
      </button>
    </form>
  );
}
