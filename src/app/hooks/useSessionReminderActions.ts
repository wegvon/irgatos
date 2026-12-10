import { useCallback, useEffect, type RefObject } from "react";
import { isFreeChatSession } from "../../features/freechat/model/freeChat";
import { markLinkedSessionUpdateSeen } from "../../features/inbox/model/linkedSessionSeen";
import { useSessionReminders } from "../../features/notifications/hooks/useSessionReminders";
import {
  CONTINUE_CONVERSATION_EVENT,
  forgetConversations,
  type ContinueConversationDetail,
} from "../../features/projects/model/lastConversation";
import { rememberProject } from "../../features/projects/model/recents";
import { publishLiveSessions } from "../../features/sessions/data/sessionReferenceDirectory";
import { upsertSession } from "../../features/sessions/data/sessionStore";
import type { Session } from "../../features/sessions/model/session";
import { requestTranscriptJump } from "../../features/sessions/model/transcriptJump";
import type { SidebarTabId } from "../../features/settings/model/appearance";
import type { useSessionCardDismissals } from "./useSessionCardDismissals";

type SetOpen = (open: boolean) => void;

type SessionReminderActionsOptions = {
  sessions: Session[];
  sessionsRef: RefObject<Session[]>;
  ensureOpenSession: (sessionId: string) => Promise<Session | null>;
  onSelectHistorySession: (sessionId: string) => Promise<unknown>;
  openFreeChat: (id?: string) => void;
  setSidebarTab: (tab: SidebarTabId, project?: string) => void;
  setProjectCwd: (cwd: string) => void;
  setRecents: (recents: ReturnType<typeof rememberProject>) => void;
  setLinkedWorkItemUpdateCard: ReturnType<
    typeof useSessionCardDismissals
  >["setLinkedWorkItemUpdateCard"];
  setSearchViewOpen: SetOpen;
  setInboxViewOpen: SetOpen;
  setNotesViewOpen: SetOpen;
  setAutomationsViewOpen: SetOpen;
  setKanbanViewOpen: SetOpen;
  setFleetViewOpen: SetOpen;
  setSettingsOpen: SetOpen;
  setFilePickerOpen: SetOpen;
};

/**
 * Opening a chat from a reminder, a session reference or "Continue last
 * conversation", the reminders themselves, and clearing a chat's notices
 * once the user writes in it again.
 */
export function useSessionReminderActions({
  sessions,
  sessionsRef,
  ensureOpenSession,
  onSelectHistorySession,
  openFreeChat,
  setSidebarTab,
  setProjectCwd,
  setRecents,
  setLinkedWorkItemUpdateCard,
  setSearchViewOpen,
  setInboxViewOpen,
  setNotesViewOpen,
  setAutomationsViewOpen,
  setKanbanViewOpen,
  setFleetViewOpen,
  setSettingsOpen,
  setFilePickerOpen,
}: SessionReminderActionsOptions) {
  const openReminderSession = useCallback(
    async (sessionId: string) => {
      const session = await ensureOpenSession(sessionId);
      if (!session)
        throw new Error("This conversation is no longer available.");
      if (isFreeChatSession(session)) {
        openFreeChat(session.id);
        return;
      }
      setSearchViewOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setKanbanViewOpen(false);
      setFleetViewOpen(false);
      setSettingsOpen(false);
      setFilePickerOpen(false);
      setSidebarTab("sessions", session.cwd);
      setProjectCwd(session.cwd);
      setRecents(rememberProject(session.cwd));
      await onSelectHistorySession(sessionId);
    },
    [
      ensureOpenSession,
      onSelectHistorySession,
      openFreeChat,
      setAutomationsViewOpen,
      setFilePickerOpen,
      setFleetViewOpen,
      setInboxViewOpen,
      setKanbanViewOpen,
      setNotesViewOpen,
      setProjectCwd,
      setRecents,
      setSearchViewOpen,
      setSettingsOpen,
      setSidebarTab,
    ],
  );

  const openReferencedSession = useCallback(
    async (sessionId: string, blockId?: string) => {
      if (blockId) requestTranscriptJump(sessionId, blockId);
      await openReminderSession(sessionId);
    },
    [openReminderSession],
  );

  // "Continue last conversation" on a blank chat: the remembered chat takes
  // the blank one's place. One that was deleted elsewhere stops being offered.
  useEffect(() => {
    const onContinue = (event: Event) => {
      const detail = (event as CustomEvent<ContinueConversationDetail>).detail;
      if (!detail?.sessionId) return;
      void (async () => {
        const session = await ensureOpenSession(detail.sessionId);
        if (!session) {
          forgetConversations([detail.sessionId]);
          return;
        }
        await onSelectHistorySession(detail.sessionId);
      })().catch(console.error);
    };
    window.addEventListener(CONTINUE_CONVERSATION_EVENT, onContinue);
    return () =>
      window.removeEventListener(CONTINUE_CONVERSATION_EVENT, onContinue);
  }, [ensureOpenSession, onSelectHistorySession]);

  useEffect(() => publishLiveSessions(sessions), [sessions]);

  const ensureReminderSessionsSaved = useCallback(
    async (ids: readonly string[]) => {
      for (const id of ids) {
        const session = sessionsRef.current.find(
          (session) => session.id === id,
        );
        if (session && !(await upsertSession(session))) {
          throw new Error(
            "Send a message in this conversation before setting a reminder.",
          );
        }
      }
    },
    [sessionsRef],
  );

  const sessionReminders = useSessionReminders(
    openReminderSession,
    ensureReminderSessionsSaved,
    sessions
      .filter((session) => !session.inboxAsk)
      .map((session) => session.id),
  );
  const { dismissDue: dismissDueReminders } = sessionReminders;

  const dismissNoticesForContinuedSession = useCallback(
    (sessionId: string) => {
      void dismissDueReminders(sessionId);
      const updatedAt = sessionsRef.current.find(
        (session) => session.id === sessionId,
      )?.linkedWorkItemUpdateCard?.updatedAt;
      if (updatedAt == null) return;
      markLinkedSessionUpdateSeen(sessionId, updatedAt);
      setLinkedWorkItemUpdateCard(sessionId, (card) =>
        card?.updatedAt === updatedAt ? undefined : card,
      );
    },
    [dismissDueReminders, sessionsRef, setLinkedWorkItemUpdateCard],
  );

  return {
    openReferencedSession,
    sessionReminders,
    dismissNoticesForContinuedSession,
  };
}
