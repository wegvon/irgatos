import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  irgatSessionIds as allIrgatSessionIds,
  irgatsView,
  subscribeIrgats,
} from "../../irgats/model/irgat";
import type { Session } from "../../sessions/model/session";
import {
  REMOTE_AGENT_SESSIONS_CHANGED,
  remoteAgentSessionProject,
} from "../../connections/model/remoteAgentSessions";
import {
  remoteBoardStatus,
  useRemoteAgentSessionStates,
} from "../../connections/model/remoteAgentSessionStates";
import {
  loadKanbanSessionLinks,
  subscribeKanban,
  syncKanbanSessions,
  type KanbanSessionLink,
} from "../model/kanban";
import {
  boardSessions,
  boardSyncBatches,
  liveCardSession,
  liveSessionsKey,
  type BoardSession,
  type LiveCardSession,
} from "../model/cardSession";

export type KanbanSessions = {
  /** Every card linked to a session, grouped: one session can sit on two. */
  links: ReadonlyMap<string, KanbanSessionLink[]>;
  linkedIds: ReadonlySet<string>;
  /** Loaded sessions the board shows: project work, plus any linked from a card. */
  live: ReadonlyMap<string, LiveCardSession>;
};

/** Groups links by session, so no card is lost when two share a session. */
export function groupSessionLinks(
  links: readonly KanbanSessionLink[],
): Map<string, KanbanSessionLink[]> {
  const grouped = new Map<string, KanbanSessionLink[]>();
  for (const link of links) {
    const list = grouped.get(link.sessionId);
    if (list) list.push(link);
    else grouped.set(link.sessionId, [link]);
  }
  return grouped;
}

/**
 * Keeps every board in step with the loaded sessions. Project sessions get a
 * card without anyone filing one, and a card moves when its session starts
 * working, asks for approval or answers, or finishes. Cards remember the last
 * state they saw, so they still read right after the app restarts.
 */
export function useKanbanSessions(sessions: readonly Session[]): KanbanSessions {
  const [links, setLinks] = useState<ReadonlyMap<string, KanbanSessionLink[]>>(
    () => new Map(),
  );
  const liveRef = useRef<{ key: string; map: ReadonlyMap<string, BoardSession> }>({
    key: "",
    map: new Map(),
  });
  const sent = useRef(new Map<string, string>());

  useEffect(() => {
    let cancelled = false;
    let generation = 0;
    const load = () => {
      const current = ++generation;
      loadKanbanSessionLinks()
        .then((list) => {
          if (cancelled || current !== generation) return;
          setLinks(groupSessionLinks(list));
        })
        .catch(() => undefined);
    };
    load();
    const stop = subscribeKanban(load);
    return () => {
      cancelled = true;
      stop();
    };
  }, []);

  const linkedIds = useMemo(() => new Set(links.keys()), [links]);

  const sessionIdsKey = sessions.map((session) => session.id).join("\u0000");
  // A card linked to a session on another machine follows it from there.
  // Rewrapped whenever another machine's sessions change, so the links re-read it.
  const [remoteKnown, setRemoteKnown] = useState(() => ({
    projectOf: remoteAgentSessionProject,
  }));
  useEffect(() => {
    const changed = () =>
      setRemoteKnown({ projectOf: remoteAgentSessionProject });
    window.addEventListener(REMOTE_AGENT_SESSIONS_CHANGED, changed);
    return () =>
      window.removeEventListener(REMOTE_AGENT_SESSIONS_CHANGED, changed);
  }, []);
  const remoteLinked = useMemo(() => {
    const local = new Set(sessionIdsKey.split("\u0000"));
    return [...links.entries()].flatMap(([sessionId, group]) => {
      const link = group[0]!;
      const cwd = local.has(sessionId) ? undefined : remoteKnown.projectOf(sessionId);
      return cwd ? [{ sessionId, cwd, project: link.project }] : [];
    });
  }, [links, sessionIdsKey, remoteKnown]);
  const remoteStates = useRemoteAgentSessionStates(remoteLinked);
  const roster = useSyncExternalStore(subscribeIrgats, irgatsView);
  const irgatSessionIds = useMemo(
    () => new Set(roster.flatMap(allIrgatSessionIds)),
    [roster],
  );

  const live = useMemo(() => {
    const map = boardSessions(sessions, irgatSessionIds);
    for (const session of sessions) {
      if (linkedIds.has(session.id) && !map.has(session.id)) {
        map.set(session.id, { ...liveCardSession(session), fileable: false });
      }
    }
    // Only cards already linked to one follow it, on their own board.
    for (const { sessionId, project } of remoteLinked) {
      const summary = remoteStates.get(sessionId);
      if (!summary || map.has(sessionId)) continue;
      map.set(sessionId, {
        status: remoteBoardStatus(summary),
        title: summary.title,
        harness: summary.harness,
        project,
        fileable: false,
      });
    }
    const key = liveSessionsKey(map);
    if (key !== liveRef.current.key) liveRef.current = { key, map };
    return liveRef.current.map;
  }, [irgatSessionIds, linkedIds, remoteLinked, remoteStates, sessions]);

  useEffect(() => {
    // A session that left the board, or was unlinked from its last card, must
    // not stop a later link from filing its state again.
    for (const sessionId of [...sent.current.keys()]) {
      if (!live.has(sessionId)) sent.current.delete(sessionId);
    }
    for (const [project, batch] of boardSyncBatches(live, linkedIds, sent.current)) {
      const keys = new Map(batch.map((entry) => [entry.sessionId, sent.current.get(entry.sessionId)]));
      syncKanbanSessions(project, batch).catch(() => {
        for (const [sessionId, key] of keys) {
          if (sent.current.get(sessionId) === key) sent.current.delete(sessionId);
        }
      });
    }
  }, [linkedIds, live]);

  return { links, linkedIds, live };
}
