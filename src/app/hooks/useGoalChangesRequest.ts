import { useCallback, useEffect, useState } from "react";

type Options = {
  activeSessionId: string | undefined;
  onOpenFleetSession: (sessionId: string) => void;
  onOpenDiff: (
    path?: string,
    session?: { sessionId: string; cwd: string },
  ) => void;
};

/** A goal's "View changes": open its chat, then its changes once it is active. */
export function useGoalChangesRequest({
  activeSessionId,
  onOpenFleetSession,
  onOpenDiff,
}: Options) {
  const [goalChangesRequest, setGoalChangesRequest] = useState<{
    sessionId: string;
    cwd: string;
    at: number;
  } | null>(null);
  const onOpenGoalChanges = useCallback(
    (sessionId: string, workCwd: string) => {
      setGoalChangesRequest({ sessionId, cwd: workCwd, at: Date.now() });
      onOpenFleetSession(sessionId);
    },
    [onOpenFleetSession],
  );
  useEffect(() => {
    if (!goalChangesRequest) return;
    // A chat that never opened does not get its diff later by surprise.
    if (Date.now() - goalChangesRequest.at > 10_000) {
      setGoalChangesRequest(null);
      return;
    }
    if (activeSessionId !== goalChangesRequest.sessionId) return;
    setGoalChangesRequest(null);
    onOpenDiff(undefined, {
      sessionId: goalChangesRequest.sessionId,
      cwd: goalChangesRequest.cwd,
    });
  }, [activeSessionId, goalChangesRequest, onOpenDiff]);

  return onOpenGoalChanges;
}
