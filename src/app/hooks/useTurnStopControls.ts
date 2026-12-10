import { useCallback, useEffect, type RefObject } from "react";
import type { Session } from "../../features/sessions/model/session";
import type { WorkspaceTab } from "../../features/workspace/model/layout";
import {
  deferUnhandledEscape,
  focusedBusyAgentSessionId,
  shouldStopFocusedTurnOnEscape,
} from "../../features/workspace/model/tabKeys";
import {
  compactSessionContext,
  stopSessionTurn,
} from "../controllers/sessionController";

type CompactContext = Parameters<typeof compactSessionContext>[0];

type TurnStopControlsOptions = CompactContext & {
  tabsRef: RefObject<WorkspaceTab[]>;
  activeTabIdRef: RefObject<string>;
  irgatViewIdRef: RefObject<string | null>;
  projectTerminalFocusedRef: RefObject<boolean>;
  sessionsRef: RefObject<Session[]>;
};

/** Compacting a chat's context, stopping its turn, and Escape stopping the focused busy one. */
export function useTurnStopControls({
  sessionsRef,
  setSessions,
  turnGen,
  enqueueHarnessEvent,
  flushHarnessEvents,
  tabsRef,
  activeTabIdRef,
  irgatViewIdRef,
  projectTerminalFocusedRef,
}: TurnStopControlsOptions) {
  const onCompactContext = useCallback(
    (sessionId: string) =>
      compactSessionContext(
        {
          sessionsRef,
          setSessions,
          turnGen,
          enqueueHarnessEvent,
          flushHarnessEvents,
        },
        sessionId,
      ),
    [
      enqueueHarnessEvent,
      flushHarnessEvents,
      sessionsRef,
      setSessions,
      turnGen,
    ],
  );

  const onStop = useCallback(
    (sessionId: string, managed = false) =>
      stopSessionTurn(
        {
          sessionsRef,
          turnGen,
          flushHarnessEvents,
          setSessions,
        },
        sessionId,
        managed,
      ),
    [flushHarnessEvents, sessionsRef, setSessions, turnGen],
  );

  useEffect(() => {
    const onEscape = (event: KeyboardEvent) => {
      const focusedBusySessionId = () => {
        const agentId = irgatViewIdRef.current;
        if (agentId) {
          return sessionsRef.current.find((session) => session.id === agentId)
            ?.busy
            ? agentId
            : undefined;
        }
        return focusedBusyAgentSessionId(
          activeTabIdRef.current,
          tabsRef.current,
          sessionsRef.current,
          projectTerminalFocusedRef.current,
        );
      };
      const target = event.target instanceof Element ? event.target : null;
      const inTerminal = Boolean(target?.closest(".irgat-terminal"));
      const activeTabId = activeTabIdRef.current;
      const sessionId = focusedBusySessionId();
      if (
        !sessionId ||
        !shouldStopFocusedTurnOnEscape(event, {
          inTerminal,
          focusedSessionBusy: true,
        })
      ) {
        return;
      }

      // Other surfaces (drag/reorder included) can claim Escape later in the
      // same keydown dispatch. Defer the destructive stop until every handler
      // has had a chance to preventDefault, then verify focus did not move.
      deferUnhandledEscape(event, () => {
        const stillFocusedSessionId = focusedBusySessionId();
        if (
          activeTabIdRef.current !== activeTabId ||
          stillFocusedSessionId !== sessionId
        ) {
          return;
        }
        onStop(sessionId);
      });
    };
    window.addEventListener("keydown", onEscape);
    return () => window.removeEventListener("keydown", onEscape);
  }, [
    activeTabIdRef,
    irgatViewIdRef,
    onStop,
    projectTerminalFocusedRef,
    sessionsRef,
    tabsRef,
  ]);

  return { onCompactContext, onStop };
}
