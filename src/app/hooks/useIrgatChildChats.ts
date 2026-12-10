import {
  useCallback,
  useEffect,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { findIrgat, updateIrgat } from "../../features/irgats/model/irgat";
import {
  createIrgatChildSession,
  ensureIrgatSession,
} from "../../features/irgats/model/irgatWorkspace";
import { storedIrgatSessionTitle } from "../../features/irgats/model/irgatStoredTitles";
import { mainIrgatId } from "../../features/irgats/model/mainIrgat";
import { registerMainIrgatAsk } from "../../features/irgats/model/mainIrgatAsk";
import {
  linkKanbanSession,
  type KanbanCard,
} from "../../features/kanban/model/kanban";
import { looksLikeProject } from "../../features/projects/model/recents";
import { newDefaultSession, type Session } from "../../features/sessions/model/session";
import { upsertSession } from "../../features/sessions/data/sessionStore";
import { homeDir } from "../../platform/tauri/fs";
import { projectName } from "../../shared/lib/paths";
import type { LaunchAutomationRunContext } from "../controllers/sessionController";

type SubmitSession = LaunchAutomationRunContext["submitSession"];

/** The first message of a board card run under an Irgat. */
export function cardRunPrompt(card: KanbanCard, project: string): string {
  const notes = card.notes.trim();
  const checklist = (card.checklist ?? [])
    .map((item) => `- [${item.done ? "x" : " "}] ${item.text}`)
    .join("\n");
  return [
    `Get this card done: “${card.title}”.`,
    `It is filed on the ${looksLikeProject(project) ? projectName(project) : "General"} board.`,
    notes ? `The card's own notes:\n\n${notes}` : "",
    checklist ? `Its checklist:\n${checklist}` : "",
    "Make the decisions you need on your own, check the result, and then tell me in plain words what you did and move the card to Done.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

type Options = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  ensureOpenSession: (sessionId: string) => Promise<Session | null>;
  ensureOpenSessionRef: RefObject<(sessionId: string) => Promise<Session | null>>;
  submitSessionRef: RefObject<SubmitSession>;
  onOpenIrgat: (irgatId: string, childId?: string) => Promise<unknown>;
};

/**
 * Work handed to an Irgat from a board card, an idea or a feed post: a
 * child chat of its own, or the main Irgat's chat.
 */
export function useIrgatChildChats({
  sessionsRef,
  setSessions,
  ensureOpenSession,
  ensureOpenSessionRef,
  submitSessionRef,
  onOpenIrgat,
}: Options) {
  // Board cards: carry a session on, or hand the work to the main Irgat.
  const onSendToCardSession = useCallback(
    async (sessionId: string, text: string) => {
      const session = await ensureOpenSessionRef.current(sessionId);
      if (!session) throw new Error("That session is no longer available");
      const accepted = await submitSessionRef.current(sessionId, text, []);
      if (!accepted) throw new Error("The session could not take the message");
    },
    [ensureOpenSessionRef, submitSessionRef],
  );
  const onAskMainIrgat = useCallback(
    async (text: string) => {
      const irgatId = mainIrgatId();
      if (!irgatId) throw new Error("There is no main Irgat to hand this to");
      const target = await ensureIrgatSession(irgatId, {
        home: homeDir,
        load: (id) => ensureOpenSessionRef.current(id),
        create: (path) => newDefaultSession(path),
        add: (created) => {
          sessionsRef.current = [...sessionsRef.current, created];
          setSessions(sessionsRef.current);
        },
      });
      if (!target) throw new Error("The main Irgat is no longer available");
      const accepted = await submitSessionRef.current(target.id, text, []);
      if (!accepted) throw new Error("The main Irgat could not take the message");
    },
    [ensureOpenSessionRef, sessionsRef, setSessions, submitSessionRef],
  );
  // The Plan tab's Fresh eyes button asks the main Irgat through this.
  useEffect(() => {
    registerMainIrgatAsk(onAskMainIrgat);
    return () => registerMainIrgatAsk(undefined);
  }, [onAskMainIrgat]);

  /** A saved child chat of the Irgat, titled `title`; its chat opens first. */
  const createChildChat = useCallback(
    async (irgatId: string, title: string) => {
      // An Irgat's chat exists before it can hold a child of its own.
      if (!findIrgat(irgatId)?.sessionId) await onOpenIrgat(irgatId);
      const irgat = findIrgat(irgatId);
      if (!irgat?.sessionId) throw new Error("That Irgat is no longer available");
      const parent = await ensureOpenSession(irgat.sessionId);
      if (!parent) throw new Error("That Irgat's chat is no longer available");
      const chat = {
        ...createIrgatChildSession(
          irgatId,
          parent,
          (id) =>
            sessionsRef.current.find((entry) => entry.id === id)?.title ??
            storedIrgatSessionTitle(id),
        ),
        title,
      };
      sessionsRef.current = [...sessionsRef.current, chat];
      setSessions(sessionsRef.current);
      try {
        await upsertSession(chat);
      } catch (error) {
        updateIrgat(irgatId, (current) => ({
          ...current,
          childSessionIds: current.childSessionIds?.filter((id) => id !== chat.id),
        }));
        sessionsRef.current = sessionsRef.current.filter((session) => session.id !== chat.id);
        setSessions(sessionsRef.current);
        throw error;
      }
      return chat;
    },
    [ensureOpenSession, onOpenIrgat, sessionsRef, setSessions],
  );

  /**
   * Runs a card under an Irgat: a real child chat of that Irgat, titled after
   * the card, linked to it, opened, and given the card as its first message.
   */
  const onRunCardWithIrgat = useCallback(
    async (project: string, card: KanbanCard, irgatId: string) => {
      const chat = await createChildChat(irgatId, card.title);
      await linkKanbanSession(card.id, chat.id).catch(console.error);
      await onOpenIrgat(irgatId, chat.id);
      await submitSessionRef.current(chat.id, cardRunPrompt(card, project), []);
    },
    [createChildChat, onOpenIrgat, submitSessionRef],
  );

  /** An idea or feed post looked into by an Irgat: a child chat of its own, opened. */
  const onResearchIdea = useCallback(
    async (irgatId: string, title: string, prompt: string) => {
      const chat = await createChildChat(irgatId, title);
      await onOpenIrgat(irgatId, chat.id);
      await submitSessionRef.current(chat.id, prompt, []);
      return chat.id;
    },
    [createChildChat, onOpenIrgat, submitSessionRef],
  );

  /** Feed → Irgat: reuses the same Irgat child-chat launcher. */
  const onFeedAskIrgat = useCallback(
    async (irgatId: string, title: string, prompt: string) => {
      await onResearchIdea(irgatId, title, prompt);
    },
    [onResearchIdea],
  );

  return {
    onSendToCardSession,
    onAskMainIrgat,
    onRunCardWithIrgat,
    onResearchIdea,
    onFeedAskIrgat,
  };
}
