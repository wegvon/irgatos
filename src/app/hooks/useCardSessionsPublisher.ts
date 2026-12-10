import { useEffect, useRef } from "react";
import { publishCardSessions } from "../../features/irgats/model/irgatCards";
import {
  sessionDisplayTitle,
  sessionNeedsInput,
  type Session,
} from "../../features/sessions/model/session";

/** Publishes the open sessions for the session cards in Irgat chats. */
export function useCardSessionsPublisher(
  promptableSessions: readonly Session[],
  onOpenAutomationSession: (sessionId: string) => Promise<unknown>,
) {
  // Session cards in Irgat chats show each session's current state, at most
  // once a second rather than on every streamed word.
  const cardSessionsPublishedAt = useRef(0);
  useEffect(() => {
    const publish = () => {
      cardSessionsPublishedAt.current = Date.now();
      publishCardSessions(
        promptableSessions.map((session) => {
          const said = session.blocks
            .slice()
            .reverse()
            .find((block) => block.role === "assistant" && block.text.trim());
          const line = said?.text.trim().split("\n")[0].trim() ?? "";
          return {
            id: session.id,
            title: sessionDisplayTitle(session.title, session.harness),
            harness: session.harness,
            busy: !!session.busy,
            needsInput: sessionNeedsInput(session),
            ...(line
              ? {
                  lastLine: line.length > 140 ? `${line.slice(0, 139)}…` : line,
                }
              : {}),
          };
        }),
        (sessionId) =>
          void onOpenAutomationSession(sessionId).catch(() => undefined),
      );
    };
    const wait = 1_000 - (Date.now() - cardSessionsPublishedAt.current);
    if (wait <= 0) {
      publish();
      return;
    }
    const timer = window.setTimeout(publish, wait);
    return () => window.clearTimeout(timer);
  }, [onOpenAutomationSession, promptableSessions]);
}
