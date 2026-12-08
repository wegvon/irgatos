import { useEffect, useRef } from "react";
import type { WorkspaceTab } from "../../features/workspace/model/layout";
import type { SubmissionAcceptance } from "../model/submissionAcceptance";
import type { CiRepairRequest } from "../../features/inbox/model/ciRepair";
import type {
  ControlOutcome,
} from "../../features/orchestration/model/orchestration";
import type {
  OrchestrationProposal,
} from "../../features/orchestration/model/orchestrationPlan";
import { notifyGitChanged } from "../../platform/tauri/fs";
import { invalidateProjectFiles } from "../../features/files/model/fileIndex";
import type { HarnessEvent } from "../../integrations/harness";
import {
  planComposerSwitch,
  type HandoffComposerCard,
} from "../../features/sessions/model/handoff";
import { isEditTool } from "../../integrations/harness/core/preview";
import {
  captureSessionCheckpoint,
  notifyReviewChanged,
  prepareSessionCheckpoint,
} from "../../features/sessions/model/checkpoint";
import { notifyDirsChanged } from "../../features/files/model/fileTree";
import {
  invalidateWatchedFiles,
  nudgeWatchedFiles,
} from "../../features/files/model/fileWatch";
import {
  mergeModelSettings,
  resolveModel,
} from "../../features/sessions/model/models";
import { resolveWorkspacePath } from "../../shared/lib/paths";
import {
  HARNESS_LABEL,
  formatSessionTitle,
  sessionDisplayTitle,
  type Attachment,
  type Block,
  type ComposerTurnOptions,
  type HarnessId,
  type PlanBuildTarget,
  type PlanStatus,
  type SecondOpinionMeta,
  type Session,
} from "../../features/sessions/model/session";
import {
  holdAccountId,
  usageLimitRegistry,
} from "../../features/quotas/model/usageLimitStore";
import { queueHold } from "../../features/quotas/model/usageLimitRegistry";
import { dropContextWindow } from "../../features/sessions/model/contextUsage";
import { noteCardMeta, type NoteComposerCard } from "../../features/notes";
import type { FollowUpBehavior } from "../../features/settings/model/settings";
import {
  activeTurnSnapshotDue,
  persistDelay,
} from "../../features/sessions/model/persistSchedule";
import {
  persistFingerprint,
  replaceInFlightSessions,
  shouldPersistSession,
  upsertSession,
  type SessionSummary,
} from "../../features/sessions/data/sessionStore";
import {
  inFlightRefs,
  inFlightSnapshotKey,
  shouldWriteInFlightSnapshot,
} from "../../features/sessions/model/inFlight";

export type SubmitOptions = ComposerTurnOptions & {
  ciRepair?: CiRepairRequest;
  /** Saved alongside the user turn; does not replace the submitted prompt. */
  ciContext?: string;
  secondOpinion?: SecondOpinionMeta;
  followUpBehavior?: FollowUpBehavior;
  noteCard?: NoteComposerCard;
  handoffCard?: HandoffComposerCard;
  queuedMessageId?: string;
  planBlockId?: string;
  buildTarget?: PlanBuildTarget;
  managed?: boolean;
  orchestrationRetry?: OrchestrationProposal;
  appRequestId?: string;
  /** App-written continuation after a user approves project access. */
  internal?: boolean;
  irgatSessionCompletion?: Block["irgatSessionCompletion"];
  /** Another Irgat sent this message with app irgats.send. */
  fromIrgat?: Block["fromIrgat"];
  /** An automatic retry after the Completion Gate's validator failed. */
  completionGateBounce?: boolean;
  onSettled?: (outcome: ControlOutcome) => void;
  /** Generate a fresh title even when this is not the session's first turn. */
  refreshTitle?: boolean;
  /** Transcript recap for an interrupted chat whose thread is gone. */
  resumeContext?: string;
  /** Internal guard for the retry after resolving a renamed project. */
  projectLocationReady?: boolean;
};

export type Submit = (
  sessionId: string,
  text: string,
  attachments?: Attachment[],
  options?: SubmitOptions,
) => SubmissionAcceptance;


export function sessionProviderHold(session: Session) {
  return usageLimitRegistry.get(
    session.harness,
    holdAccountId(session.harness, session.providerAccountId, session.cwd),
  );
}

/** Its queued prompts wait for the reset, unless the user ran them anyway. */
export function providerOnHold(session: Session): boolean {
  return !!queueHold(sessionProviderHold(session), session.queueHoldOverride);
}

export function withPlanStatus(
  session: Session,
  blockId: string,
  status: PlanStatus,
): Session {
  return {
    ...session,
    blocks: session.blocks.map((block) =>
      block.id === blockId && block.role === "plan"
        ? {
            ...block,
            plan: { ...(block.plan ?? { status: "ready" }), status },
          }
        : block,
    ),
  };
}

export function lastAssistantTextInTurn(session: Session): string {
  for (let index = session.blocks.length - 1; index >= 0; index -= 1) {
    const block = session.blocks[index];
    if (session.queuedMessages?.some((message) => message.blockId === block.id))
      continue;
    if (block.role === "user") return "";
    if (block.role === "assistant" && block.text.trim()) return block.text;
  }
  return "";
}

export function setsEqual<T>(a: Set<T>, b: Set<T>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

export function userTurnCards(
  noteCard: NoteComposerCard | undefined,
  secondOpinion?: SecondOpinionMeta,
) {
  if (!noteCard && !secondOpinion) return undefined;
  return {
    ...(secondOpinion ? { secondOpinion } : {}),
    ...(noteCard ? { noteCard: noteCardMeta(noteCard) } : {}),
  };
}

export function withHarnessChoice(
  session: Session,
  harness: HarnessId,
  model: string,
  modelSettings: Record<string, string>,
): Session {
  return {
    ...session,
    harness,
    model,
    modelSettings,
    title:
      session.blocks.length === 0
        ? HARNESS_LABEL[harness]
        : formatSessionTitle(
            harness,
            sessionDisplayTitle(session.title, session.harness),
          ),
    ...(session.model === model
      ? {}
      : { context: dropContextWindow(session.context) }),
    ...(session.harness === harness
      ? {}
      : { providerSessionId: undefined, providerAccountId: undefined }),
  };
}

export function withPlanBuildTarget(
  session: Session,
  target: PlanBuildTarget,
): Session {
  const resolved = resolveModel(target.harness, target.model);
  const modelSettings = mergeModelSettings(resolved, target.modelSettings);
  const plan = planComposerSwitch(session, target.harness);
  const next = withHarnessChoice(
    session,
    target.harness,
    resolved.id,
    modelSettings,
  );

  if (plan.kind === "arm") {
    return { ...next, pendingSwitch: plan.pending };
  }
  if (plan.kind === "revert") {
    return {
      ...next,
      pendingSwitch: undefined,
      ...(plan.restoreProviderSessionId
        ? { providerSessionId: plan.restoreProviderSessionId }
        : { providerSessionId: undefined }),
      ...(plan.restoreProviderAccountId
        ? { providerAccountId: plan.restoreProviderAccountId }
        : { providerAccountId: undefined }),
    };
  }
  if (plan.kind === "empty") {
    return { ...next, pendingSwitch: undefined };
  }
  return next;
}

export function lastUserBlockId(session: Session): string | undefined {
  for (let i = session.blocks.length - 1; i >= 0; i--) {
    if (session.blocks[i]?.role === "user") return session.blocks[i]?.id;
  }
  return undefined;
}

export function providerSignInRequestKey(session: Session): string {
  const lastBlockId = session.blocks[session.blocks.length - 1]?.id;
  return `${session.id}:${lastUserBlockId(session) ?? lastBlockId ?? "auth"}`;
}

export function trackSessionEdits(
  sessionId: string,
  cwd: string,
  event: HarnessEvent,
) {
  if (event.type !== "tool.started" && event.type !== "tool.updated") return;
  if (!isEditTool(event.kind, event.title, event.preview)) return;
  const paths = [
    ...(event.paths ?? []),
    ...(event.preview?.path ? [event.preview.path] : []),
  ].filter((path, index, all) => all.indexOf(path) === index);
  if (paths.length === 0 || cwd === "~") return;
  const completed =
    event.type === "tool.updated" &&
    (event.status === "completed" || event.status === "success");
  if (!completed) {
    void prepareSessionCheckpoint(sessionId, cwd, paths).catch(() => undefined);
    return;
  }
  void captureSessionCheckpoint(sessionId, cwd, paths)
    .catch(() => undefined)
    .then(() => notifyReviewChanged(sessionId));
}

export function nudgeWorkspace(cwd?: string) {
  invalidateProjectFiles(cwd);
  notifyDirsChanged();
}

export function nudgeOpenEditors(event: HarnessEvent, cwd: string) {
  if (event.type !== "tool.updated") return;
  const completed = event.status === "completed" || event.status === "success";

  const kind = event.kind?.trim().toLowerCase();
  if (kind === "execute" || event.preview?.kind === "shell") {
    if (!completed) return;
    nudgeWatchedFiles();
    window.setTimeout(() => nudgeWatchedFiles(), 150);
    notifyGitChanged(cwd);
    nudgeWorkspace(cwd);
    window.setTimeout(() => nudgeWorkspace(cwd), 150);
    return;
  }

  if (!isEditTool(event.kind, event.title, event.preview)) return;
  const resolved = [
    ...(event.paths ?? []),
    ...(event.preview?.path ? [event.preview.path] : []),
  ]
    .map((path) => resolveWorkspacePath(path, cwd) ?? path)
    .filter((path, index, paths) => paths.indexOf(path) === index);
  if (completed) {
    // A successful edit is authoritative. Reload it even if a startup race or
    // coarse filesystem timestamp makes the mtime appear unchanged.
    invalidateWatchedFiles(resolved.length > 0 ? resolved : undefined);
  } else if (resolved.length > 0) {
    nudgeWatchedFiles(resolved);
  }
  if (completed) {
    window.setTimeout(
      () => nudgeWatchedFiles(resolved.length > 0 ? resolved : undefined),
      150,
    );
    notifyGitChanged(cwd);
    nudgeWorkspace(cwd);
  }
}

export function sameSettings(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined,
): boolean {
  const left = a ?? {};
  const right = b ?? {};
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (left[key] !== right[key]) return false;
  }
  return true;
}

/**
 * What has been saved of each open session, and what is waiting to be.
 * Edits are batched: a session is written once it settles, is parked out of
 * view, binds its provider thread or gets a new user turn; a running turn is
 * snapshotted every few seconds so a crash keeps what had streamed in.
 */
export class SessionPersistence {
  /** Fingerprint of the copy last written, per session. */
  readonly lastPersisted = new Map<string, string>();
  readonly lastBoundProvider = new Map<string, string>();
  readonly lastPersistedUserBlock = new Map<string, string>();
  readonly observed = new Map<string, Session>();
  readonly pending = new Map<string, Session>();
  pendingSince: number | undefined;
  readonly activeTurnSnapshots = new Map<string, number>();

  /** Sessions restored from disk or handed over by another window. */
  seed(imported: readonly Session[]) {
    for (const session of imported) {
      this.observed.set(session.id, session);
      this.lastPersisted.set(session.id, persistFingerprint(session));
      const userId = lastUserBlockId(session);
      if (userId) this.lastPersistedUserBlock.set(session.id, userId);
      if (session.providerSessionId) {
        this.lastBoundProvider.set(session.id, session.providerSessionId);
      }
    }
  }

  /** Writes the session unless this exact copy is already on disk. */
  async save(
    session: Session,
    onSaved: (summary: SessionSummary) => void,
  ): Promise<void> {
    const fingerprint = persistFingerprint(session);
    // Leaving a session flushes it. An unchanged one would still rewrite and
    // re-diff its whole transcript under the store lock, stalling the next load.
    if (this.lastPersisted.get(session.id) === fingerprint) return;
    const summary = await upsertSession(session).catch(() => null);
    if (!summary) return;
    this.lastPersisted.set(session.id, fingerprint);
    onSaved(summary);
  }

  /**
   * Notes what changed since the last render: writes what must go out now
   * through `persist`, queues the rest, and returns how long to wait before
   * flushing the queue, or undefined when nothing is queued.
   */
  observe(
    sessions: readonly Session[],
    {
      visibleIds,
      now,
      skip,
      persist,
    }: {
      visibleIds: ReadonlySet<string>;
      now: number;
      skip: (sessionId: string) => boolean;
      persist: (session: Session) => void;
    },
  ): number | undefined {
    const liveIds = new Set(sessions.map((session) => session.id));
    for (const session of sessions) {
      if (skip(session.id)) continue;
      const previouslyObserved = this.observed.get(session.id);
      if (previouslyObserved === session) continue;
      this.observed.set(session.id, session);
      const queueChanged =
        previouslyObserved?.queuedMessages !== session.queuedMessages ||
        previouslyObserved?.queueStatus !== session.queueStatus;
      const parked = !visibleIds.has(session.id);
      const newlyBound =
        !!session.providerSessionId &&
        this.lastBoundProvider.get(session.id) !== session.providerSessionId;
      const lastUserId = lastUserBlockId(session);
      const newUserTurn =
        !!lastUserId &&
        this.lastPersistedUserBlock.get(session.id) !== lastUserId;
      if (newlyBound && session.providerSessionId) {
        this.lastBoundProvider.set(session.id, session.providerSessionId);
      }
      if (newUserTurn && lastUserId) {
        this.lastPersistedUserBlock.set(session.id, lastUserId);
      }
      if (
        (newlyBound || newUserTurn || queueChanged) &&
        shouldPersistSession(session)
      ) {
        persist(session);
      }
      if (
        shouldPersistSession(session) &&
        (!session.busy ||
          parked ||
          newlyBound ||
          newUserTurn ||
          !this.lastPersisted.has(session.id))
      ) {
        this.pending.set(session.id, session);
      } else if (shouldPersistSession(session)) {
        // A running turn is saved every few seconds, so a crash mid-reply
        // keeps what had streamed in.
        const pending = this.pending.has(session.id);
        const due = activeTurnSnapshotDue(
          this.activeTurnSnapshots.get(session.id),
          now,
        );
        if (due && !pending) this.activeTurnSnapshots.set(session.id, now);
        if (due || pending) this.pending.set(session.id, session);
      }
      if (!session.busy) this.activeTurnSnapshots.delete(session.id);
    }
    for (const sessionId of this.observed.keys()) {
      if (liveIds.has(sessionId)) continue;
      this.observed.delete(sessionId);
      this.pending.delete(sessionId);
      this.activeTurnSnapshots.delete(sessionId);
    }
    if (this.pending.size === 0) {
      this.pendingSince = undefined;
      return undefined;
    }
    this.pendingSince ??= now;
    return persistDelay(this.pendingSince, now);
  }

  /** Empties the queue, returning what was in it. */
  takePending(): Session[] {
    const dirty = [...this.pending.values()];
    this.pending.clear();
    this.pendingSince = undefined;
    return dirty;
  }
}

/** Keeps the store's list of sessions with a turn in flight up to date. */
export function useInFlightSessionSync(
  sessions: Session[],
  tabs: WorkspaceTab[],
): void {
  const inFlightSyncKey = useRef<string | null>(null);
  const sawInFlight = useRef(false);
  useEffect(() => {
    const refs = inFlightRefs(sessions, tabs);
    if (refs.length > 0) sawInFlight.current = true;
    const key = inFlightSnapshotKey(refs);
    if (
      !shouldWriteInFlightSnapshot(
        key,
        refs,
        inFlightSyncKey.current,
        sawInFlight.current,
      )
    ) {
      return;
    }
    inFlightSyncKey.current = key;
    void replaceInFlightSessions(refs).catch(() => undefined);
  }, [sessions, tabs]);
}
