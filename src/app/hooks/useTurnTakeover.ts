import { useCallback, useEffect, useRef } from "react";
import {
  takeOverKeptSessionTurn,
  takeOverLocalEngineTurn,
  type TakeOverLocalEngineTurnContext,
} from "../controllers/sessionController";
import {
  acquireHarnessBridge,
  discardKeptChat,
  keptChats,
} from "../../integrations/harness";
import {
  localEngineStatus,
  setLocalEngineEnabled,
} from "../../features/local-engine/model/localEngine";
import { loadLocalEngineMode } from "../../features/settings/model/settings";
import { wasTurnInterrupted } from "../../features/sessions/model/inFlight";
import { survivesRestart } from "../../features/sessions/model/keptTurns";

/**
 * Once per window, takes over the turns that went on running while no
 * window showed them: kept Claude turns, and the local engine's.
 */
export function useTurnTakeover({
  sessionsRef,
  setSessions,
  turnGen,
  enqueueHarnessEvent,
  flushHarnessEvents,
  enqueueEngineUpdate,
  flushEngineUpdates,
  activeSessionIdRef,
}: TakeOverLocalEngineTurnContext) {
  const takeOverKeptTurn = useCallback(
    (sessionId: string) =>
      takeOverKeptSessionTurn(
        {
          sessionsRef,
          setSessions,
          turnGen,
          enqueueHarnessEvent,
          flushHarnessEvents,
          activeSessionIdRef,
        },
        sessionId,
      ),
    [
      activeSessionIdRef,
      enqueueHarnessEvent,
      flushHarnessEvents,
      sessionsRef,
      setSessions,
      turnGen,
    ],
  );

  // Once per window: take over this window's chats whose Claude turn went on
  // working while the app was away. Kept chats no window claims end by
  // themselves a little later (kept.rs).
  const keptTakeoverStarted = useRef(false);
  useEffect(() => {
    if (keptTakeoverStarted.current) return;
    keptTakeoverStarted.current = true;
    void (async () => {
      const kept = await keptChats().catch(() => []);
      if (kept.length === 0) return;
      // Replayed output must find the listeners in place.
      const release = await acquireHarnessBridge().catch(() => null);
      if (!release) return;
      try {
        await Promise.all(
          kept.map(async ({ sessionId }) => {
            const session = sessionsRef.current.find((s) => s.id === sessionId);
            if (!session) return;
            if (!survivesRestart(session) || !wasTurnInterrupted(session)) {
              await discardKeptChat(sessionId).catch(() => undefined);
              return;
            }
            await takeOverKeptTurn(sessionId);
          }),
        );
      } finally {
        release();
      }
    })();
  }, [sessionsRef, takeOverKeptTurn]);

  // Once per window: the native side starts the local engine when it is on,
  // and this window follows the chats whose turn the engine kept running
  // while no window showed them.
  const localEngineTakeoverStarted = useRef(false);
  useEffect(() => {
    if (localEngineTakeoverStarted.current) return;
    localEngineTakeoverStarted.current = true;
    const wanted = loadLocalEngineMode();
    void localEngineStatus()
      .then((status) =>
        status.enabled === wanted ? status : setLocalEngineEnabled(wanted),
      )
      .catch(() => undefined);
    if (!wanted) return;
    for (const session of sessionsRef.current)
      void takeOverLocalEngineTurn(
        {
          sessionsRef,
          setSessions,
          turnGen,
          enqueueHarnessEvent,
          flushHarnessEvents,
          enqueueEngineUpdate,
          flushEngineUpdates,
          activeSessionIdRef,
        },
        session.id,
      ).catch(() => false);
  }, [
    activeSessionIdRef,
    enqueueHarnessEvent,
    flushHarnessEvents,
    enqueueEngineUpdate,
    flushEngineUpdates,
    sessionsRef,
    setSessions,
    turnGen,
  ]);
}
