import {
  useCallback,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { LinkedWorkItemUpdateCard } from "../../features/inbox/model/linkedWorkItemActivity";
import type { Session } from "../../features/sessions/model/session";

type SessionCardDismissalsOptions = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
};

/** Clears the cards a chat shows above its composer (inbox, linked item, note, handoff). */
export function useSessionCardDismissals({
  sessionsRef,
  setSessions,
}: SessionCardDismissalsOptions) {
  const onInboxCardDismiss = useCallback(
    (sessionId: string) => {
      setSessions((prev) =>
        prev.map((session) =>
          session.id === sessionId && session.inboxCard
            ? { ...session, inboxCard: undefined }
            : session,
        ),
      );
    },
    [setSessions],
  );

  const setLinkedWorkItemUpdateCard = useCallback(
    (
      sessionId: string,
      update: (
        card: LinkedWorkItemUpdateCard | undefined,
      ) => LinkedWorkItemUpdateCard | undefined,
    ) => {
      const previous = sessionsRef.current;
      const next = previous.map((session) => {
        if (session.id !== sessionId) return session;
        const card = update(session.linkedWorkItemUpdateCard);
        return card === session.linkedWorkItemUpdateCard
          ? session
          : { ...session, linkedWorkItemUpdateCard: card };
      });
      if (!next.some((session, index) => session !== previous[index])) return;
      sessionsRef.current = next;
      setSessions(next);
    },
    [sessionsRef, setSessions],
  );

  const onLinkedWorkItemUpdateCardDismiss = useCallback(
    (sessionId: string) => {
      setLinkedWorkItemUpdateCard(sessionId, () => undefined);
    },
    [setLinkedWorkItemUpdateCard],
  );

  const onNoteCardDismiss = useCallback(
    (sessionId: string) => {
      setSessions((prev) =>
        prev.map((session) =>
          session.id === sessionId && session.noteCard
            ? { ...session, noteCard: undefined }
            : session,
        ),
      );
    },
    [setSessions],
  );

  const onHandoffCardDismiss = useCallback(
    (sessionId: string) => {
      setSessions((prev) =>
        prev.map((session) =>
          session.id === sessionId && session.handoffCard
            ? { ...session, handoffCard: undefined }
            : session,
        ),
      );
    },
    [setSessions],
  );

  return {
    onInboxCardDismiss,
    setLinkedWorkItemUpdateCard,
    onLinkedWorkItemUpdateCardDismiss,
    onNoteCardDismiss,
    onHandoffCardDismiss,
  };
}
