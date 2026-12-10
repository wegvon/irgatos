import { ask, message } from "@tauri-apps/plugin-dialog";
import { useCallback, useMemo } from "react";
import { remoteRunningTarget } from "../../features/connections/model/remoteRunningSessions";
import { irgatForSession, irgatLook } from "../../features/irgats/model/irgat";
import {
  sessionDisplayTitle,
  sessionNeedsInput,
  type Session,
} from "../../features/sessions/model/session";
import type { SidePaneKey } from "../../features/workspace/model/sidePanes";
import type { useIrgatChats } from "./useIrgatChats";

type IrgatChats = ReturnType<typeof useIrgatChats>;

export type IrgatChatState = "needs-input" | "running" | "unread" | "idle";

/** Each open chat's dot on the Irgat rail. */
export function irgatChatStates(
  sessions: readonly Session[],
  unseenFinishedIds: ReadonlySet<string>,
  irgatViewId: string | null,
  replyCounts: ReadonlyMap<string, number>,
): Map<string, IrgatChatState> {
  return new Map(
    sessions.map((session) => [
      session.id,
      sessionNeedsInput(session)
        ? ("needs-input" as const)
        : session.busy
          ? ("running" as const)
          : unseenFinishedIds.has(session.id) ||
              (session.id !== irgatViewId &&
                (replyCounts.get(session.id) ?? 0) > 0)
            ? ("unread" as const)
            : ("idle" as const),
    ]),
  );
}

/** Stored titles, overridden by the chats that are open. */
export function irgatChatTitles(
  storedTitles: IrgatChats["irgatStoredTitles"],
  sessions: readonly Session[],
): Map<string, string> {
  return new Map([
    ...storedTitles,
    ...sessions.map(
      (session) =>
        [
          session.id,
          sessionDisplayTitle(session.title, session.harness),
        ] as const,
    ),
  ]);
}

const showError = (title: string) => (error: unknown) =>
  message(String(error), { title, kind: "error" });

type Options = {
  irgatsEnabled: boolean;
  irgatViewId: string | null;
  irgatViewIrgatId: string | undefined;
  irgatRail: IrgatChats["irgatRailState"];
  irgatStoredTitles: IrgatChats["irgatStoredTitles"];
  sessions: Session[];
  unseenFinishedIds: ReadonlySet<string>;
  replyCounts: ReadonlyMap<string, number>;
  whatsNewVersion: string | null;
  sidePaneKey: SidePaneKey | null;
  boardIds: ReadonlySet<string>;
  openIrgatGroupId: string | undefined;
  activeIrgatGroups: ReadonlySet<string>;
  waitingIrgatGroups: ReadonlySet<string>;
  onOpenIrgatGroup: (groupId: string) => void;
  onDeleteIrgatGroup: (groupId: string) => Promise<void>;
  onOpenIrgat: (irgatId: string, childId?: string) => Promise<unknown>;
  onOpenBeside: (sessionId: string) => unknown;
  onCreateIrgat: () => void;
  onDeleteIrgat: (irgatId: string) => Promise<void>;
  onResetIrgat: (sessionId: string) => Promise<void>;
  onCreateIrgatChat: IrgatChats["onCreateIrgatChat"];
  onDeleteIrgatChat: IrgatChats["onDeleteIrgatChat"];
  onArchiveIrgatChat: IrgatChats["onArchiveIrgatChat"];
  onRenameHistorySession: (sessionId: string, title: string) => Promise<void>;
  onDeleteHistorySession: (sessionId: string) => Promise<boolean>;
  onArchiveHistorySession: (
    sessionId: string,
    archived: boolean,
  ) => Promise<boolean>;
  ensureOpenSession: (sessionId: string) => Promise<Session | null>;
  onOpenFleetSession: (sessionId: string) => void;
  onStop: (sessionId: string) => unknown;
  onSessionBoard: (sessionId: string) => Promise<void>;
};

/** What the sidebar's Irgat rail and the Fleet rows offer. */
export function useSidebarIrgats({
  irgatsEnabled,
  irgatViewId,
  irgatViewIrgatId,
  irgatRail,
  irgatStoredTitles,
  sessions,
  unseenFinishedIds,
  replyCounts,
  whatsNewVersion,
  sidePaneKey,
  boardIds,
  openIrgatGroupId,
  activeIrgatGroups,
  waitingIrgatGroups,
  onOpenIrgatGroup,
  onDeleteIrgatGroup,
  onOpenIrgat,
  onOpenBeside,
  onCreateIrgat,
  onDeleteIrgat,
  onResetIrgat,
  onCreateIrgatChat,
  onDeleteIrgatChat,
  onArchiveIrgatChat,
  onRenameHistorySession,
  onDeleteHistorySession,
  onArchiveHistorySession,
  ensureOpenSession,
  onOpenFleetSession,
  onStop,
  onSessionBoard,
}: Options) {
  const onOpenRailIrgat = useCallback(
    (irgatId: string) => void onOpenIrgat(irgatId),
    [onOpenIrgat],
  );
  const onDeleteRailIrgat = useCallback(
    (irgatId: string) => void onDeleteIrgat(irgatId),
    [onDeleteIrgat],
  );
  // What a Fleet row offers on right-click, as the sidebar's card does.
  // An Irgat's chats are deleted through the Irgat; its main chat is only
  // cleared here, so the Irgat itself is never deleted by accident.
  const onDeleteFleetSession = useCallback(
    (sessionId: string) => {
      const irgat = irgatForSession(sessionId);
      if (!irgat) return void onDeleteHistorySession(sessionId);
      if (irgat.sessionId === sessionId) {
        void (async () => {
          const name = irgatLook(irgat).name;
          const confirmed = await ask(
            `Clear ${name}’s main chat? Only its messages go. ${name}, its soul, memory, habits, tasks and other chats stay. This can’t be undone.`,
            {
              title: "Clear main chat",
              kind: "warning",
              okLabel: "Clear chat",
            },
          );
          if (!confirmed || !(await ensureOpenSession(sessionId))) return;
          await onResetIrgat(sessionId);
        })().catch(showError("Could not clear the chat"));
        return;
      }
      void onDeleteIrgatChat(irgat.id, sessionId).catch(
        showError("Could not delete chat"),
      );
    },
    [
      onDeleteHistorySession,
      onDeleteIrgatChat,
      ensureOpenSession,
      onResetIrgat,
    ],
  );
  const fleetActions = useMemo(
    () => ({
      // A run on another machine with no tab here is handled in its own
      // tab: stopping opens it, and it is not archived or deleted from here.
      onStop: (sessionId: string) =>
        remoteRunningTarget(sessionId)
          ? onOpenFleetSession(sessionId)
          : onStop(sessionId),
      onArchive: (sessionId: string) => {
        if (remoteRunningTarget(sessionId)) return;
        const irgat = irgatForSession(sessionId);
        if (irgat) void onArchiveIrgatChat(irgat.id, sessionId, true);
        else void onArchiveHistorySession(sessionId, true);
      },
      // An Irgat's child chats archive; its main chat never does.
      canArchive: (sessionId: string) =>
        irgatForSession(sessionId)?.sessionId !== sessionId &&
        !remoteRunningTarget(sessionId),
      onDelete: (sessionId: string) => {
        if (!remoteRunningTarget(sessionId)) onDeleteFleetSession(sessionId);
      },
      onBoard: (sessionId: string) => {
        if (!remoteRunningTarget(sessionId)) void onSessionBoard(sessionId);
      },
      boardIds,
    }),
    [
      onOpenFleetSession,
      onStop,
      onArchiveHistorySession,
      onArchiveIrgatChat,
      onDeleteFleetSession,
      onSessionBoard,
      boardIds,
    ],
  );
  const onDeleteRailIrgatGroup = useCallback(
    (groupId: string) => void onDeleteIrgatGroup(groupId),
    [onDeleteIrgatGroup],
  );
  const sidebarIrgatGroups = useMemo(
    () => ({
      activeId: openIrgatGroupId,
      busy: activeIrgatGroups,
      waiting: waitingIrgatGroups,
      onOpen: onOpenIrgatGroup,
      onDelete: onDeleteRailIrgatGroup,
    }),
    [
      openIrgatGroupId,
      activeIrgatGroups,
      waitingIrgatGroups,
      onOpenIrgatGroup,
      onDeleteRailIrgatGroup,
    ],
  );
  // The memoized sidebar only skips a streamed batch if this keeps identity.
  const sidebarIrgats = useMemo(
    () =>
      irgatsEnabled
        ? {
            activeId: irgatViewIrgatId,
            states: irgatRail.states,
            alerts: irgatRail.alerts,
            onOpen: onOpenRailIrgat,
            activeSessionId: irgatViewId ?? undefined,
            onOpenChat: (irgatId: string, sessionId: string) =>
              void onOpenIrgat(irgatId, sessionId),
            onOpenChatBeside: sidePaneKey
              ? (sessionId: string) => void onOpenBeside(sessionId)
              : undefined,
            onCreateChatBeside: sidePaneKey
              ? (irgatId: string) =>
                  void onCreateIrgatChat(irgatId, true).catch(
                    showError("Could not create chat"),
                  )
              : undefined,
            onCreateChat: (irgatId: string) =>
              void onCreateIrgatChat(irgatId).catch(
                showError("Could not create chat"),
              ),
            onDeleteChat: (irgatId: string, sessionId: string) =>
              void onDeleteIrgatChat(irgatId, sessionId).catch(
                showError("Could not delete chat"),
              ),
            onArchiveChat: (
              irgatId: string,
              sessionId: string,
              archived: boolean,
            ) => void onArchiveIrgatChat(irgatId, sessionId, archived),
            chatTitles: irgatChatTitles(irgatStoredTitles, sessions),
            chatStates: irgatChatStates(
              sessions,
              unseenFinishedIds,
              irgatViewId,
              replyCounts,
            ),
            onRenameChat: (sessionId: string, title: string) =>
              void onRenameHistorySession(sessionId, title),
            onCreate: onCreateIrgat,
            onDelete: onDeleteRailIrgat,
            // Release notes come first; the intro waits its turn.
            introAvailable: !whatsNewVersion,
            groups: sidebarIrgatGroups,
          }
        : undefined,
    [
      irgatsEnabled,
      irgatViewIrgatId,
      irgatRail,
      onOpenRailIrgat,
      onOpenIrgat,
      sidePaneKey,
      onOpenBeside,
      onCreateIrgatChat,
      onDeleteIrgatChat,
      onArchiveIrgatChat,
      onRenameHistorySession,
      irgatStoredTitles,
      unseenFinishedIds,
      replyCounts,
      irgatViewId,
      sessions,
      onCreateIrgat,
      onDeleteRailIrgat,
      whatsNewVersion,
      sidebarIrgatGroups,
    ],
  );
  return { fleetActions, sidebarIrgats };
}
