import { useCallback } from "react";
import {
  discardDraftSessionRecord,
  shouldPersistSession,
} from "../../features/sessions/data/sessionStore";
import { saveLastModelSettings } from "../../features/sessions/model/models";
import {
  type Attachment,
  type HarnessId,
  removeSessionDraft,
  type RuntimeMode,
} from "../../features/sessions/model/session";
import {
  changeSessionModel,
  saveSessionDraft,
  type SaveSessionDraftContext,
} from "../controllers/sessionController";
import { type MoveProjectLocationContext } from "../controllers/workspaceLayoutController";
import { setHarnessRuntimeMode } from "../../integrations/harness";

type Options = SaveSessionDraftContext &
  Pick<
    MoveProjectLocationContext,
    "persistence" | "setHistory" | "setStoredLinkedSessions"
  > & {
    invalidateLoadedSession: (sessionId: string) => void;
  };

/** A session's model, runtime mode and saved drafts. */
export function useComposerSessionActions({
  invalidateLoadedSession,
  persistence,
  sessionsRef,
  setHistory,
  setSessions,
  setStoredLinkedSessions,
}: Options) {
  const onModelChange = useCallback(
    (sessionId: string, harness: HarnessId, model: string) =>
      changeSessionModel(
        {
          sessionsRef,
          setSessions,
        },
        sessionId,
        harness,
        model,
      ),
    [sessionsRef, setSessions],
  );

  const onModelSettingsChange = useCallback(
    (sessionId: string, modelSettings: Record<string, string>) => {
      saveLastModelSettings(modelSettings);
      setSessions((prev) =>
        prev.map((s) => (s.id === sessionId ? { ...s, modelSettings } : s)),
      );
    },
    [setSessions],
  );

  const onRuntimeModeChange = useCallback(
    (sessionId: string, runtimeMode: RuntimeMode) => {
      setSessions((prev) =>
        prev.map((s) => (s.id === sessionId ? { ...s, runtimeMode } : s)),
      );
      // A running turn takes the new mode now, not on the next message.
      const harness = sessionsRef.current.find((s) => s.id === sessionId)?.harness;
      if (harness) setHarnessRuntimeMode(harness, sessionId, runtimeMode);
    },
    [sessionsRef, setSessions],
  );

  const onSaveDraft = useCallback(
    (
      sessionId: string,
      text: string,
      attachments: Attachment[] = [],
      appRequestId?: string,
    ) =>
      saveSessionDraft(
        {
          sessionsRef,
          setSessions,
        },
        sessionId,
        text,
        attachments,
        appRequestId,
      ),
    [sessionsRef, setSessions],
  );

  const onRemoveDraft = useCallback(
    (sessionId: string, draftBlockId: string) => {
      const current = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      if (!current) return false;
      const withoutDraft = removeSessionDraft(current, draftBlockId);
      if (!withoutDraft) return false;

      if (!shouldPersistSession(withoutDraft)) {
        persistence.current.pending.delete(sessionId);
        persistence.current.lastPersisted.delete(sessionId);
        persistence.current.lastPersistedUserBlock.delete(sessionId);
        invalidateLoadedSession(sessionId);
        setHistory((history) =>
          history.filter((session) => session.id !== sessionId),
        );
        setStoredLinkedSessions((history) =>
          history.filter((session) => session.id !== sessionId),
        );
        void discardDraftSessionRecord(sessionId).catch(() => undefined);
      }

      setSessions((sessions) =>
        sessions.map((session) =>
          session.id === sessionId
            ? (removeSessionDraft(session, draftBlockId) ?? session)
            : session,
        ),
      );
      return true;
    },
    [
      invalidateLoadedSession,
      persistence,
      sessionsRef,
      setHistory,
      setSessions,
      setStoredLinkedSessions,
    ],
  );

  return {
    onModelChange,
    onModelSettingsChange,
    onRemoveDraft,
    onRuntimeModeChange,
    onSaveDraft,
  };
}
