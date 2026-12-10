import {
  localEngineTransport,
  prepareLocalEngineResume,
  routesToLocalEngine,
} from "../../../features/local-engine/model/localEngineTransport";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { orchestrator } from "../../../features/orchestration/model/orchestration";
import { notifyGitChanged } from "../../../platform/tauri/fs";
import {
  type HarnessEvent,
  cancelHarnessTurn,
  stopHarnessSession,
  stopStreaming,
  attachHarnessTurn,
} from "../../../integrations/harness";
import {
  completeHandoff,
  isPreparingHandoff,
  sessionChildHarnesses,
  buildDeterministicHandoff,
} from "../../../features/sessions/model/handoff";
import {
  notifyReviewChanged,
  finishSessionTurn,
  flushSessionCheckpoint,
} from "../../../features/sessions/model/checkpoint";
import { nudgeWatchedFiles } from "../../../features/files/model/fileWatch";
import {
  type Session,
  sessionWorkCwd,
} from "../../../features/sessions/model/session";
import { queueStatusAfterStop } from "../../../features/irgats/model/irgatMessaging";
import { takeIrgatReport } from "../../../features/irgats/model/irgatSessionCompletion";
import type { LocalEngineUpdateQueue } from "../../model/localEngineFlush";
import { invoke } from "@tauri-apps/api/core";
import { announceSessionFinished } from "../../../features/notifications/model/notifications";
import { irgatForSession } from "../../../features/irgats/model/irgat";
import { isHiddenRun } from "../../../features/irgats/model/irgatHabits";
import { remoteSessionActions } from "../../../features/connections/model/remoteSessionActions";
import { remoteProjectFor } from "../../../features/connections/model/remoteProjects";
import { prepareTakeover } from "../../../features/sessions/model/keptTurns";
import {
  trackSessionEdits,
  nudgeWorkspace,
  nudgeOpenEditors,
} from "./sessionHelpers";

export type StopSessionTurnContext = {
  sessionsRef: RefObject<Session[]>;
  turnGen: RefObject<Map<string, number>>;
  flushHarnessEvents: () => void;
  setSessions: Dispatch<SetStateAction<Session[]>>;
};

export function stopSessionTurn(
  ctx: StopSessionTurnContext,
  sessionId: string,
  managed = false,
) {
  const { sessionsRef, turnGen, flushHarnessEvents, setSessions } = ctx;
  void invoke("computer_use_revoke", { sessionId }).catch(console.error);
  const remote = sessionsRef.current.find((s) => s.id === sessionId);
  if (remote && remoteProjectFor(remote.cwd)) {
    remoteSessionActions(sessionId)?.stop();
    return;
  }
  if (!managed) {
    const stopping = orchestrator.stopForSession(sessionId);
    if (stopping) {
      void stopping.catch(console.error);
      return stopping;
    }
  }
  const session = sessionsRef.current.find((s) => s.id === sessionId);
  turnGen.current.set(sessionId, (turnGen.current.get(sessionId) ?? 0) + 1);
  flushHarnessEvents();
  // A turn the local engine runs is stopped there; its in-window adapters
  // are idle, so stopping them below changes nothing.
  localEngineTransport().cancel(sessionId);
  const cancelling = Promise.all(
    (session ? sessionChildHarnesses(session) : []).map(async (id) => {
      try {
        await cancelHarnessTurn(id, sessionId);
      } finally {
        await stopHarnessSession(id, sessionId);
      }
    }),
  );
  const checkpointFinished = session
    ? finishSessionTurn(sessionId, sessionWorkCwd(session), {
        after: cancelling.catch(() => undefined),
      })
    : Promise.resolve();
  void cancelling.catch(console.error);
  setSessions((prev) =>
    prev.map((s) => {
      if (s.id !== sessionId) return s;
      const stopped = stopStreaming(s);
      const completed = isPreparingHandoff(stopped)
        ? completeHandoff(stopped, buildDeterministicHandoff(stopped))
        : stopped;
      const ready = { ...completed, worktreePreparing: undefined };
      return ready.queuedMessages?.length
        ? {
            ...ready,
            queueStatus: queueStatusAfterStop(s, !!irgatForSession(sessionId)),
          }
        : ready;
    }),
  );
  if (session) {
    notifyReviewChanged(sessionId);
    nudgeWorkspace(sessionWorkCwd(session));
    notifyGitChanged(sessionWorkCwd(session));
    nudgeWatchedFiles();
    window.setTimeout(() => nudgeWatchedFiles(), 150);
  } else {
    notifyReviewChanged(sessionId);
  }
  return Promise.all([cancelling, checkpointFinished]);
}

export type TakeOverKeptSessionTurnContext = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  turnGen: RefObject<Map<string, number>>;
  enqueueHarnessEvent: (sessionId: string, event: HarnessEvent) => void;
  flushHarnessEvents: () => void;
  activeSessionIdRef: RefObject<string | undefined>;
};

export type TakeOverLocalEngineTurnContext = TakeOverKeptSessionTurnContext & {
  enqueueEngineUpdate: LocalEngineUpdateQueue["enqueue"];
  flushEngineUpdates: LocalEngineUpdateQueue["flushSession"];
};

export async function takeOverKeptSessionTurn(
  ctx: TakeOverKeptSessionTurnContext,
  sessionId: string,
) {
  const {
    sessionsRef,
    setSessions,
    turnGen,
    enqueueHarnessEvent,
    flushHarnessEvents,
    activeSessionIdRef,
  } = ctx;
  const before = sessionsRef.current.find((s) => s.id === sessionId);
  if (!before) return;
  const prepared = prepareTakeover(before);
  sessionsRef.current = sessionsRef.current.map((s) =>
    s.id === sessionId ? prepared : s,
  );
  setSessions((prev) =>
    prev.map((s) => (s.id === sessionId ? prepareTakeover(s) : s)),
  );
  const gen = (turnGen.current.get(sessionId) ?? 0) + 1;
  turnGen.current.set(sessionId, gen);
  const workCwd = sessionWorkCwd(prepared);
  try {
    await attachHarnessTurn({
      harness: prepared.harness,
      sessionId,
      cwd: workCwd,
      model: prepared.model,
      modelSettings: prepared.modelSettings,
      providerAccountId: prepared.providerAccountId,
      runtimeMode: prepared.runtimeMode,
      onEvent: (event) => {
        if (turnGen.current.get(sessionId) !== gen) return;
        nudgeOpenEditors(event, workCwd);
        trackSessionEdits(sessionId, workCwd, event);
        enqueueHarnessEvent(sessionId, event);
      },
    });
  } catch (error) {
    if (turnGen.current.get(sessionId) === gen)
      enqueueHarnessEvent(sessionId, {
        type: "session.error",
        message: error instanceof Error ? error.message : String(error),
      });
  } finally {
    if (turnGen.current.get(sessionId) === gen) {
      flushHarnessEvents();
      await flushSessionCheckpoint(sessionId);
      setSessions((prev) =>
        prev.map((s) => (s.id === sessionId ? stopStreaming(s) : s)),
      );
      window.setTimeout(() => {
        const finished = sessionsRef.current.find((s) => s.id === sessionId);
        const visible = sessionId === activeSessionIdRef.current;
        const irgatReports = takeIrgatReport(sessionId);
        if (finished && !isHiddenRun(sessionId) && !irgatReports)
          void announceSessionFinished(finished, visible);
      }, 0);
      notifyReviewChanged(sessionId);
      notifyGitChanged(workCwd);
      nudgeWorkspace(workCwd);
      nudgeWatchedFiles();
    }
  }
}

/**
 * Follow a turn the local engine kept running while this chat's window was
 * closed: what it produced is shown again from the engine, then live, and the
 * turn ends like any other. Resolves false when the engine has no running
 * turn for the chat.
 */
export async function takeOverLocalEngineTurn(
  ctx: TakeOverLocalEngineTurnContext,
  sessionId: string,
): Promise<boolean> {
  const {
    sessionsRef,
    setSessions,
    turnGen,
    enqueueHarnessEvent,
    flushHarnessEvents,
    enqueueEngineUpdate,
    flushEngineUpdates,
    activeSessionIdRef,
  } = ctx;
  const session = sessionsRef.current.find((s) => s.id === sessionId);
  if (!session || session.busy || !routesToLocalEngine(session)) return false;
  const gen = (turnGen.current.get(sessionId) ?? 0) + 1;
  const workCwd = sessionWorkCwd(session);
  let attached = false;
  try {
    return await localEngineTransport().resume(session, {
      onAttached: () => {
        attached = true;
        turnGen.current.set(sessionId, gen);
        sessionsRef.current = sessionsRef.current.map((s) =>
          s.id === sessionId ? prepareLocalEngineResume(s) : s,
        );
        setSessions((prev) =>
          prev.map((s) =>
            s.id === sessionId ? prepareLocalEngineResume(s) : s,
          ),
        );
      },
      onEvent: (event) => {
        if (turnGen.current.get(sessionId) === gen)
          enqueueHarnessEvent(sessionId, event);
      },
      onUpdate: (update) => {
        if (turnGen.current.get(sessionId) === gen)
          enqueueEngineUpdate(sessionId, update);
      },
    });
  } catch (error) {
    // The turn's last blocks land before its error does.
    flushEngineUpdates(sessionId);
    if (attached && turnGen.current.get(sessionId) === gen)
      enqueueHarnessEvent(sessionId, {
        type: "session.error",
        message: error instanceof Error ? error.message : String(error),
      });
    return attached;
  } finally {
    if (attached && turnGen.current.get(sessionId) === gen) {
      flushEngineUpdates(sessionId);
      flushHarnessEvents();
      await flushSessionCheckpoint(sessionId);
      setSessions((prev) =>
        prev.map((s) => (s.id === sessionId ? stopStreaming(s) : s)),
      );
      window.setTimeout(() => {
        const finished = sessionsRef.current.find((s) => s.id === sessionId);
        if (finished && !isHiddenRun(sessionId))
          void announceSessionFinished(
            finished,
            sessionId === activeSessionIdRef.current,
          );
      }, 0);
      notifyReviewChanged(sessionId);
      notifyGitChanged(workCwd);
      nudgeWorkspace(workCwd);
      nudgeWatchedFiles();
    }
  }
}
