import { useMemo, useState, type ReactNode } from "react";
import { irgatLook, listIrgats } from "../../irgats/model/irgat";
import { useIrgatTaskLists, waitingUserTasks } from "../../irgats/hooks/useTaskLedger";
import { appendComposerInsert, requestInsertIntoChat } from "../../sessions/model/quoteDraft";
import { getComposerDraft, setComposerDraft } from "../../sessions/model/draftCache";
import { Activity, CheckCircle, Gauge, Inbox, Send, Sparkles, UserGroup } from "../../../shared/ui/icons";
import { hiddenFromFleet } from "../model/fleet";
import { buildShift } from "../model/shift";
import { laneOf, planShares, useDutyStatus, useIrgatHabits, useWaitingItems } from "../hooks/useHomeData";
import type { HomeViewProps } from "./HomeView";
import { AbotixDecisions, AbotixFinished, AbotixTeam } from "./AbotixHomeLeft";
import { AbotixBoard, AbotixHabits, AbotixHealth, AbotixUsage } from "./AbotixHomeRight";
import { AbotixMail, AbotixNotes, AbotixRecentSessions } from "./AbotixHomeDigest";

const DAY_MS = 24 * 60 * 60_000;

/**
 * Home in the Abotix look: a focus strip with a quick task box, four KPI
 * cards, then what needs the user and the team on the left and health,
 * usage, board and habits on the right. Every number is read live from what
 * the app already keeps; nothing here is sample data.
 */
export function AbotixHomeView({
  sessions,
  unseenFinishedIds,
  now,
  onOpenSession,
  onApproval,
  onOpenMailDraft,
}: HomeViewProps) {
  const visible = sessions.filter((session) => !hiddenFromFleet(session));
  const { count: requestCount, items: waitingItems } = useWaitingItems(sessions, now);
  const taskLists = useIrgatTaskLists();
  const waitingTasks = useMemo(() => waitingUserTasks(taskLists), [taskLists]);
  const working = visible.filter((session) => session.busy);
  const finished = visible.filter((session) => unseenFinishedIds.has(session.id) && !session.busy);
  const irgats = listIrgats();
  const habits = useIrgatHabits(now);
  const duty = useDutyStatus(now);
  const plans = useMemo(() => planShares(now), [now]);
  const shift = useMemo(
    () => buildShift(visible, { from: now - DAY_MS, to: now, laneOf, waiting: [] }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessions, now],
  );
  const waitingCount = requestCount + waitingTasks.length;
  const planPeak = plans.length ? Math.max(...plans.map((plan) => plan.used)) : null;
  const hour = new Date(now).getHours();
  const greeting = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  const jump = (id: string) =>
    document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });

  return (
    <div data-fleet-home data-abotix-home tabIndex={-1} className="abx-home min-h-0 flex-1 overflow-y-auto overscroll-none outline-none">
      <div className="abx-page">
        <header className="abx-head">
          <h1>{greeting}</h1>
          <p>
            {new Date(now).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" })} ·{" "}
            {irgats.length} {irgats.length === 1 ? "Irgat" : "Irgats"} · 24/7 {duty?.active ? "on duty" : "off"}
          </p>
        </header>

        <section className="abx-tray" aria-label="Today for you">
          <div className="abx-focus">
            <FocusCell icon={<Inbox className="size-4" />} tone="var(--abx-warn)" onClick={() => jump("abx-decisions")}
              title={waitingCount ? `${waitingCount} ${waitingCount === 1 ? "thing waits" : "things wait"} on you` : "Nothing waits on you"}
              detail={waitingItems[0] ? `Oldest: ${waitingItems[0].who} · ${waitingItems[0].project}` : "Approvals, questions and tasks land here."} />
            <FocusCell icon={<Activity className="size-4" />} tone="var(--abx-accent)" onClick={() => jump("abx-team")}
              title={`${working.length} ${working.length === 1 ? "agent" : "agents"} working`}
              detail={working.length ? working.slice(0, 3).map((session) => laneOf(session).name).join(", ") : "Everyone is idle right now."} />
            <FocusCell icon={<CheckCircle className="size-4" />} tone="var(--abx-ok)" onClick={() => jump("abx-finished")}
              title={`${finished.length} finished since you looked`}
              detail={`${shift.turns} ${shift.turns === 1 ? "turn" : "turns"} in the last 24 hours, ${shift.onOwn} on their own.`} />
          </div>
          <QuickTask irgats={irgats} onOpenSession={onOpenSession} />
        </section>

        <div className="abx-kpis">
          <Kpi icon={<Inbox className="size-4" />} label="Waiting on you" value={waitingCount} onClick={() => jump("abx-decisions")}
            rows={[["Requests", requestCount], ["Tasks", waitingTasks.length]]} />
          <Kpi icon={<Activity className="size-4" />} label="Working now" value={working.length} unit={`of ${visible.length} chats`} onClick={() => jump("abx-team")}
            rows={[["Irgats", irgats.length], ["Finished, unseen", finished.length]]} />
          <Kpi icon={<CheckCircle className="size-4" />} label="Turns · 24h" value={shift.turns}
            rows={[["On their own", shift.onOwn], ["Failed", shift.failed]]} />
          <Kpi icon={<Gauge className="size-4" />} label="Plan this week" value={planPeak == null ? "–" : `${planPeak}%`} unit={planPeak == null ? "no data yet" : "peak used"}
            rows={plans.length ? plans.map((plan) => [plan.name, `${plan.used}%`]) : [["Habits", habits.filter(({ habit }) => habit.enabled).length]]} />
        </div>

        <div className="abx-grid">
          <div className="abx-col">
            <AbotixDecisions items={waitingItems} tasks={waitingTasks} now={now} onOpenSession={onOpenSession} onApproval={onApproval} />
            <AbotixRecentSessions sessions={visible} now={now} onOpenSession={onOpenSession} />
            <AbotixTeam irgats={irgats} sessions={sessions} habits={habits} onOpenSession={onOpenSession} />
            <AbotixFinished finished={finished} now={now} onOpenSession={onOpenSession} />
          </div>
          <div className="abx-col">
            <AbotixMail now={now} onOpenMailDraft={onOpenMailDraft} />
            <AbotixNotes now={now} />
            <AbotixHealth duty={duty} now={now} />
            <AbotixUsage plans={plans} sessions={visible} now={now} />
            <AbotixBoard working={working} onOpenSession={onOpenSession} />
            <AbotixHabits habits={habits} now={now} />
          </div>
        </div>
      </div>
    </div>
  );
}

function FocusCell({ icon, tone, title, detail, onClick }: { icon: ReactNode; tone: string; title: string; detail: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick}>
      <span className="abx-icon-box" style={{ color: tone }}>{icon}</span>
      <span className="min-w-0">
        <b className="block font-medium text-[var(--abx-ink)]">{title}</b>
        <small className="abx-sub mt-0.5 block truncate text-[12.5px]">{detail}</small>
      </span>
    </button>
  );
}

function Kpi({ icon, label, value, unit, rows, onClick }: {
  icon: ReactNode;
  label: string;
  value: number | string;
  unit?: string;
  rows: (readonly [string, number | string])[];
  onClick?: () => void;
}) {
  const body = (
    <>
      <span className="abx-kpi-label">{icon}{label}</span>
      <span className="abx-kpi-value" data-kpi-value={label}>{value}{unit ? <small>{unit}</small> : null}</span>
      <hr />
      <span className="flex flex-col gap-2">
        {rows.map(([name, count]) => (
          <span key={name} className="flex items-center justify-between text-[var(--abx-muted)]">
            {name}<b className="abx-mono font-normal text-[var(--abx-strong)]">{count}</b>
          </span>
        ))}
      </span>
    </>
  );
  return onClick ? (
    <button type="button" className="abx-tray abx-kpi" onClick={onClick}>{body}</button>
  ) : (
    <div className="abx-tray abx-kpi">{body}</div>
  );
}

/** Types a task into an Irgat's own chat and opens it there, ready to send. */
function QuickTask({ irgats, onOpenSession }: { irgats: ReturnType<typeof listIrgats>; onOpenSession: (sessionId: string) => void }) {
  const ready = irgats.filter((irgat) => irgat.sessionId);
  const [text, setText] = useState("");
  const [picked, setPicked] = useState<string>();
  const target = ready.find((irgat) => irgat.id === picked) ?? ready[0];
  return (
    <form
      className="abx-quick"
      data-abx-quick
      onSubmit={(event) => {
        event.preventDefault();
        const sessionId = target?.sessionId;
        if (!sessionId || !text.trim()) return;
        if (!requestInsertIntoChat(sessionId, text.trim()))
          setComposerDraft(sessionId, appendComposerInsert(getComposerDraft(sessionId) ?? "", text.trim()));
        onOpenSession(sessionId);
        setText("");
      }}
    >
      <Sparkles className="ml-1 size-4 shrink-0 text-[var(--abx-accent)]" />
      <input
        value={text}
        onChange={(event) => setText(event.target.value)}
        placeholder={ready.length ? "Give an Irgat a task: it opens in its chat, ready to send" : "Open an Irgat once to hand it tasks from here"}
        aria-label="Task"
        disabled={!ready.length}
      />
      {ready.length ? (
        <select className="abx-select" aria-label="Irgat" value={target?.id} onChange={(event) => setPicked(event.target.value)}>
          {ready.map((irgat) => (
            <option key={irgat.id} value={irgat.id}>{irgatLook(irgat).name}</option>
          ))}
        </select>
      ) : (
        <UserGroup className="size-4 text-[var(--abx-faint)]" />
      )}
      <button type="submit" className="abx-btn-primary" disabled={!target || !text.trim()}>
        <Send className="size-3.5" />Open in chat
      </button>
    </form>
  );
}
