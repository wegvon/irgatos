import { useMemo, type RefObject } from "react";
import { useInboxActivity } from "../../features/inbox/hooks/useInboxUnseen";
import { ciRepairSessions } from "../../features/inbox/model/ciRepairSessions";
import type { LinkedSessionUpdate } from "../../features/inbox/model/linkedSessionUpdates";
import { useMailUnread } from "../../features/mail/hooks/useMailUnread";
import { sameProjectPath } from "../../features/projects/model/recents";
import {
  historyWithLiveSessions,
  sameSessionSummaries,
} from "../../features/sessions/data/sessionHistory";
import type { SessionSummary } from "../../features/sessions/data/sessionStore";
import type { Session } from "../../features/sessions/model/session";
import type { useProjectBranches } from "../../features/source-control/hooks/useProjectBranches";
import { useStableValue } from "../../shared/hooks/useStableValue";
import {
  inboxRelatedSessionSummaries,
  openProjectSessionSummaries,
  projectRowHint,
} from "./sidebarSessionRows";

type InboxActivityArgs = Parameters<typeof useInboxActivity>;

type SidebarSessionListsOptions = {
  history: SessionSummary[];
  sessions: Session[];
  promptableSessions: Session[];
  storedLinkedSessions: SessionSummary[];
  sidebarCwd: string;
  recents: InboxActivityArgs[0];
  projectBranches: ReturnType<typeof useProjectBranches>;
  orchestrationRuns: Parameters<typeof historyWithLiveSessions>[4];
  linkedSessionUpdatesRef: RefObject<ReadonlyMap<string, LinkedSessionUpdate>>;
  onInboxAppeared: NonNullable<InboxActivityArgs[3]>["onAppeared"];
};

/**
 * The session lists the sidebar and pages show for the current project:
 * its history with live chats merged in, the open chats, inbox-related and
 * CI-repair sessions, plus the Inbox and Mail unread counts.
 */
export function useSidebarSessionLists({
  history,
  sessions,
  promptableSessions,
  storedLinkedSessions,
  sidebarCwd,
  recents,
  projectBranches,
  orchestrationRuns,
  linkedSessionUpdatesRef,
  onInboxAppeared,
}: SidebarSessionListsOptions) {
  // `history` now spans every visited project; consumers that expect the
  // current project only get this slice.
  const projectHistory = useMemo(
    () => history.filter((entry) => sameProjectPath(entry.cwd, sidebarCwd)),
    [history, sidebarCwd],
  );

  const sidebarHistoryRows = useMemo(
    () =>
      historyWithLiveSessions(
        history,
        // A habit's hidden run is never one of the project's chats.
        promptableSessions,
        sidebarCwd,
        projectRowHint(sidebarCwd, projectBranches?.current),
        orchestrationRuns,
      ),
    [
      history,
      projectBranches,
      promptableSessions,
      sidebarCwd,
      orchestrationRuns,
    ],
  );
  const sidebarHistory = useStableValue(
    sidebarHistoryRows,
    sameSessionSummaries,
  );
  const {
    unseen: inboxUnseen,
    linkedSessionUpdateIds,
    linkedSessionUpdates,
  } = useInboxActivity(recents, sidebarCwd, sidebarHistory, {
    onAppeared: onInboxAppeared,
  });
  // Mail's own badge, counted calmly in the background while it is closed.
  const mailUnreadCount = useMailUnread();
  linkedSessionUpdatesRef.current = linkedSessionUpdates;
  const inboxRelatedSessions = useMemo(
    () => inboxRelatedSessionSummaries(storedLinkedSessions, history, sessions),
    [history, sessions, storedLinkedSessions],
  );
  const repairSessions = useMemo(
    () => ciRepairSessions(history, sessions),
    [history, sessions],
  );
  const openProjectSessionRows = useMemo(
    () =>
      openProjectSessionSummaries(
        sessions,
        sidebarCwd,
        projectBranches?.current,
      ),
    [projectBranches, sessions, sidebarCwd],
  );
  const openProjectSessions = useStableValue(
    openProjectSessionRows,
    sameSessionSummaries,
  );

  return {
    projectHistory,
    sidebarHistory,
    inboxUnseen,
    linkedSessionUpdateIds,
    mailUnreadCount,
    inboxRelatedSessions,
    repairSessions,
    openProjectSessions,
  };
}
