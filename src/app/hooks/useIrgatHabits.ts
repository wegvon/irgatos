import { useEffect, useRef } from "react";
import { ingestHabitReport } from "../../features/irgats/model/memoryBear";
import { getCachedRateLimits } from "../../features/providers/model/rateLimitsCache";
import type { RateLimitProvider } from "../../features/providers/model/rateLimits";
import { nearLimitResetAt } from "../../features/quotas/model/usageReserve";

import { notifyHabitApproval } from "../../features/notifications/model/notifications";
import type { ControlOutcome } from "../../features/orchestration/model/orchestration";
import {
  newSession,
  type Block,
  type Session,
} from "../../features/sessions/model/session";
import {
  findIrgat,
  listIrgats,
  irgatLook,
  resolveIrgatChoice,
  subscribeIrgats,
} from "../../features/irgats/model/irgat";
import { loadIrgatFiles } from "../../features/irgats/model/irgatFiles";
import { irgatWorkspaceCwd } from "../../features/irgats/model/irgatWorkspace";
import {
  cachedIrgatWorkspaceDir,
  irgatWorkspacePath,
  removeIrgatSessionScope,
} from "../../features/irgats/model/irgatScope";
import { mainIrgatId } from "../../features/irgats/model/mainIrgat";
import { ruleDecision } from "../../features/irgats/model/irgatRules";
import {
  artifactCards,
  type ArtifactCard,
} from "../../features/artifacts/artifacts";
import {
  irgatCardsOf,
  type IrgatCard,
} from "../../features/irgats/model/irgatCards";
import {
  afterRun,
  claimHabit,
  clearHabitRun,
  dueHabits,
  runsWhilePaused,
  HABIT_STOPPED_REASON,
  habitStopRequested,
  hiddenRunIrgat,
  readOnlyStepDecision,
  habitAppActions,
  habitStepDecision,
  hiddenRunMode,
  readOnlyUnsupported,
  HABIT_APPROVAL_WAIT_MS,
  HABIT_RUN_TIMEOUT_MS,
  habitReport,
  holdHabitForQuota,
  isHiddenRunTrusted,
  isRelayed,
  userAnsweredRequest,
  habitRunPrompt,
  loadHabits,
  markHabitRun,
  setHabitRunning,
  subscribeCheckHabitsNow,
  updateHabits,
  type Habit,
} from "../../features/irgats/model/irgatHabits";
import {
  askHabitApproval,
  checkHabitCondition,
  delayHabit,
  habitGuardStage,
  skipHabit,
} from "../../features/irgats/model/habitGuards";
import type { HarnessId } from "../../features/sessions/model/session";
import type { UsageLimitHold } from "../../features/quotas/model/usageLimitRegistry";
import {
  holdAccountId,
  usageLimitRegistry,
} from "../../features/quotas/model/usageLimitStore";
import { subscribeDutyTick } from "../../platform/tauri/duty";

const RATE_LIMIT_PROVIDERS = new Set(["claude", "codex", "opencode", "devin", "cursor"]);
function rateLimitProvider(harness: string): harness is RateLimitProvider {
  return RATE_LIMIT_PROVIDERS.has(harness);
}

const TICK_MS = 60_000;

/**
 * Only the newest scheduler runs habits. A hot reload in development can
 * leave an older copy of this hook running beside the new one, with its own
 * idea of what is running; the newest claims the window and the rest stop.
 */
const OWNER = "__irgatHabitsScheduler";
type OwnedWindow = Window & { [OWNER]?: symbol };

/** What a hidden run posts and asks under: a habit, or a task's wake-up. */
export type HiddenRunSource = Pick<Habit, "id" | "name"> &
  Partial<Pick<Habit, "readOnly" | "freeHand" | "appActions">>;

export type IrgatHabitHost = {
  sessions(): Session[];
  /** Loads a session into the app if it is not open. */
  open(sessionId: string): Promise<Session | undefined>;
  /** Adds a hidden session to the app's state. */
  add(session: Session): void;
  /** Sends a turn and resolves once it settles. */
  run(sessionId: string, prompt: string): Promise<ControlOutcome>;
  /** Stops a session if it is busy, then deletes it. */
  remove(sessionId: string): Promise<void>;
  /** Adds a message to the Irgat's chat and lets the user know. */
  post(
    irgatSessionId: string,
    habit: HiddenRunSource,
    text: string,
    title: string,
    artifacts?: ArtifactCard[],
    cards?: IrgatCard[],
  ): void;
  /** Puts an approval the run is waiting on to the user, in the Irgat's chat. */
  askApproval(
    irgatSessionId: string,
    habit: HiddenRunSource,
    runId: string,
    block: Block,
  ): void;
  /** Withdraws the run's unanswered approvals from the chat once it ends. */
  endApprovals(runId: string): void;
  /** Answers one of the run's approvals without asking the user. */
  respond(runId: string, requestId: number, decision: "allow" | "deny"): void;
};

const POLL_MS = 2_000;

/** The last thing the run said, which is its message to the user. */
export function finalReply(session: Session | undefined): string {
  if (!session) return "";
  for (let i = session.blocks.length - 1; i >= 0; i--) {
    const block = session.blocks[i];
    if (block.role === "user") break;
    if (block.role === "assistant" && !block.tool && block.text.trim())
      return block.text;
  }
  return "";
}

/**
 * Whether a Vault card the run asked for (a secret to enter, or a value to
 * allow) still waits on the user, in whichever chat it was shown.
 */
export function waitingOnSecret(sessions: readonly Session[], runId: string): boolean {
  return sessions.some((session) =>
    session.blocks.some(
      (block) =>
        (block.secretRequest?.sessionId === runId && block.secretRequest.state === "pending") ||
        (block.secretApproval?.sessionId === runId && block.secretApproval.state === "pending"),
    ),
  );
}

/**
 * How a run that went on after its Vault card ended: the turn that asked
 * for the card is over, so the last turn's state tells it.
 */
export function resumedOutcome(run: Session | undefined): ControlOutcome {
  if (!run) return { status: "failed", text: "", error: "The run was closed." };
  if (run.usageLimit)
    return { status: "failed", text: "", error: "It ran into the usage limit." };
  return { status: "completed", text: finalReply(run) };
}

/**
 * Polls the run stays idle after its resumed turn before it counts as done;
 * the answer starts that turn (connectSecretRequests).
 */
const SECRET_RESUME_POLLS = 5;
/** Polls to wait for the resumed turn to show at all before giving up on it. */
const SECRET_RESUME_START_POLLS = 30;

/**
 * Sends the run's turn and waits for it, relaying any approval it asks for to
 * the Irgat's chat. Only time spent working counts toward the timeout; time
 * waiting on the user has its own, much longer limit. A turn that ended on a
 * Vault card is not over: the run goes on once the user answers it.
 */
export async function watchRun(
  host: IrgatHabitHost,
  irgatId: string,
  habit: HiddenRunSource,
  runId: string,
  start: () => Promise<ControlOutcome>,
): Promise<ControlOutcome> {
  let settled: ControlOutcome | undefined;
  const turn = start().then(
    (outcome) => (settled = outcome),
    (error: unknown) =>
      (settled = {
        status: "failed",
        text: "",
        error: error instanceof Error ? error.message : String(error),
      }),
  );
  let working = 0;
  let waiting = 0;
  // By block: a turn the run goes on in after a Vault card counts from 1 again.
  const answered = new Set<string>();
  // Tasks pass the chat to report to here; the run knows its Irgat.
  const owner = findIrgat(hiddenRunIrgat(runId) ?? irgatId);
  // The run was added with its cwd in the Irgat's workspace (habits and
  // tasks alike); a home-folder fallback is never treated as one.
  const ownWorkspace =
    owner &&
    (cachedIrgatWorkspaceDir(owner.id) ??
      irgatWorkspacePath(owner.id, host.sessions().find((s) => s.id === runId)?.cwd));
  const scope = owner && {
    assignedProjects: owner.projects,
    ...(ownWorkspace ? { ownWorkspace } : {}),
    isChief: owner.id === mainIrgatId(),
  };
  let secretAsked = false;
  // After an answered card: whether the run was seen working again, idle
  // polls since, polls since the answer, and its blocks at the answer.
  let resumed = false;
  let idleSinceResume = 0;
  let sinceAnswer = 0;
  let blocksAtAnswer = -1;
  for (;;) {
    const poll = new Promise((r) => setTimeout(r, POLL_MS));
    // Once the turn is over only the poll waits, or this would spin.
    await (settled ? poll : Promise.race([turn, poll]));
    const sessions = host.sessions();
    const runSession = sessions.find((session) => session.id === runId);
    const secretWaiting = waitingOnSecret(sessions, runId);
    if (secretWaiting) {
      secretAsked = true;
      resumed = false;
      idleSinceResume = sinceAnswer = 0;
      blocksAtAnswer = -1;
    } else if (secretAsked) {
      sinceAnswer++;
      const blocks = runSession?.blocks.length ?? 0;
      if (blocksAtAnswer < 0) blocksAtAnswer = blocks;
      // A turn quicker than one poll still leaves new blocks behind.
      if (runSession?.busy || blocks > blocksAtAnswer) resumed = true;
      if (runSession?.busy) idleSinceResume = 0;
      else if (resumed) idleSinceResume++;
    }
    if (settled && !secretWaiting && !secretAsked) break;
    if (
      settled &&
      !secretWaiting &&
      (!runSession ||
        (resumed && idleSinceResume >= SECRET_RESUME_POLLS) ||
        (!resumed && sinceAnswer >= SECRET_RESUME_START_POLLS))
    )
      return resumedOutcome(runSession);
    if (habitStopRequested(habit.id))
      return { status: "cancelled", text: "", error: HABIT_STOPPED_REASON };
    const pending =
      runSession?.blocks.filter((block) => block.approval && !block.approval.decided) ?? [];
    for (const block of pending) {
      const requestId = block.approval!.requestId;
      // Answered by the user through its relay; the harness has yet to confirm.
      if (userAnsweredRequest(runId, requestId)) continue;
      // A look-only run never asks: it reads, and anything else is refused.
      if (habit.readOnly) {
        if (answered.has(block.id)) continue;
        answered.add(block.id);
        host.respond(
          runId,
          requestId,
          readOnlyStepDecision(block, habitAppActions(habit), scope),
        );
        continue;
      }
      // The Irgat's own rules hold in its runs as in its chats where they
      // decide: "allow" goes ahead, "handoff" is refused. "ask" is also what
      // ruleDecision says when no rule covers the step, so it does not decide
      // here: an unattended run's own baseline (habitStepDecision, unless the
      // habit is free-hand) still lets cheap steps through, and the rest are
      // put to the user in the Irgat's chat below.
      const ruled = owner?.rules ? ruleDecision(owner.rules, block, scope) : "ask";
      if (
        isHiddenRunTrusted(runId) ||
        ruled === "allow" ||
        (!habit.freeHand && habitStepDecision(block, scope) === "allow")
      ) {
        if (answered.has(block.id)) continue;
        answered.add(block.id);
        host.respond(runId, requestId, "allow");
      } else if (ruled === "handoff") {
        if (answered.has(block.id)) continue;
        answered.add(block.id);
        host.respond(runId, requestId, "deny");
      } else if (!isRelayed(runId, requestId))
        host.askApproval(irgatId, habit, runId, block);
    }
    if (pending.length || secretWaiting) waiting += POLL_MS;
    else working += POLL_MS;
    if (working >= HABIT_RUN_TIMEOUT_MS || waiting >= HABIT_APPROVAL_WAIT_MS)
      return {
        status: "failed",
        text: "",
        error:
          waiting >= HABIT_APPROVAL_WAIT_MS
            ? "Nobody answered its approval request."
            : "It took too long and was stopped.",
      };
  }
  return settled;
}

/** Held while its provider's registry hold stands, unless overridden. */
function heldByRegistry(habit: Habit, now: number): boolean {
  const hold = habit.quotaHold;
  if (!hold || hold.override) return false;
  if (hold.reserve && hold.until > now) return true;
  return !!usageLimitRegistry.get(hold.harness as HarnessId, hold.accountId, now);
}

function changeHabit(
  irgatId: string,
  habitId: string,
  change: (habit: Habit) => Habit,
): Promise<void> {
  return updateHabits(irgatId, (habits) => ({
    habits: habits.map((entry) => (entry.id === habitId ? change(entry) : entry)),
    result: undefined,
  }));
}

function parkHabit(
  irgatId: string,
  habitId: string,
  hold: UsageLimitHold,
): Promise<void> {
  return updateHabits(irgatId, (habits) => ({
    habits: habits.map((entry) =>
      entry.id === habitId
        ? holdHabitForQuota(entry, {
            harness: hold.harness,
            accountId: hold.accountId,
            until: hold.resetAt,
          })
        : entry,
    ),
    result: undefined,
  }));
}

/**
 * Runs each Irgat's habits on schedule while the app is open: in a hidden
 * session of its own, posting to the Irgat's chat only when the run has
 * something to say. One run at a time across all Irgats keeps a wake from
 * sleep from starting several agents at once.
 */
export function useIrgatHabits(host: IrgatHabitHost, enabled = true) {
  const hostRef = useRef(host);
  hostRef.current = host;

  useEffect(() => {
    if (!enabled) return;
    const owner = Symbol("irgat-habits");
    (window as OwnedWindow)[OWNER] = owner;
    let stopped = false;
    let running = false;
    // A check asked for mid-run happens as soon as that run ends.
    let checkAgain = false;
    // Wake-ups for delays ending between ticks, by when they end.
    const wakes = new Map<number, number>();
    const wakeAt = (at: number) => {
      if (wakes.has(at)) return;
      const timer = window.setTimeout(
        () => {
          wakes.delete(at);
          void tick();
        },
        Math.max(0, at - Date.now()) + 50,
      );
      wakes.set(at, timer);
    };

    /**
     * Takes the habit through its delay, condition and approval. True when it
     * should run now; otherwise what happened is saved on the habit.
     */
    const passGuards = async (
      irgatId: string,
      habitId: string,
      cwd: string,
    ): Promise<boolean> => {
      const latest = (await loadHabits(irgatId)).find(
        (entry) => entry.id === habitId,
      );
      if (!latest) return false;
      let stage = habitGuardStage(latest, Date.now());
      if (stage.stage === "check") {
        const checkedAt = Date.now();
        const result = await checkHabitCondition(
          latest,
          stage.condition,
          cwd,
          checkedAt,
        );
        if (stopped) return false;
        if (result.kind === "skip") {
          await changeHabit(irgatId, habitId, (entry) =>
            skipHabit(entry, Date.now(), result.reason),
          );
          return false;
        }
        if (result.kind === "fail") {
          await changeHabit(irgatId, habitId, (entry) =>
            afterRun(entry, Date.now(), {
              kind: "failed",
              error: result.error,
              startedAt: checkedAt,
            }),
          );
          return false;
        }
        stage = habitGuardStage(latest, Date.now(), true);
      }
      switch (stage.stage) {
        case "run":
          return true;
        case "wait":
          return false;
        case "expired":
          await changeHabit(irgatId, habitId, (entry) =>
            skipHabit(entry, Date.now(), "Nobody approved it in time."),
          );
          return false;
        case "delay": {
          const until = stage.until;
          await changeHabit(irgatId, habitId, (entry) =>
            delayHabit(entry, until),
          );
          wakeAt(until);
          return false;
        }
        case "ask":
          await changeHabit(irgatId, habitId, (entry) =>
            askHabitApproval(entry, Date.now()),
          );
          void notifyHabitApproval(irgatId, latest.name).catch(() => false);
          return false;
        case "check":
          return false;
      }
    };

    const runHabit = async (
      irgatId: string,
      irgatSessionId: string,
      habitId: string,
    ) => {
      const host = hostRef.current;
      const irgat = await host.open(irgatSessionId);
      const owner = findIrgat(irgatId);
      if (!irgat || stopped || !owner) return;
      // Its own default model, else its main chat's.
      const choice = resolveIrgatChoice(owner, irgat);
      const unsupported = readOnlyUnsupported(choice.harness);
      if (unsupported) {
        const planned = (await loadHabits(irgatId)).find((entry) => entry.id === habitId);
        if (planned?.readOnly) {
          await changeHabit(irgatId, habitId, (entry) =>
            skipHabit(entry, Date.now(), unsupported),
          );
          return;
        }
      }
      if (!(await passGuards(irgatId, habitId, irgat.cwd)) || stopped) return;
      const files = await loadIrgatFiles(irgatId);
      // The run starts in the Irgat's own folder, never the home folder.
      const runCwd = await irgatWorkspaceCwd(irgatId, irgat.cwd);
      if (stopped || !findIrgat(irgatId)) return;
      // Out of quota: wait for the reset instead of failing the run.
      const accountId = holdAccountId(choice.harness, undefined, irgat.cwd);
      const quotaHold = usageLimitRegistry.get(choice.harness, accountId);
      if (quotaHold) {
        const latest = (await loadHabits(irgatId)).find(
          (entry) => entry.id === habitId,
        );
        if (!latest?.quotaHold?.override) {
          await parkHabit(irgatId, habitId, quotaHold);
          return;
        }
      }
      // Nearly out: leave the rest of the window for the user's own chats.
      const reserveUntil = nearLimitResetAt(
        rateLimitProvider(choice.harness)
          ? getCachedRateLimits(choice.harness, accountId)
          : undefined,
      );
      if (reserveUntil != null) {
        const latest = (await loadHabits(irgatId)).find(
          (entry) => entry.id === habitId,
        );
        if (!latest?.quotaHold?.override) {
          await updateHabits(irgatId, (habits) => ({
            habits: habits.map((entry) =>
              entry.id === habitId
                ? holdHabitForQuota(entry, {
                    harness: choice.harness,
                    accountId,
                    until: reserveUntil,
                    reserve: true,
                  })
                : entry,
            ),
            result: undefined,
          }));
          return;
        }
      }
      const now = Date.now();
      // Claim after preparation, from the latest definition. A queued habit
      // may have been removed, paused, rescheduled or claimed in another window.
      const habit = await claimHabit(irgatId, habitId, now);
      const record = findIrgat(irgatId);
      if (!habit || stopped || !record) return;
      const targetChat =
        habit.sourceSessionId &&
        habit.sourceSessionId !== irgatSessionId &&
        !record.archivedChildSessionIds?.includes(habit.sourceSessionId)
          ? await host.open(habit.sourceSessionId)
          : undefined;
      const reportSessionId = targetChat?.id ?? irgatSessionId;
      const look = irgatLook(record);
      const run: Session = {
        // Nobody is watching a habit's run, so it cannot stop to ask before
        // each step. Anything the harness still asks goes to the user below.
        ...newSession(
          choice.harness,
          runCwd,
          choice.model,
          hiddenRunMode(choice, habit),
          choice.modelSettings,
        ),
        ...(choice.providerAccountId
          ? { providerAccountId: choice.providerAccountId }
          : {}),
        title: `${look.name} · ${habit.name}`,
        ephemeral: true,
      };
      markHabitRun(run.id, irgatId, habit.readOnly === true);
      setHabitRunning(habit.id, now, run.id);
      host.add(run);
      let outcome: ControlOutcome;
      try {
        // /operator gives the run the same app access the Irgat has.
        const prompt = `/operator ${habitRunPrompt(look, files, habit, now)}`;
        outcome = await watchRun(host, reportSessionId, habit, run.id, () =>
          host.run(run.id, prompt),
        );
      } catch (error) {
        outcome = {
          status: "failed",
          text: "",
          error: error instanceof Error ? error.message : String(error),
        };
      }
      const ranSession = host.sessions().find((s) => s.id === run.id);
      const reply = finalReply(ranSession) || outcome.text;
      const artifacts = artifactCards(ranSession?.blocks ?? []);
      const cards = irgatCardsOf(ranSession?.blocks ?? []);
      const hitLimit =
        outcome.status !== "completed" ? ranSession?.usageLimit : undefined;
      host.endApprovals(run.id);
      await host.remove(run.id).catch(() => undefined);
      void removeIrgatSessionScope(run.id).catch(() => undefined);
      clearHabitRun(run.id);
      setHabitRunning(habit.id);

      // The run itself ran into the limit: run it again at the reset.
      if (hitLimit) {
        const hold =
          usageLimitRegistry.hold({
            harness: choice.harness,
            accountId,
            resetAt: hitLimit.resetsAt,
            source: "session",
          }) ?? usageLimitRegistry.get(choice.harness, accountId);
        if (hold) {
          await parkHabit(irgatId, habit.id, hold);
          return;
        }
      }

      const report =
        outcome.status === "completed" ? habitReport(reply) : undefined;
      if (report) {
        host.post(reportSessionId, habit, report, look.name, artifacts, cards);
        void ingestHabitReport({
          irgatId,
          irgatName: look.name,
          habitId: habit.id,
          habitName: habit.name,
          report,
        });
      }
      // Stopped by the user: not a failure, just a run that did not go on.
      const stoppedByUser =
        outcome.status === "cancelled" &&
        outcome.error === HABIT_STOPPED_REASON;
      await updateHabits(irgatId, (habits) => ({
        habits: habits.map((entry) =>
          entry.id === habit.id
            ? afterRun(entry, Date.now(), {
                kind: stoppedByUser
                  ? "skipped"
                  : outcome.status !== "completed"
                    ? "failed"
                    : report
                      ? "posted"
                      : "quiet",
                ...(stoppedByUser
                  ? { reason: HABIT_STOPPED_REASON }
                  : outcome.status !== "completed"
                    ? { error: outcome.error ?? "The run did not finish." }
                    : {}),
                ...(report ? { report } : {}),
                startedAt: now,
              })
            : entry,
        ),
        result: undefined,
      }));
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
        for (const { id, sessionId, paused } of listIrgats()) {
          if (stopped) return;
          // Habits are set up in its chat, so one never opened has none.
          if (!sessionId) continue;
          const now = Date.now();
          const habits = await loadHabits(id);
          // A delay saved before a restart still ends on time.
          for (const habit of habits)
            if (habit.delayedUntil != null && habit.delayedUntil > now)
              wakeAt(habit.delayedUntil);
          const due = dueHabits(habits, now, heldByRegistry);
          // A paused Irgat leaves its due habits waiting for the resume.
          const run = paused ? runsWhilePaused(due.run) : due.run;
          const skipped = paused ? [] : due.skipped;
          if (!run.length && !skipped.length) continue;
          if (skipped.length) {
            await updateHabits(id, (habits) => {
              const stale = new Set(
                dueHabits(habits, Date.now(), heldByRegistry).skipped.map(
                  (habit) => habit.id,
                ),
              );
              return {
                habits: habits.map((habit) =>
                  stale.has(habit.id) ? afterRun(habit, Date.now()) : habit,
                ),
                result: undefined,
              };
            });
          }
          for (const habit of run) {
            if (stopped) return;
            // The user may pause the Irgat while an earlier habit runs.
            if (findIrgat(id)?.paused && !runsWhilePaused([habit]).length)
              continue;
            await runHabit(id, sessionId, habit.id).catch((error) =>
              console.warn(`Habit "${habit.name}" could not run`, error),
            );
          }
        }
      } catch (error) {
        console.warn("Could not check Irgat habits", error);
      } finally {
        running = false;
        if (checkAgain && !stopped) void tick();
      }
    };

    void tick();
    const timer = window.setInterval(() => void tick(), TICK_MS);
    const stopChecks = subscribeCheckHabitsNow(() => void tick());
    // Hidden windows throttle the timer above; the native heartbeat does not.
    const stopDuty = subscribeDutyTick(() => void tick());
    // A resumed Irgat's waiting habits run now, not at the next minute.
    const pausedIds = () =>
      new Set(listIrgats().filter(({ paused }) => paused).map(({ id }) => id));
    let paused = pausedIds();
    const stopPauses = subscribeIrgats(() => {
      const before = paused;
      paused = pausedIds();
      if ([...before].some((id) => !paused.has(id))) void tick();
    });
    // A hold that ends or is lifted lets held habits run right away.
    const holdsSignature = () =>
      usageLimitRegistry
        .snapshot()
        .holds.map((hold) => `${hold.key}@${hold.resetAt}`)
        .join("|");
    let lastHolds = holdsSignature();
    const stopHolds = usageLimitRegistry.subscribe(() => {
      const next = holdsSignature();
      if (next === lastHolds) return;
      lastHolds = next;
      void tick();
    });
    return () => {
      stopped = true;
      window.clearInterval(timer);
      for (const wake of wakes.values()) window.clearTimeout(wake);
      stopChecks();
      stopDuty();
      stopPauses();
      stopHolds();
      if ((window as OwnedWindow)[OWNER] === owner)
        delete (window as OwnedWindow)[OWNER];
    };
  }, [enabled]);
}
