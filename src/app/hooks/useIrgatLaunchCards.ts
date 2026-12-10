import { useEffect, useMemo, useState, type RefObject } from "react";
import {
  remoteLaunchedState,
  useRemoteAgentSessionStates,
} from "../../features/connections/model/remoteAgentSessionStates";
import { publishRemoteCardSessions } from "../../features/irgats/model/irgatCards";
import {
  irgatSessionIds as allIrgatSessionIds,
  type Irgat,
} from "../../features/irgats/model/irgat";
import {
  irgatLaunchesAcrossChats,
  launchedSessionState,
  type LaunchedSessionState,
  type LaunchedSessionView,
} from "../../features/irgats/model/irgatSpawnedSessions";
import { isRemoteProjectPath } from "../../features/projects/model/recents";
import { getSession } from "../../features/sessions/data/sessionStore";
import {
  sessionDisplayTitle,
  type Block,
  type IrgatSpawnedSession,
  type Session,
} from "../../features/sessions/model/session";

export function useIrgatLaunchCards(
  irgatViewIrgat: Irgat | undefined,
  irgatViewSession: Session | undefined,
  sessions: Session[],
  irgatLaunchesRef: RefObject<IrgatSpawnedSession[]>,
) {
  // The Irgat's other chats launch sessions too; its list shows them all.
  // A chat that is not open is read once from the store.
  const irgatChatIds = irgatViewIrgat ? allIrgatSessionIds(irgatViewIrgat) : [];
  const [savedIrgatChats, setSavedIrgatChats] = useState<
    ReadonlyMap<string, readonly Block[]>
  >(() => new Map());
  const unloadedIrgatChatsKey = JSON.stringify(
    irgatChatIds.filter(
      (id) =>
        !savedIrgatChats.has(id) &&
        !sessions.some((session) => session.id === id),
    ),
  );
  useEffect(() => {
    const ids: string[] = JSON.parse(unloadedIrgatChatsKey);
    if (ids.length === 0) return;
    let current = true;
    void Promise.all(ids.map((id) => getSession(id).catch(() => null))).then(
      (stored) => {
        if (!current) return;
        setSavedIrgatChats((previous) => {
          const next = new Map(previous);
          stored.forEach((session, index) =>
            next.set(ids[index], session?.blocks ?? []),
          );
          return next;
        });
      },
    );
    return () => {
      current = false;
    };
  }, [unloadedIrgatChatsKey]);
  // Receipts are parsed once per block, so this is cheap to redo; the list
  // keeps its identity until a launch is added.
  const nextIrgatLaunches = irgatViewSession
    ? irgatLaunchesAcrossChats(irgatChatIds, irgatViewSession.id, (id) =>
        id === irgatViewSession.id
          ? irgatViewSession.blocks
          : (sessions.find((session) => session.id === id)?.blocks ??
            savedIrgatChats.get(id)),
      )
    : [];
  if (
    JSON.stringify(irgatLaunchesRef.current) !==
    JSON.stringify(nextIrgatLaunches)
  )
    irgatLaunchesRef.current = nextIrgatLaunches;
  const irgatLaunches = irgatLaunchesRef.current;
  // Status for the cards of the sessions the open Irgat launched, rebuilt only
  // when one changes state or title rather than on every streamed token. One
  // that is no longer open cannot be running, so it reads as done.
  // A card names its session as the sidebar does. One that is not open has
  // its saved title fetched, rather than the prompt it was launched with, so
  // opening it does not rename the card.
  const [storedLaunchTitles, setStoredLaunchTitles] = useState<
    ReadonlyMap<string, string>
  >(() => new Map());
  const unopenedLaunchesKey = JSON.stringify(
    irgatLaunches.flatMap((launch) =>
      storedLaunchTitles.has(launch.sessionId) ||
      sessions.some((entry) => entry.id === launch.sessionId)
        ? []
        : [launch.sessionId],
    ),
  );
  useEffect(() => {
    const ids: string[] = JSON.parse(unopenedLaunchesKey);
    if (ids.length === 0) return;
    let current = true;
    void Promise.all(ids.map((id) => getSession(id).catch(() => null))).then(
      (stored) => {
        if (!current) return;
        setStoredLaunchTitles((previous) => {
          const next = new Map(previous);
          stored.forEach((session, index) =>
            next.set(ids[index], session?.title ?? ""),
          );
          return next;
        });
      },
    );
    return () => {
      current = false;
    };
  }, [unopenedLaunchesKey]);
  // A session the Irgat started on another machine reads its state from
  // there, for its card here and for the chat's session cards.
  const remoteLaunchStates = useRemoteAgentSessionStates(
    useMemo(
      () =>
        irgatLaunches.filter(
          (launch) =>
            isRemoteProjectPath(launch.cwd) &&
            !sessions.some((entry) => entry.id === launch.sessionId),
        ),
      [irgatLaunches, sessions],
    ),
  );
  useEffect(() => {
    publishRemoteCardSessions(
      [...remoteLaunchStates.values()].map((summary) => ({
        id: summary.id,
        title: sessionDisplayTitle(summary.title, summary.harness),
        harness: summary.harness,
        busy: summary.status === "running",
        needsInput: !!summary.needsInput,
      })),
    );
  }, [remoteLaunchStates]);
  const irgatLaunchesKey = JSON.stringify(
    irgatLaunches.map((launch) => {
      const live = sessions.find((entry) => entry.id === launch.sessionId);
      const remote = remoteLaunchStates.get(launch.sessionId);
      return live
        ? [launch.sessionId, launchedSessionState(live), live.title]
        : remote
          ? [launch.sessionId, remoteLaunchedState(remote), remote.title]
          : [
            launch.sessionId,
            "done",
            storedLaunchTitles.get(launch.sessionId) || launch.title,
          ];
    }),
  );
  const irgatLaunchedSessions = useMemo(
    () =>
      new Map<string, LaunchedSessionView>(
        (
          JSON.parse(irgatLaunchesKey) as [
            string,
            LaunchedSessionState,
            string,
          ][]
        ).map(([id, state, title]) => [id, { state, title }]),
      ),
    [irgatLaunchesKey],
  );
  return { irgatLaunches, irgatLaunchedSessions };
}
