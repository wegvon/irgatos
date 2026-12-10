import type { Dispatch, RefObject, SetStateAction } from "react";
import { orchestrator } from "../../../features/orchestration/model/orchestration";
import {
  type HarnessEvent,
  forgetHarnessSession,
  applyHarnessEvent,
  canCompactHarnessContext,
  compactHarnessContext,
} from "../../../integrations/harness";
import { planComposerSwitch, isPreparingHandoff } from "../../../features/sessions/model/handoff";
import {
  resolveModel,
  saveRecentModelChoice,
  preferredModelSettings,
  saveLastModelSettings,
} from "../../../features/sessions/model/models";
import {
  HARNESS_LABEL,
  type Attachment,
  type HarnessId,
  type Session,
  canReplaceSessionTitle,
  sessionWorkCwd,
  titleFromPrompt,
  HARNESS_TITLE,
  sessionDraftBlock,
} from "../../../features/sessions/model/session";
import { selectedProviderAccountId, supportsProviderAccounts } from "../../../features/providers/model/providerAccounts";
import { syncDockBadge } from "../../../features/notifications/model/dockBadge";
import { operatorEnabledInThread } from "../../../features/sessions/model/operatorCommand";
import { isIrgatSession } from "../../../features/irgats/model/irgat";
import { remoteSessionActions } from "../../../features/connections/model/remoteSessionActions";
import { remoteProjectFor } from "../../../features/connections/model/remoteProjects";
import { resumeIrgatUsageLimit } from "../../../features/irgats/model/irgatUsageLimit";
import { resumeUsageLimitedSession } from "../../../features/sessions/model/usageLimit";
import { withHarnessChoice } from "./sessionHelpers";

export type CompactSessionContextContext = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  turnGen: RefObject<Map<string, number>>;
  enqueueHarnessEvent: (sessionId: string, event: HarnessEvent) => void;
  flushHarnessEvents: () => void;
};

export function compactSessionContext(
  ctx: CompactSessionContextContext,
  sessionId: string,
) {
  const {
    sessionsRef,
    setSessions,
    turnGen,
    enqueueHarnessEvent,
    flushHarnessEvents,
  } = ctx;
  const current = sessionsRef.current.find(
    (session) => session.id === sessionId,
  );
  if (current && remoteProjectFor(current.cwd))
    return remoteSessionActions(sessionId)?.compact() ?? false;
  if (!current || current.busy || current.worktreeRemoved) return false;
  if (!canCompactHarnessContext(current.harness)) {
    const unsupported = sessionsRef.current.map((session) =>
      session.id === sessionId
        ? applyHarnessEvent(session, {
            type: "status",
            text: `${HARNESS_TITLE[current.harness]} does not support manual context compaction.`,
          })
        : session,
    );
    sessionsRef.current = unsupported;
    syncDockBadge(unsupported);
    setSessions(unsupported);
    return true;
  }

  const gen = (turnGen.current.get(sessionId) ?? 0) + 1;
  turnGen.current.set(sessionId, gen);
  const workCwd = sessionWorkCwd(current);
  const started = sessionsRef.current.map((session) =>
    session.id === sessionId
      ? applyHarnessEvent(
          { ...session, busy: true },
          { type: "status", text: "Compacting context…" },
        )
      : session,
  );
  sessionsRef.current = started;
  syncDockBadge(started);
  setSessions(started);

  void (async () => {
    try {
      await compactHarnessContext({
        harness: current.harness,
        sessionId,
        cwd: workCwd,
        model: current.model,
        modelSettings: current.modelSettings,
        providerAccountId: supportsProviderAccounts(current.harness)
          ? (current.providerAccountId ??
            selectedProviderAccountId(current.harness, current.cwd))
          : undefined,
        runtimeMode: current.runtimeMode,
        ephemeral: current.ephemeral === true,
        codexStore: isIrgatSession(sessionId) ? "irgat" : undefined,
        controlsAgents:
          isIrgatSession(sessionId) ||
          operatorEnabledInThread(current.blocks) ||
          orchestrator.run(sessionId)?.status === "active",
        onEvent: (event) => {
          if (turnGen.current.get(sessionId) !== gen) return;
          enqueueHarnessEvent(sessionId, event);
        },
      });
      if (turnGen.current.get(sessionId) !== gen) return;
      enqueueHarnessEvent(sessionId, {
        type: "status",
        text: "Compacted context",
      });
    } catch (error: unknown) {
      if (turnGen.current.get(sessionId) !== gen) return;
      enqueueHarnessEvent(sessionId, {
        type: "session.error",
        message:
          error instanceof Error
            ? error.message
            : `${current.harness} could not compact this context`,
      });
    } finally {
      if (turnGen.current.get(sessionId) !== gen) return;
      flushHarnessEvents();
      const finished = sessionsRef.current.map((session) =>
        session.id === sessionId ? { ...session, busy: false } : session,
      );
      sessionsRef.current = finished;
      syncDockBadge(finished);
      setSessions(finished);
    }
  })();
  return true;
}

export type SaveSessionDraftContext = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
};

export function saveSessionDraft(
  ctx: SaveSessionDraftContext,
  sessionId: string,
  text: string,
  attachments: Attachment[] = [],
  appRequestId?: string,
) {
  const { sessionsRef, setSessions } = ctx;
  const current = sessionsRef.current.find(
    (session) => session.id === sessionId,
  );
  if (current && remoteProjectFor(current.cwd))
    return !!remoteSessionActions(sessionId)?.saveDraft(text, attachments);
  if (
    !current ||
    current.busy ||
    sessionDraftBlock(current) ||
    current.inboxAsk ||
    current.worktreeRemoved ||
    (!text.trim() && attachments.length === 0)
  ) {
    return false;
  }
  const placeholderTitle = canReplaceSessionTitle(
    current.title,
    current.harness,
    HARNESS_LABEL[current.harness],
  );
  const title = placeholderTitle
    ? titleFromPrompt(text, current.harness, attachments)
    : current.title;
  setSessions((prev) =>
    prev.map((session) =>
      session.id === sessionId && !sessionDraftBlock(session)
        ? {
            ...session,
            title,
            blocks: [
              ...session.blocks,
              {
                id: crypto.randomUUID(),
                role: "user",
                text,
                ...(attachments.length > 0 ? { attachments } : {}),
                draft: true,
                ...(appRequestId ? { appRequestId } : {}),
              },
            ],
          }
        : session,
    ),
  );
  return true;
}

export type ChangeSessionModelContext = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
};

export function changeSessionModel(
  ctx: ChangeSessionModelContext,
  sessionId: string,
  harness: HarnessId,
  model: string,
) {
  const { sessionsRef, setSessions } = ctx;
  const current = sessionsRef.current.find((s) => s.id === sessionId);
  if (!current) return;
  if (isPreparingHandoff(current)) return;
  const resolved = resolveModel(harness, model);
  saveRecentModelChoice(resolved.harness, resolved.id);
  if (current.modelSettings) {
    saveLastModelSettings(current.modelSettings, "fill");
  }
  const modelSettings = preferredModelSettings(resolved, current.modelSettings);
  const plan = planComposerSwitch(current, harness);
  const recoverLimit =
    !current.busy &&
    !!current.usageLimit &&
    (current.harness !== harness || current.model !== resolved.id);
  if (plan.kind === "empty") {
    void forgetHarnessSession(plan.forget, sessionId);
  }
  setSessions((prev) =>
    prev.map((s) => {
      if (s.id !== sessionId) return s;
      let next = withHarnessChoice(s, harness, resolved.id, modelSettings);
      if (plan.kind === "arm") {
        next = { ...next, pendingSwitch: plan.pending };
      } else if (plan.kind === "revert") {
        next = {
          ...next,
          pendingSwitch: undefined,
          ...(plan.restoreProviderSessionId
            ? { providerSessionId: plan.restoreProviderSessionId }
            : { providerSessionId: undefined }),
          ...(plan.restoreProviderAccountId
            ? { providerAccountId: plan.restoreProviderAccountId }
            : { providerAccountId: undefined }),
        };
      } else if (plan.kind === "empty") {
        next = { ...next, pendingSwitch: undefined };
      }
      return recoverLimit
        ? isIrgatSession(sessionId)
          ? resumeIrgatUsageLimit(next)
          : resumeUsageLimitedSession(next)
        : next;
    }),
  );
}
