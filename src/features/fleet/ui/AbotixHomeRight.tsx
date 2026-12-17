import { useMemo, useSyncExternalStore } from "react";
import { friendlyLimitName, machineDetail, machineGroups } from "../../abotix/model/machines";
import { loadRecents, recentsSnapshot, subscribeProjectPathsChanged } from "../../projects/model/recents";
import { useRemoteMachines, useRemoteMachinesOnline } from "../../connections/model/connections";
import { useGoals } from "../../goals/model/goalStore";
import { habitScheduleLabel } from "../../irgats/model/irgatHabits";
import { busyNote } from "../../irgats/model/irgatMessaging";
import { getAllRateLimits, subscribeRateLimits } from "../../providers/model/rateLimitsCache";
import type { Session } from "../../sessions/model/session";
import type { DutyStatus } from "../../../platform/tauri/duty";
import { Activity, Clock, Gauge, Kanban } from "../../../shared/ui/icons";
import { subscribeWidgets, widgetsSnapshot } from "../model/widgets";
import { irgatName, upcomingHabits, when, who, type IrgatHabit, type PlanShare } from "../hooks/useHomeData";
import { AbotixTray } from "./AbotixHomeLeft";

type Tone = "ok" | "warn" | "bad" | "accent" | undefined;

function HealthRow({ tone, name, detail, state }: { tone: Tone; name: string; detail: string; state: string }) {
  return (
    <div className="abx-row" data-abx-health={name}>
      <span className="abx-dot" data-tone={tone} />
      <span className="min-w-0 flex-1">
        <b className="block truncate">{name}</b>
        <small className="abx-sub block truncate text-[12px]">{detail}</small>
      </span>
      <span className="abx-badge" data-tone={tone}>{state}</span>
    </div>
  );
}

/** The 24/7 heartbeat, every connected machine and each provider's limit check. */
export function AbotixHealth({ duty, now }: { duty: DutyStatus | null; now: number }) {
  const { machines } = useRemoteMachines();
  const online = useRemoteMachinesOnline(machines.map((machine) => machine.id));
  const limits = useSyncExternalStore(subscribeRateLimits, getAllRateLimits, getAllRateLimits);
  const providers = Object.entries(limits).filter(([, value]) => value.status !== "idle");
  // Bumped whenever a project is added, removed or reordered, so counts stay live.
  const recentsVersion = useSyncExternalStore(subscribeProjectPathsChanged, recentsSnapshot, recentsSnapshot);
  const groups = useMemo(
    // No cwd: Home lists only connected machines, and opening a remote
    // project always saves it to recents first (rememberProject).
    () => machineGroups(loadRecents(), "", machines),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [machines, recentsVersion],
  );
  // The native heartbeat ticks every 30 s; two missed ticks read as stalled.
  const stale = duty?.active && now - duty.lastTickMs > 90_000;
  return (
    <AbotixTray icon={<Activity className="size-4" />} title="System & service health">
      <div className="abx-inner" data-abx-health-list>
        <HealthRow
          name="24/7 duty"
          tone={duty == null ? undefined : !duty.active ? "warn" : stale ? "bad" : "ok"}
          state={duty == null ? "Unknown" : !duty.active ? "Off" : stale ? "Stalled" : "Running"}
          detail={duty?.lastTickMs ? `Last heartbeat ${when(duty.lastTickMs, now)}` : "Heartbeat not reported"}
        />
        {machines.map((machine) => {
          const up = online[machine.id];
          const projects = groups.find((group) => group.machine?.id === machine.id)?.projects.length ?? 0;
          return (
            <HealthRow
              key={machine.id}
              name={machine.name}
              tone={up == null ? undefined : up ? "ok" : "bad"}
              state={up == null ? "Checking" : up ? "Online" : "Offline"}
              detail={machineDetail(projects, up)}
            />
          );
        })}
        {providers.map(([key, value]) => (
          <HealthRow
            key={key}
            name={friendlyLimitName(key, machines)}
            tone={value.status === "ok" ? "ok" : value.status === "fetching" ? "accent" : "warn"}
            state={value.status === "ok" ? "Limits OK" : value.status === "fetching" ? "Checking" : "No data"}
            detail={value.weekly ? `${Math.round(value.weekly.usedPercent)}% of the week used` : "Usage limits"}
          />
        ))}
      </div>
    </AbotixTray>
  );
}

const WEEK_MS = 7 * 24 * 60 * 60_000;

function lastAt(session: Session): number {
  for (let index = session.blocks.length - 1; index >= 0; index--) {
    const at = session.blocks[index].startedAt;
    if (at != null) return at;
  }
  return 0;
}

/** Weekly plan use per provider, then the chats of the last 7 days by model. */
export function AbotixUsage({ plans, sessions, now }: { plans: readonly PlanShare[]; sessions: readonly Session[]; now: number }) {
  const byModel = new Map<string, number>();
  for (const session of sessions) {
    if (now - lastAt(session) > WEEK_MS) continue;
    const model = session.model || "default";
    byModel.set(model, (byModel.get(model) ?? 0) + 1);
  }
  const models = [...byModel].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const most = Math.max(1, ...models.map(([, count]) => count));
  return (
    <AbotixTray icon={<Gauge className="size-4" />} title="Model usage" sub="last 7 days">
      <div className="flex flex-col gap-3 px-4 pb-3" data-abx-usage>
        {plans.map((plan) => (
          <UsageBar key={plan.name} name={`${plan.name} plan`} share={plan.used / 100} value={`${plan.used}%`} />
        ))}
        {models.map(([model, count]) => (
          <UsageBar key={model} name={model} share={count / most} value={`${count} ${count === 1 ? "chat" : "chats"}`} />
        ))}
        {plans.length || models.length ? null : <p className="abx-empty">No chats in the last 7 days.</p>}
      </div>
    </AbotixTray>
  );
}

function UsageBar({ name, share, value }: { name: string; share: number; value: string }) {
  return (
    <div className="grid grid-cols-[minmax(0,7rem)_1fr_auto] items-center gap-2.5 text-[var(--abx-muted)]">
      <span className="truncate">{name}</span>
      <span className="abx-bar"><span style={{ width: `${Math.max(2, Math.min(100, Math.round(share * 100)))}%` }} /></span>
      <span className="abx-mono text-right text-[12px]">{value}</span>
    </div>
  );
}

/** Board widgets with a value, open goals and what runs right now. */
export function AbotixBoard({ working, onOpenSession }: { working: readonly Session[]; onOpenSession: (sessionId: string) => void }) {
  const widgets = useSyncExternalStore(subscribeWidgets, widgetsSnapshot, () => []);
  const goals = useGoals().filter((goal) => goal.doneAt == null);
  return (
    <AbotixTray icon={<Kanban className="size-4" />} title="Board & goals">
      <div className="abx-inner" data-abx-board>
        {widgets.slice(0, 4).map((widget) => (
          <div key={widget.id} className="abx-row">
            <span className="abx-dot" data-tone="accent" />
            <span className="min-w-0 flex-1 truncate"><b>{widget.title}</b></span>
            <span className="abx-mono shrink-0 text-[12px] text-[var(--abx-strong)]">
              {widget.updatedAt == null ? "waiting" : widget.value ?? widget.items?.length ?? widget.note ?? ""}
            </span>
          </div>
        ))}
        {goals.slice(0, 4).map((goal) => {
          const main = goal.links.find((link) => link.role === "main") ?? goal.links[0];
          const met = goal.criteria?.filter((criterion) => criterion.verdict === "met").length ?? 0;
          return (
            <button key={goal.id} type="button" className="abx-row" disabled={!main} onClick={() => main && onOpenSession(main.sessionId)}>
              <span className="abx-dot" data-tone="warn" />
              <span className="min-w-0 flex-1 truncate"><b>{goal.title}</b></span>
              {goal.criteria?.length ? <span className="abx-badge" data-tone="accent">{met}/{goal.criteria.length}</span> : null}
            </button>
          );
        })}
        {widgets.length || goals.length ? null : <p className="abx-empty">No widgets or open goals.</p>}
      </div>
      <div className="abx-foot">
        <span>Running now</span>
        <span className="abx-badge" data-tone="accent">{working.length}</span>
      </div>
      <div className="flex flex-col px-2 pb-2">
        {working.slice(0, 5).map((session) => (
          <button key={session.id} type="button" className="abx-row" onClick={() => onOpenSession(session.id)}>
            <span className="abx-dot" data-tone="accent" />
            <b className="shrink-0">{who(session)}</b>
            <span className="abx-sub truncate">{(busyNote(session) ?? "Working").replace(/\. It reads this.*$/, "")}</span>
          </button>
        ))}
      </div>
    </AbotixTray>
  );
}

export function AbotixHabits({ habits, now }: { habits: readonly IrgatHabit[]; now: number }) {
  const next = upcomingHabits(habits, now, 5);
  const off = habits.filter(({ habit }) => !habit.enabled && habit.finishedAt == null).length;
  return (
    <AbotixTray icon={<Clock className="size-4" />} title="24/7 habits">
      <div className="abx-inner" data-abx-habits>
        {next.map(({ irgatId, habit }) => (
          <div key={`${irgatId}:${habit.id}`} className="abx-row">
            <span className="abx-dot" data-tone={habit.lastError ? "bad" : "ok"} />
            <span className="min-w-0 flex-1">
              <b className="block truncate">{habit.name}</b>
              <small className="abx-sub block truncate text-[12px]">{irgatName(irgatId)} · {habitScheduleLabel(habit.schedule)}</small>
            </span>
            <span className="abx-mono abx-sub shrink-0 text-[11.5px]">{when(habit.nextRunAt, now)}</span>
          </div>
        ))}
        {next.length ? null : <p className="abx-empty">No scheduled habits.</p>}
      </div>
      <div className="abx-foot">
        <span>{off ? `${off} turned off` : "All habits on"}</span>
        <span className="abx-mono">{habits.filter(({ habit }) => habit.enabled).length} on</span>
      </div>
    </AbotixTray>
  );
}
