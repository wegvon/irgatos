import { useEffect, useRef } from "react";
import { artifactCards } from "../../features/artifacts/artifacts";
import {
  findIrgat,
  irgatLook,
  listIrgats,
  resolveIrgatChoice,
  subscribeIrgats,
  type Irgat,
} from "../../features/irgats/model/irgat";
import { irgatCardsOf } from "../../features/irgats/model/irgatCards";
import { loadIrgatFiles } from "../../features/irgats/model/irgatFiles";
import {
  irgatWorkspaceCwd,
  revealArchivedIrgatChildSession,
} from "../../features/irgats/model/irgatWorkspace";
import { removeIrgatSessionScope } from "../../features/irgats/model/irgatScope";
import {
  clearHabitRun,
  habitReport,
  habitRunIrgat,
  markHabitRun,
  readOnlyUnsupported,
} from "../../features/irgats/model/irgatHabits";
import {
  claimTaskWake,
  dueTaskWakes,
  loadTasks,
  subscribeIrgatTasks,
  taskWakePrompt,
  taskWakeReason,
  updateTasks,
  type IrgatTask,
  type TaskSessionState,
  type TaskWake,
} from "../../features/irgats/model/irgatTasks";
import {
  ingestIrgatTurn,
  recallForIrgatTurn,
} from "../../features/irgats/model/memoryBear";
import type { ControlOutcome } from "../../features/orchestration/model/orchestration";
import {
  holdAccountId,
  usageLimitRegistry,
} from "../../features/quotas/model/usageLimitStore";
import {
  newSession,
  type RuntimeMode,
  type Session,
} from "../../features/sessions/model/session";
import {
  finalReply,
  watchRun,
  type HiddenRunSource,
  type IrgatHabitHost,
} from "./useIrgatHabits";
import { subscribeDutyTick } from "../../platform/tauri/duty";

export const TASKS_TICK_MS = 30_000;
/**
 * Sessions reopen for a while after start-up; until then a session the app
 * has not loaded yet is not taken to have stopped.
 */
export const TASKS_STARTUP_GRACE_MS = 60_000;

/** Only the newest scheduler wakes tasks, as with habits. */
const OWNER = "__irgatTasksScheduler";
type OwnedWindow = Window & { [OWNER]?: symbol };

/** What a wake-up posts and asks under in the Irgat's chat. */
function runSource(task: IrgatTask): HiddenRunSource {
  return { id: `task:${task.id}`, name: `Task · ${task.title}` };
}

/**
 * How a wake-up runs: the Irgat's own Permissions, never stricter than
 * editing freely, since nobody watches it step by step.
 */
export function taskRunMode(choice: { harness: string; runtimeMode?: RuntimeMode }): RuntimeMode {
  if (readOnlyUnsupported(choice.harness)) return "full-access";
  return choice.runtimeMode === "full-access" || choice.runtimeMode === "auto"
    ? choice.runtimeMode
    : "auto-accept-edits";
}

/** Whether one of the Irgat's own habit or task runs is mid-turn. */
export function irgatRunBusy(
  irgat: Pick<Irgat, "id">,
  sessions: readonly Session[],
): boolean {
  return sessions.some(
    (session) => session.busy && habitRunIrgat(session.id) === irgat.id,
  );
}

/**
 * Whether this wake-up has to wait: another run of the Irgat is going, or the
 * chat it reports to is mid-turn. Talking in an unrelated chat never holds it.
 */
export function taskWakeBlocked(
  irgat: Pick<Irgat, "id" | "sessionId">,
  task: Pick<IrgatTask, "sourceSessionId">,
  sessions: readonly Session[],
): boolean {
  if (irgatRunBusy(irgat, sessions)) return true;
  const target = task.sourceSessionId ?? irgat.sessionId;
  return sessions.some((session) => session.id === target && !!session.busy);
}

/**
 * Wakes each Irgat for its open tasks while the app is open: when a
 * scheduled task's time comes, or the session a task waits on stops, also
 * across restarts. Each wake-up is a hidden run like a habit's, posting to the
 * Irgat's chat only when the user should hear about it. One at a time across
 * all Irgats; never for a paused Irgat, while another of its runs is going, or
 * while the chat it reports to is mid-turn; at most one wake-up
 * per task every few minutes, and after a few without progress the task
 * goes to the user instead.
 */
export function useIrgatTasks(host: IrgatHabitHost, enabled = true) {
  const hostRef = useRef(host);
  hostRef.current = host;

  useEffect(() => {
    if (!enabled) return;
    const owner = Symbol("irgat-tasks");
    (window as OwnedWindow)[OWNER] = owner;
    const startedAt = Date.now();
    let stopped = false;
    let running = false;
    let checkAgain = false;

    const sessionState = (sessionId: string): TaskSessionState => {
      const session = hostRef.current.sessions().find((entry) => entry.id === sessionId);
      return session ? (session.busy ? "running" : "stopped") : "unknown";
    };
    const pastStartup = () => Date.now() - startedAt >= TASKS_STARTUP_GRACE_MS;

    const wake = async (irgatId: string, irgatSessionId: string, due: TaskWake) => {
      const host = hostRef.current;
      const irgatSession = await host.open(irgatSessionId);
      const record = findIrgat(irgatId);
      if (!irgatSession || stopped || !record || record.paused) return;
      if (taskWakeBlocked(record, due.task, host.sessions())) return;
      // Out of quota: the task waits rather than spending its wake-ups.
      const { harness } = resolveIrgatChoice(record, irgatSession);
      const accountId = holdAccountId(harness, undefined, irgatSession.cwd);
      if (usageLimitRegistry.get(harness, accountId)) return;
      const files = await loadIrgatFiles(irgatId);
      // The run starts in the Irgat's own folder, never the home folder.
      const runCwd = await irgatWorkspaceCwd(irgatId, irgatSession.cwd);
      if (stopped) return;
      const now = Date.now();
      // Claim from the latest ledger: it may have been settled, moved or
      // claimed by another window since it was read.
      const claim = await updateTasks(irgatId, (tasks) => {
        const latest = tasks.find((task) => task.id === due.task.id);
        const reason =
          latest && taskWakeReason(latest, now, sessionState, pastStartup());
        if (!latest || !reason) return { tasks, result: undefined };
        const claimed = claimTaskWake(latest, now);
        return {
          tasks: tasks.map((task) => (task.id === latest.id ? claimed.task : task)),
          result: { ...claimed, reason },
        };
      });
      const latestRecord = findIrgat(irgatId);
      if (!claim || stopped || !latestRecord) return;
      // Post reports and relay approvals back to the chat where the task started,
      // falling back to the Irgat's main chat when that session is no longer open.
      const sourceSession =
        claim.task.sourceSessionId && claim.task.sourceSessionId !== irgatSessionId
          ? await host.open(claim.task.sourceSessionId)
          : undefined;
      if (stopped) return;
      const targetSessionId = sourceSession?.id ?? irgatSessionId;
      const look = irgatLook(latestRecord);
      const source = runSource(claim.task);
      if (claim.escalated) {
        revealArchivedIrgatChildSession(targetSessionId);
        host.post(
          targetSessionId,
          source,
          `I've checked “${claim.task.title}” several times without settling it, so it's waiting on you now. ${claim.task.lastNote ?? ""}`.trim(),
          look.name,
        );
        return;
      }
      const choice = resolveIrgatChoice(latestRecord, irgatSession);
      const run: Session = {
        // Unattended, like a habit's run: with the Permissions the Irgat was
        // given, edits going ahead at least; what it still asks the Irgat's
        // rules answer, or the user in its chat (see watchRun).
        ...newSession(
          choice.harness,
          runCwd,
          choice.model,
          taskRunMode(choice),
          choice.modelSettings,
        ),
        ...(choice.providerAccountId ? { providerAccountId: choice.providerAccountId } : {}),
        title: `${look.name} · ${claim.task.title}`,
        ephemeral: true,
      };
      // Counted as one of the Irgat's runs, so its app access is the Irgat's.
      markHabitRun(run.id, irgatId);
      host.add(run);
      let outcome: ControlOutcome;
      try {
        // What this Irgat alone learned about the task's target; short timeout, never blocks.
        const recall = await recallForIrgatTurn({
          irgatId,
          irgatName: look.name,
          query: `${claim.task.title} ${claim.task.target ?? ""}`,
        });
        const wake = taskWakePrompt(look, files, claim.task, claim.reason, now);
        const prompt = `/operator ${recall ? `${wake}\n\n${recall}` : wake}`;
        // An approval asked in an archived chat would sit there unseen.
        const relay: IrgatHabitHost = {
          ...host,
          askApproval: (...args) => {
            revealArchivedIrgatChildSession(targetSessionId);
            return host.askApproval(...args);
          },
        };
        outcome = await watchRun(relay, targetSessionId, source, run.id, () => host.run(run.id, prompt));
      } catch (error) {
        outcome = {
          status: "failed",
          text: "",
          error: error instanceof Error ? error.message : String(error),
        };
      }
      const ranSession = host.sessions().find((session) => session.id === run.id);
      const reply = finalReply(ranSession) || outcome.text;
      const artifacts = artifactCards(ranSession?.blocks ?? []);
      const cards = irgatCardsOf(ranSession?.blocks ?? []);
      host.endApprovals(run.id);
      await host.remove(run.id).catch(() => undefined);
      void removeIrgatSessionScope(run.id).catch(() => undefined);
      clearHabitRun(run.id);
      const report = outcome.status === "completed" ? habitReport(reply) : undefined;
      if (report) {
        revealArchivedIrgatChildSession(targetSessionId);
        host.post(targetSessionId, source, report, look.name, artifacts, cards);
        void ingestIrgatTurn({
          irgatId,
          irgatName: look.name,
          // Its own conversation, so the chat's history stays the chat's.
          sessionId: `task:${claim.task.id}`,
          userText: "",
          assistantText: `Follow-up on my task "${claim.task.title}":\n${report}`,
        });
      }
      if (outcome.status !== "completed") {
        const attempts = claim.task.wakeAttempts;
        // Only over the wake-up it claimed: the run may have moved it on.
        await updateTasks(irgatId, (tasks) => ({
          tasks: tasks.map((task) =>
            task.id === claim.task.id && task.wakeAttempts === attempts
              ? {
                  ...task,
                  lastNote: `Wake-up ${attempts} did not finish: ${outcome.error ?? "the run stopped"}.`,
                }
              : task,
          ),
          result: undefined,
        })).catch(() => undefined);
      }
    };

    const tick = async () => {
      if ((window as OwnedWindow)[OWNER] !== owner) stopped = true;
      if (stopped) return;
      if (running) {
        checkAgain = true;
        return;
      }
      running = true;
      checkAgain = false;
      try {
        for (const irgat of listIrgats()) {
          if (stopped) return;
          // Tasks are opened from its chat or runs, so one never opened has none.
          if (!irgat.sessionId || irgat.paused) continue;
          if (irgatRunBusy(irgat, hostRef.current.sessions())) continue;
          const tasks = await loadTasks(irgat.id).catch(() => [] as IrgatTask[]);
          const due = dueTaskWakes(tasks, Date.now(), sessionState, pastStartup()).find(
            (wake) => !taskWakeBlocked(irgat, wake.task, hostRef.current.sessions()),
          );
          // One wake-up per Irgat per check; the next comes on the next tick.
          if (due)
            await wake(irgat.id, irgat.sessionId, due).catch((error) =>
              console.warn(`Task "${due.task.title}" could not wake`, error),
            );
        }
      } catch (error) {
        console.warn("Could not check Irgat tasks", error);
      } finally {
        running = false;
        if (checkAgain && !stopped) void tick();
      }
    };

    void tick();
    const timer = window.setInterval(() => void tick(), TASKS_TICK_MS);
    // Once start-up is over, sessions that never came back count as stopped.
    const graceTimer = window.setTimeout(() => void tick(), TASKS_STARTUP_GRACE_MS + 50);
    const onFocus = () => void tick();
    window.addEventListener("focus", onFocus);
    const stopTasks = subscribeIrgatTasks(() => void tick());
    // Hidden windows throttle the timer above; the native heartbeat does not.
    const stopDuty = subscribeDutyTick(() => void tick());
    // A resumed Irgat's due tasks wake now, not at the next tick.
    const pausedIds = () =>
      new Set(listIrgats().filter(({ paused }) => paused).map(({ id }) => id));
    let paused = pausedIds();
    const stopPauses = subscribeIrgats(() => {
      const before = paused;
      paused = pausedIds();
      if ([...before].some((id) => !paused.has(id))) void tick();
    });
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.clearTimeout(graceTimer);
      window.removeEventListener("focus", onFocus);
      stopTasks();
      stopDuty();
      stopPauses();
      if ((window as OwnedWindow)[OWNER] === owner) delete (window as OwnedWindow)[OWNER];
    };
  }, [enabled]);
}
