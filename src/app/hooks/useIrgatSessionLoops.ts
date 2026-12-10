import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  enqueueIrgatSessionCompletion,
  IrgatSessionCompletionBatches,
} from "../../features/irgats/model/irgatSessionCompletion";
import {
  irgatLook,
  isIrgatSession,
  listIrgats,
  markIrgatIntroduced,
} from "../../features/irgats/model/irgat";
import {
  irgatIntroductionPrompt,
  irgatsToIntroduce,
} from "../../features/irgats/model/irgatIntroduction";
import { revealArchivedIrgatChildSession } from "../../features/irgats/model/irgatWorkspace";
import { LONG_TURN_NOTE, longTurnToNudge } from "../../features/irgats/model/longTurn";
import { steerSessionTurn } from "../../features/local-engine/model/localEngineRouting";
import { canSteerHarness } from "../../integrations/harness";
import {
  sessionWorkCwd,
  type QueuedMessage,
  type Session,
} from "../../features/sessions/model/session";
import type { LaunchAutomationRunContext } from "../controllers/sessionController";

type CompletionOptions = {
  sessions: Session[];
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  turnGen: RefObject<Map<string, number>>;
  removingSessionIds: RefObject<Set<string>>;
  ensureOpenSession: (sessionId: string) => Promise<Session | null>;
};

/**
 * Sessions an Irgat started report back to its chat when they finish,
 * batched per Irgat turn.
 */
export function useIrgatSessionCompletions({
  sessions,
  sessionsRef,
  setSessions,
  turnGen,
  removingSessionIds,
  ensureOpenSession,
}: CompletionOptions) {
  const queueIrgatSessionCompletion = useCallback(
    async (
      irgatId: string,
      message: QueuedMessage,
      current: () => QueuedMessage | undefined = () => message,
    ) => {
      if (!isIrgatSession(irgatId) || removingSessionIds.current.has(irgatId))
        return;
      if (
        !(await ensureOpenSession(irgatId)) ||
        removingSessionIds.current.has(irgatId)
      )
        return;
      // Its completion turn and badges must show on the rail, not in the archive.
      if (current()) revealArchivedIrgatChildSession(irgatId);
      setSessions((previous) => {
        const latest = current();
        return latest
          ? previous.map((session) =>
              session.id === irgatId
                ? enqueueIrgatSessionCompletion(session, latest)
                : session,
            )
          : previous;
      });
    },
    [ensureOpenSession, removingSessionIds, setSessions],
  );
  const queueIrgatSessionCompletionRef = useRef(queueIrgatSessionCompletion);
  queueIrgatSessionCompletionRef.current = queueIrgatSessionCompletion;
  const irgatCompletionBatches = useRef<IrgatSessionCompletionBatches | null>(
    null,
  );
  if (!irgatCompletionBatches.current) {
    irgatCompletionBatches.current = new IrgatSessionCompletionBatches(
      (irgatId, message, current) =>
        queueIrgatSessionCompletionRef.current(irgatId, message, current),
    );
  }
  useEffect(() => {
    irgatCompletionBatches.current!.closeInactive(({ irgatId, turn }) => {
      const irgat = sessionsRef.current.find((session) => session.id === irgatId);
      return !!irgat?.busy && turnGen.current.get(irgatId) === turn;
    });
  }, [sessions, sessionsRef, turnGen]);
  return irgatCompletionBatches;
}

/** A turn that runs long in an Irgat's chat gets one note to report and hand off. */
export function useLongIrgatTurnNudges(sessionsRef: RefObject<Session[]>) {
  const longTurnsNudged = useRef(new Set<string>());
  useEffect(() => {
    const timer = window.setInterval(() => {
      for (const session of sessionsRef.current) {
        if (!isIrgatSession(session.id) || !canSteerHarness(session.harness)) continue;
        const turnId = longTurnToNudge(session, longTurnsNudged.current);
        if (!turnId) continue;
        longTurnsNudged.current.add(turnId);
        // Steered straight into the running turn; it never shows as a message.
        void Promise.resolve(
          steerSessionTurn({
            harness: session.harness,
            sessionId: session.id,
            cwd: sessionWorkCwd(session),
            model: session.model,
            modelSettings: session.modelSettings,
            text: LONG_TURN_NOTE,
            attachments: [],
          }),
        ).catch(() => undefined);
      }
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [sessionsRef]);
}

/**
 * A new Irgat says hello once its chat is open and idle, wherever it was
 * made: the rail, the menu-bar chat or the phone.
 */
export function useIrgatIntroductions(
  sessions: Session[],
  submitSessionRef: RefObject<LaunchAutomationRunContext["submitSession"]>,
) {
  useEffect(() => {
    for (const { irgat, session, greet } of irgatsToIntroduce(
      listIrgats(),
      sessions,
    )) {
      markIrgatIntroduced(irgat.id);
      if (greet)
        void submitSessionRef.current(
          session.id,
          irgatIntroductionPrompt(irgatLook(irgat).name),
          [],
          { internal: true },
        );
    }
  }, [sessions, submitSessionRef]);
}
