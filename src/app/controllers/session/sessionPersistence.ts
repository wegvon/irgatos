import { useEffect, useRef } from "react";
import type { WorkspaceTab } from "../../../features/workspace/model/layout";
import type { Session } from "../../../features/sessions/model/session";
import {
  activeTurnSnapshotDue,
  persistDelay,
} from "../../../features/sessions/model/persistSchedule";
import {
  persistFingerprint,
  replaceInFlightSessions,
  shouldPersistSession,
  upsertSession,
  type SessionSummary,
} from "../../../features/sessions/data/sessionStore";
import {
  inFlightRefs,
  inFlightSnapshotKey,
  shouldWriteInFlightSnapshot,
} from "../../../features/sessions/model/inFlight";
import { lastUserBlockId } from "./sessionHelpers";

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
      removed,
    }: {
      visibleIds: ReadonlySet<string>;
      now: number;
      skip: (sessionId: string) => boolean;
      persist: (session: Session) => void;
      /** A session that left the list, as it was last seen. */
      removed?: (session: Session) => void;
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
    for (const [sessionId, last] of this.observed) {
      if (liveIds.has(sessionId)) continue;
      this.observed.delete(sessionId);
      this.pending.delete(sessionId);
      this.activeTurnSnapshots.delete(sessionId);
      // Reopening seeds these again; an unknown one costs one extra write.
      this.lastPersisted.delete(sessionId);
      this.lastBoundProvider.delete(sessionId);
      this.lastPersistedUserBlock.delete(sessionId);
      removed?.(last);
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
