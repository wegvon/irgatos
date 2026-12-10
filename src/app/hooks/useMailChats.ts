import {
  useCallback,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { MailAskRequest, MailChat } from "../../features/mail/ui/MailView";
import { linkMailSession, setSessionMailAccess } from "../../features/mail/model/mail";
import {
  findIrgat,
  irgatForSession,
  irgatMailAccess,
} from "../../features/irgats/model/irgat";
import {
  createIrgatChildSession,
  deleteIrgatChildSession,
  ensureIrgatSession,
} from "../../features/irgats/model/irgatWorkspace";
import {
  newFreeChatSession,
  resolveFreeChatDir,
} from "../../features/freechat/model/freeChat";
import {
  newDefaultSession,
  sessionNeedsInput,
  type RuntimeMode,
  type Session,
} from "../../features/sessions/model/session";
import type { SessionSummary } from "../../features/sessions/data/sessionStore";
import { homeDir } from "../../platform/tauri/fs";
import type { Submit } from "../controllers/sessionController";

/** What the Mail page shows about a chat working on a thread. */
export function describeMailSession(
  open: Session | undefined,
  saved: SessionSummary | undefined,
): MailChat | undefined {
  if (open) {
    const answer = [...open.blocks]
      .reverse()
      .find((block) => block.role === "assistant" && block.text.trim());
    // A chat that stopped on an error says so, unless a later turn took
    // over; the Mail page must never just show "Working…".
    const failed =
      open.busy || open.usageLimit
        ? undefined
        : [...open.blocks]
            .reverse()
            .find(
              (block) =>
                block.role === "system" &&
                block.notice === "error" &&
                block.text.trim(),
            );
    return {
      title: open.title,
      busy: !!open.busy,
      reply: answer?.text,
      needsInput: sessionNeedsInput(open),
      error: failed?.text.trim(),
      usageLimit: Boolean(open.usageLimit),
    };
  }
  return saved ? { title: saved.title, busy: false } : undefined;
}

type Options = {
  sessions: Session[];
  history: SessionSummary[];
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  runtimeMode: RuntimeMode | undefined;
  ensureOpenSession: (sessionId: string) => Promise<Session | null>;
  onSubmit: (...args: Parameters<Submit>) => boolean;
  onOpenIrgat: (irgatId: string, childId?: string) => Promise<unknown>;
  onOpenFleetSession: (sessionId: string) => void;
};

/** The Mail page's chats: what they say, and starting or opening one. */
export function useMailChats({
  sessions,
  history,
  sessionsRef,
  setSessions,
  runtimeMode,
  ensureOpenSession,
  onSubmit,
  onOpenIrgat,
  onOpenFleetSession,
}: Options) {
  const describeMailChat = useCallback(
    (sessionId: string): MailChat | undefined =>
      describeMailSession(
        sessions.find((session) => session.id === sessionId),
        history.find((session) => session.id === sessionId),
      ),
    [sessions, history],
  );

  const onLoadMailChat = useCallback(
    (sessionId: string) => void ensureOpenSession(sessionId),
    [ensureOpenSession],
  );

  /** An Irgat's mail chat opens under that Irgat, memory and tasks in reach. */
  const onOpenMailChat = useCallback(
    (sessionId: string) => {
      const irgat = irgatForSession(sessionId);
      if (irgat) void onOpenIrgat(irgat.id, sessionId);
      else onOpenFleetSession(sessionId);
    },
    [onOpenFleetSession, onOpenIrgat],
  );

  /** Runs a chat about a mail thread while the Mail page stays open; its
   *  agent may read the thread and save a reply draft, never send. An Irgat's
   *  chat is one of its own, so it carries its soul, memory and tasks; a
   *  quick chat is an ordinary chat and needs no project. A follow-up goes to
   *  the chat already working on the thread. */
  const onAskMail = useCallback(
    async ({
      account,
      threadId,
      subject,
      text,
      sessionId,
      irgatId,
    }: MailAskRequest): Promise<string> => {
      const existing = sessionId ? await ensureOpenSession(sessionId) : null;
      if (existing) {
        if (existing.busy)
          throw new Error("The agent is still working on this mail.");
        if (!onSubmit(existing.id, text, []))
          throw new Error("The message could not be sent. Try again.");
        return existing.id;
      }
      const titleOf = (id: string) =>
        sessionsRef.current.find((entry) => entry.id === id)?.title;
      const irgatRecord = irgatId ? findIrgat(irgatId) : undefined;
      const irgatChat = irgatRecord?.id;
      if (irgatRecord && irgatChat) {
        // The Irgat's own conversation is the parent its chat inherits from.
        const parent = await ensureIrgatSession(irgatChat, {
          home: homeDir,
          load: ensureOpenSession,
          create: (path) => newDefaultSession(path),
          add: (created) => {
            sessionsRef.current = [...sessionsRef.current, created];
            setSessions(sessionsRef.current);
          },
        });
        if (!parent) throw new Error("That Irgat is no longer available.");
        const child = {
          ...createIrgatChildSession(irgatChat, parent, titleOf),
          title: `Mail: ${subject}`,
        };
        sessionsRef.current = [...sessionsRef.current, child];
        setSessions(sessionsRef.current);
        try {
          await linkMailSession(child.id, account, threadId, subject);
          // Its own mailboxes, before it can ask for anything.
          await setSessionMailAccess(child.id, irgatMailAccess(irgatRecord));
        } catch (error) {
          // A chat that cannot hear about its thread never starts.
          await deleteIrgatChildSession(irgatChat, child.id, () =>
            Promise.resolve(true),
          ).catch(() => undefined);
          sessionsRef.current = sessionsRef.current.filter(
            (entry) => entry.id !== child.id,
          );
          setSessions(sessionsRef.current);
          throw error;
        }
        if (!onSubmit(child.id, text, [])) {
          await deleteIrgatChildSession(irgatChat, child.id, () =>
            Promise.resolve(true),
          ).catch(() => undefined);
          sessionsRef.current = sessionsRef.current.filter(
            (entry) => entry.id !== child.id,
          );
          setSessions(sessionsRef.current);
          throw new Error("The chat could not start. Try again.");
        }
        return child.id;
      }
      const dir = await resolveFreeChatDir();
      const session = {
        ...newFreeChatSession(dir, runtimeMode),
        title: `Mail: ${subject}`,
      };
      await linkMailSession(session.id, account, threadId, subject);
      sessionsRef.current = [...sessionsRef.current, session];
      setSessions(sessionsRef.current);
      if (!onSubmit(session.id, text, [])) {
        sessionsRef.current = sessionsRef.current.filter(
          (entry) => entry.id !== session.id,
        );
        setSessions(sessionsRef.current);
        throw new Error("The chat could not start. Try again.");
      }
      return session.id;
    },
    [ensureOpenSession, onSubmit, runtimeMode, sessionsRef, setSessions],
  );

  return { describeMailChat, onLoadMailChat, onOpenMailChat, onAskMail };
}
