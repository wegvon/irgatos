import { useEffect, useMemo, useRef } from "react";
import {
  useRemoteRunningSessions,
  withRemoteRunning,
} from "../../features/connections/model/remoteRunningSessions";
import { waitsInGroupRoom } from "../../features/fleet/model/fleet";
import { useGoalSync } from "../../features/goals/model/useGoalSync";
import {
  irgatSessionIds as allIrgatSessionIds,
  type Irgat,
} from "../../features/irgats/model/irgat";
import { groupSeatOf } from "../../features/irgats/model/irgatGroupSeats";
import { irgatGroupOfView } from "../../features/irgats/model/irgatGroups";
import { useInputNotifications } from "../../features/notifications/hooks/useInputNotifications";
import { hiddenApprovalNotices } from "../../features/notifications/model/approvalToast";
import {
  loadNotificationsEnabled,
  primeNotificationPermission,
} from "../../features/notifications/model/notifications";
import { isRemoteProjectPath } from "../../features/projects/model/recents";
import { useUnseenFinishedSessions } from "../../features/sessions/hooks/useUnseenFinishedSessions";
import { useUnseenReplyCounts } from "../../features/sessions/hooks/useUnseenReplyCounts";
import { liveAgentsFromSessions } from "../../features/sessions/model/liveAgents";
import type { Session } from "../../features/sessions/model/session";
import { useTerminalAgentNotifications } from "../../features/terminal/hooks/useTerminalAgentNotifications";
import type { WorkspaceTab } from "../../features/workspace/model/layout";
import { useStableValue } from "../../shared/hooks/useStableValue";
import {
  useFleetNeedsYouCount,
  type useSessionStatusSets,
} from "./useSessionStatus";

type StatusSets = ReturnType<typeof useSessionStatusSets>;

type SessionSignalsOptions = {
  sessions: Session[];
  tabs: WorkspaceTab[];
  activeTabId: string;
  activeSessionId: string | undefined;
  recents: readonly { path: string }[];
  irgatRoster: readonly Irgat[];
  irgatViewId: string | null;
  irgatCovers: boolean;
  composerFocused: boolean;
  liveAgentsEnabled: boolean;
  busySessionIds: StatusSets["busySessionIds"];
  interruptedSessionIds: StatusSets["interruptedSessionIds"];
};

/**
 * What the workspace knows about its chats beyond their content: which ones
 * the UI shows, which runs elsewhere, which need the user, which finished
 * unseen, and the notifications and approval toasts that follow from that.
 */
export function useSessionSignals({
  sessions,
  tabs,
  activeTabId,
  activeSessionId,
  recents,
  irgatRoster,
  irgatViewId,
  irgatCovers,
  composerFocused,
  liveAgentsEnabled,
  busySessionIds,
  interruptedSessionIds,
}: SessionSignalsOptions) {
  // Sessions that belong in the UI: a habit's hidden run is not one of them,
  // and asks through its Irgat's chat rather than on its own. A group seat
  // waiting on the user is, or its room would freeze unseen.
  const promptableSessions = useMemo(
    () =>
      sessions.filter(
        (session) => !session.ephemeral || waitsInGroupRoom(session),
      ),
    [sessions],
  );
  // Runs on other machines count too, whether or not their tab is open here.
  const remoteRunning = useRemoteRunningSessions(
    recents.map((entry) => entry.path).filter(isRemoteProjectPath),
  );
  const remoteRunningRef = useRef(remoteRunning);
  remoteRunningRef.current = remoteRunning;
  const fleetSessions = useMemo(
    () => withRemoteRunning(promptableSessions, remoteRunning),
    [promptableSessions, remoteRunning],
  );
  const { habitApprovals, decisionDeferrals, fleetNeedsYouCount } =
    useFleetNeedsYouCount(fleetSessions);
  useInputNotifications(promptableSessions, activeSessionId);
  useTerminalAgentNotifications();

  // Cache the OS decision so a turn ending later can skip a denied banner;
  // still undecided, ask now so the first banner is not lost to the prompt.
  useEffect(() => {
    if (loadNotificationsEnabled()) void primeNotificationPermission();
  }, []);
  const unseenFinishedIds = useUnseenFinishedSessions(
    sessions,
    busySessionIds,
    activeSessionId,
  );
  const irgatSessionIds = useMemo(
    () => new Set(irgatRoster.flatMap(allIrgatSessionIds)),
    [irgatRoster],
  );
  useGoalSync(promptableSessions, irgatSessionIds, interruptedSessionIds);
  // How many replies each Irgat has that the user has not read, for the rail.
  const irgatReplies = useUnseenReplyCounts(
    irgatSessionIds,
    busySessionIds,
    activeSessionId,
  );

  const liveAgentRows = useMemo(
    () =>
      liveAgentsEnabled
        ? liveAgentsFromSessions(
            promptableSessions,
            unseenFinishedIds,
            new Set(irgatRoster.flatMap(allIrgatSessionIds)),
          )
        : [],
    [liveAgentsEnabled, promptableSessions, unseenFinishedIds, irgatRoster],
  );
  // Rebuilt for every streamed batch; identity only moves when a row does.
  const liveAgents = useStableValue(liveAgentRows);

  const hiddenApprovalToasts = useMemo(
    () =>
      hiddenApprovalNotices(
        irgatViewId
          ? promptableSessions.filter(
              (session) =>
                session.id !== irgatViewId &&
                // The open room shows its seat's request itself.
                groupSeatOf(session.id)?.groupId !==
                  irgatGroupOfView(irgatViewId),
            )
          : promptableSessions,
        irgatCovers ? "" : activeTabId,
        tabs,
        composerFocused,
      ),
    [
      promptableSessions,
      activeTabId,
      tabs,
      composerFocused,
      irgatViewId,
      irgatCovers,
    ],
  );

  return {
    promptableSessions,
    remoteRunning,
    remoteRunningRef,
    fleetSessions,
    habitApprovals,
    decisionDeferrals,
    fleetNeedsYouCount,
    unseenFinishedIds,
    irgatSessionIds,
    irgatReplies,
    liveAgents,
    hiddenApprovalToasts,
  };
}
