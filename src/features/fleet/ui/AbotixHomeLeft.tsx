import type { ReactNode } from "react";
import { irgatActiveSessionIds, irgatLook, irgatState, type Irgat, type IrgatState } from "../../irgats/model/irgat";
import type { WaitingUserTask } from "../../irgats/hooks/useTaskLedger";
import { taskActions } from "../../irgats/model/irgatTasks";
import { IrgatRailMascot } from "../../irgats/ui/IrgatRailMascot";
import { sessionDisplayTitle, type Session } from "../../sessions/model/session";
import { CheckCircle, Clock, Inbox, UserGroup } from "../../../shared/ui/icons";
import { snoozeChoices, snoozeEntry } from "../model/fleetSnooze";
import { when, who, type IrgatHabit } from "../hooks/useHomeData";
import type { HomeViewProps } from "./HomeView";
import type { WaitingItem } from "./WaitingCard";

export function AbotixTray({ id, icon, title, sub, extra, children }: {
  id?: string;
  icon: ReactNode;
  title: string;
  sub?: string;
  extra?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section id={id} className="abx-tray" data-abx-section={title}>
      <div className="abx-tray-head">
        <h2>
          {icon}
          {title}
          {sub ? <span className="abx-sub text-[12px] font-normal tracking-normal">{sub}</span> : null}
        </h2>
        {extra}
      </div>
      {children}
    </section>
  );
}

function since(at: number | undefined, now: number): string {
  if (at == null) return "";
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  return minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
}

/** Puts a request off until tomorrow morning, or the latest time it allows. */
function snooze(item: WaitingItem) {
  const entry = { sessionId: item.session.id, requests: [item.request] };
  const choices = snoozeChoices(entry);
  const choice = choices.find((option) => option.id === "tomorrow") ?? choices[choices.length - 1];
  if (choice) snoozeEntry(entry, choice.remindAt);
}

function requestTitle(item: WaitingItem): string {
  const { request } = item;
  if (request.kind === "approval") return request.label;
  return request.prompt.title?.trim() || request.prompt.questions[0]?.prompt.trim() || "A question for you";
}

export function AbotixDecisions({ items, tasks, now, onOpenSession, onApproval }: {
  items: readonly WaitingItem[];
  tasks: readonly WaitingUserTask[];
  now: number;
  onOpenSession: (sessionId: string) => void;
  onApproval?: HomeViewProps["onApproval"];
}) {
  const total = items.length + tasks.length;
  return (
    <AbotixTray id="abx-decisions" icon={<Inbox className="size-4" />} title="Waiting on you" sub={total ? `${total} open` : undefined}>
      <div className="abx-list" data-abx-decisions>
        {items.map((item) => (
          <div key={item.key} className="abx-item" data-abx-decision={item.request.kind}>
            <span className="min-w-0 flex-1">
              <b className="block truncate">{requestTitle(item)}</b>
              <span className="abx-sub mt-0.5 flex flex-wrap items-center gap-1.5 text-[12px]">
                <span className="abx-badge" data-tone={item.request.kind === "approval" ? "warn" : "accent"}>
                  {item.request.kind === "approval" ? "Approval" : "Question"}
                </span>
                {item.who} · {item.project}
                {item.since != null ? ` · ${since(item.since, now)}` : ""}
              </span>
            </span>
            <span className="flex shrink-0 gap-1.5">
              {item.request.kind === "approval" && onApproval ? (
                <>
                  <button type="button" className="abx-btn" data-tone="go" onClick={() => onApproval(item.session.id, item.request.requestId, "allow")}>Allow</button>
                  <button type="button" className="abx-btn" data-tone="bad" onClick={() => onApproval(item.session.id, item.request.requestId, "deny")}>Deny</button>
                </>
              ) : null}
              <button type="button" className="abx-btn" title="Until tomorrow morning; the agent keeps waiting" onClick={() => snooze(item)}>
                <Clock className="size-3.5" />Later
              </button>
              <button type="button" className="abx-btn" onClick={() => onOpenSession(item.session.id)}>
                {item.request.kind === "question" ? "Answer" : "Open"}
              </button>
            </span>
          </div>
        ))}
        {tasks.map((entry) => {
          const target = entry.task.sourceSessionId ?? entry.irgatSessionId;
          return (
            <div key={`${entry.irgatId}:${entry.task.id}`} className="abx-item" data-abx-decision="task">
              <span className="min-w-0 flex-1">
                <b className="block truncate">{entry.task.title}</b>
                <span className="abx-sub mt-0.5 flex flex-wrap items-center gap-1.5 text-[12px]">
                  <span className="abx-badge">Task</span>
                  {[entry.irgatName, entry.task.target].filter(Boolean).join(" · ")}
                </span>
              </span>
              <span className="flex shrink-0 gap-1.5">
                <button type="button" className="abx-btn" data-tone="go" onClick={() => void taskActions(entry.irgatId).done(entry.task.id)}>Done</button>
                {target ? <button type="button" className="abx-btn" onClick={() => onOpenSession(target)}>Open</button> : null}
              </span>
            </div>
          );
        })}
        {total ? null : (
          <p className="abx-empty">
            <CheckCircle className="mx-auto mb-1.5 size-5 text-[var(--abx-ok)]" />
            Nothing waits on you.
          </p>
        )}
      </div>
    </AbotixTray>
  );
}

/** The Irgat's most recently active chat, for "last topic". */
function lastChat(irgat: Irgat, byId: ReadonlyMap<string, Session>): Session | undefined {
  let latest: Session | undefined;
  for (const id of irgatActiveSessionIds(irgat)) {
    const session = byId.get(id);
    if (!session) continue;
    if (!latest || lastAt(session) > lastAt(latest)) latest = session;
  }
  return latest;
}

function lastAt(session: Session): number {
  for (let index = session.blocks.length - 1; index >= 0; index--) {
    const at = session.blocks[index].startedAt;
    if (at != null) return at;
  }
  return 0;
}

export function AbotixTeam({ irgats, sessions, habits, onOpenSession }: {
  irgats: readonly Irgat[];
  sessions: readonly Session[];
  habits: readonly IrgatHabit[];
  onOpenSession: (sessionId: string) => void;
}) {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  return (
    <AbotixTray id="abx-team" icon={<UserGroup className="size-4" />} title="Irgats & last topics">
      {irgats.length ? (
        <div className="abx-wall" data-abx-team>
          {irgats.map((irgat) => {
            const look = irgatLook(irgat);
            const latest = lastChat(irgat, byId);
            const main = irgat.sessionId ? byId.get(irgat.sessionId) : undefined;
            const busy = irgatActiveSessionIds(irgat).some((id) => byId.get(id)?.busy);
            const state: IrgatState = main ? irgatState(main) : { status: busy ? "working" : "idle" };
            const status = irgat.paused ? "Paused" : state.status === "needs-you" ? "Needs you" : busy ? "Working" : "Idle";
            const tone = status === "Working" ? "accent" : status === "Needs you" ? "warn" : undefined;
            const own = habits.filter((entry) => entry.irgatId === irgat.id && entry.habit.enabled).length;
            const open = latest?.id ?? irgat.sessionId;
            return (
              <button
                key={irgat.id}
                type="button"
                className="abx-tile"
                disabled={!open}
                onClick={() => open && onOpenSession(open)}
                data-abx-irgat={irgat.id}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <IrgatRailMascot name={look.mascot} color={look.color} status={busy ? "working" : "idle"} />
                  <b className="flex-1 truncate">{look.name}</b>
                  <span className="abx-badge" data-tone={tone}>{status}</span>
                </span>
                <span className="truncate text-[12.5px] text-[var(--abx-strong)]">
                  {latest ? sessionDisplayTitle(latest.title, latest.harness) : "No chat yet"}
                </span>
                <span className="abx-sub truncate text-[12px]">
                  {state.activity ?? `${irgat.projects.length} ${irgat.projects.length === 1 ? "project" : "projects"} · ${own} ${own === 1 ? "habit" : "habits"}`}
                </span>
              </button>
            );
          })}
        </div>
      ) : (
        <p className="abx-empty">No Irgats yet.</p>
      )}
    </AbotixTray>
  );
}

export function AbotixFinished({ finished, now, onOpenSession }: {
  finished: readonly Session[];
  now: number;
  onOpenSession: (sessionId: string) => void;
}) {
  return (
    <AbotixTray id="abx-finished" icon={<CheckCircle className="size-4" />} title="Finished while you were away" sub="not opened yet">
      <div className="abx-inner">
        {finished.length ? (
          finished.slice(0, 8).map((session) => {
            const title = sessionDisplayTitle(session.title, session.harness);
            const by = who(session);
            return (
            <button key={session.id} type="button" className="abx-row" onClick={() => onOpenSession(session.id)}>
              <span className="abx-dot" data-tone="ok" />
              <span className="min-w-0 flex-1">
                <b className="block truncate">{title}</b>
                {by === title ? null : <small className="abx-sub block truncate text-[12px]">{by}</small>}
              </span>
              <span className="abx-sub abx-mono shrink-0 text-[11.5px]">{lastAt(session) ? when(lastAt(session), now) : ""}</span>
            </button>
            );
          })
        ) : (
          <p className="abx-empty">Nothing new since you last looked.</p>
        )}
      </div>
    </AbotixTray>
  );
}
