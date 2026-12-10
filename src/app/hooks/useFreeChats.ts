import { ask } from "@tauri-apps/plugin-dialog";
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  freeChatBadge,
  freeChatRows,
  isFreeChatSession,
  newFreeChatSession,
  resolveFreeChatDir,
  saveFreeChatView,
} from "../../features/freechat/model/freeChat";
import {
  listSessionsByProject,
  type SessionSummary,
} from "../../features/sessions/data/sessionStore";
import { getComposerDraft } from "../../features/sessions/model/draftCache";
import type {
  RuntimeMode,
  Session,
} from "../../features/sessions/model/session";
import {
  chatDockItem,
  undockSurfaceNow,
  type DockItem,
} from "../../features/workspace/model/surfaceDock";

type Options = {
  chatViewOpen: boolean;
  freeChatId: string | undefined;
  setFreeChatId: Dispatch<SetStateAction<string | undefined>>;
  freeChatIdRef: RefObject<string | undefined>;
  dockedSurfaces: ReadonlySet<DockItem>;
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  promptableSessions: readonly Session[];
  unseenFinishedIds: ReadonlySet<string>;
  runtimeMode: RuntimeMode | undefined;
  ensureOpenSession: (sessionId: string) => Promise<Session | null>;
  openFreeChat: (id?: string) => void;
  onOpenBeside: (sessionId: string) => unknown;
  onRenameHistorySession: (
    sessionId: string,
    title: string,
  ) => Promise<unknown>;
  onPinHistorySession: (sessionId: string, pinned: boolean) => Promise<unknown>;
  onRemoveHistorySession: (
    sessionId: string,
    mode: "archive" | "delete",
    skipDeleteConfirm?: boolean,
  ) => Promise<boolean>;
  onSessionBoard: (sessionId: string) => Promise<unknown>;
};

/** The Chat page's stored chats: listing, reopening, new, rename, pin, delete. */
export function useFreeChats({
  chatViewOpen,
  freeChatId,
  setFreeChatId,
  freeChatIdRef,
  dockedSurfaces,
  sessionsRef,
  setSessions,
  promptableSessions,
  unseenFinishedIds,
  runtimeMode,
  ensureOpenSession,
  openFreeChat,
  onOpenBeside,
  onRenameHistorySession,
  onPinHistorySession,
  onRemoveHistorySession,
  onSessionBoard,
}: Options) {
  const [freeChatDir, setFreeChatDir] = useState<string | null>(null);
  const [freeChatHistory, setFreeChatHistory] = useState<SessionSummary[]>([]);
  const [freeChatLoad, setFreeChatLoad] = useState<{
    loading: boolean;
    error: string | null;
  }>({ loading: true, error: null });
  const refreshFreeChats = useCallback(async () => {
    setFreeChatLoad((current) => ({ ...current, loading: true }));
    try {
      const dir = await resolveFreeChatDir();
      setFreeChatDir(dir);
      setFreeChatHistory(await listSessionsByProject(dir));
      setFreeChatLoad({ loading: false, error: null });
    } catch (error) {
      console.warn("Could not load chats", error);
      setFreeChatLoad({ loading: false, error: "Couldn’t load your chats." });
    }
  }, []);
  useEffect(() => {
    void refreshFreeChats();
  }, [chatViewOpen, refreshFreeChats]);
  useEffect(() => {
    saveFreeChatView({
      open: chatViewOpen,
      ...(freeChatId ? { activeId: freeChatId } : {}),
    });
  }, [chatViewOpen, freeChatId]);
  // Reopen the chat that was in front before a restart; a blank one was
  // never saved, so it is simply forgotten.
  useEffect(() => {
    if ((!chatViewOpen && !dockedSurfaces.has("chat")) || !freeChatId) return;
    if (sessionsRef.current.some((session) => session.id === freeChatId))
      return;
    const id = freeChatId;
    void ensureOpenSession(id).then((session) => {
      if (!session && freeChatIdRef.current === id) setFreeChatId(undefined);
    });
  }, [
    chatViewOpen,
    dockedSurfaces,
    ensureOpenSession,
    freeChatId,
    freeChatIdRef,
    sessionsRef,
    setFreeChatId,
  ]);
  const freeChatList = useMemo(
    () =>
      freeChatRows({
        stored: freeChatHistory,
        live: promptableSessions,
        unseen: unseenFinishedIds,
      }),
    [freeChatHistory, promptableSessions, unseenFinishedIds],
  );
  const freeChatIndicator = useMemo(
    () => freeChatBadge(freeChatList),
    [freeChatList],
  );

  /** Opens a fresh chat on the Chat page, or `beside` the one open there. */
  const onNewChat = useCallback(
    async (beside = false) => {
      const show = (id: string) =>
        beside ? void onOpenBeside(id) : openFreeChat(id);
      // A blank chat is reused rather than piling up empty ones. One holding
      // a typed draft or a board card's prompt is not blank. Beside, the blank
      // chat already open on the left does not count.
      const blank = sessionsRef.current.find(
        (session) =>
          isFreeChatSession(session) &&
          !session.ephemeral &&
          !session.busy &&
          session.blocks.length === 0 &&
          !session.composerSeed &&
          !getComposerDraft(session.id)?.trim() &&
          !(beside && session.id === freeChatIdRef.current),
      );
      if (blank) {
        show(blank.id);
        return;
      }
      const dir = await resolveFreeChatDir().catch((error) => {
        console.warn("Could not create the chat folder", error);
        return null;
      });
      if (!dir) {
        setFreeChatLoad({
          loading: false,
          error: "Couldn’t create the private folder chats run in.",
        });
        openFreeChat();
        return;
      }
      setFreeChatDir(dir);
      const session = newFreeChatSession(dir, runtimeMode);
      const next = [...sessionsRef.current, session];
      sessionsRef.current = next;
      setSessions(next);
      show(session.id);
    },
    [
      freeChatIdRef,
      onOpenBeside,
      openFreeChat,
      runtimeMode,
      sessionsRef,
      setSessions,
    ],
  );

  const onRenameFreeChat = useCallback(
    async (id: string, title: string) => {
      await onRenameHistorySession(id, title);
      void refreshFreeChats();
    },
    [onRenameHistorySession, refreshFreeChats],
  );
  const onPinFreeChat = useCallback(
    async (id: string, pinned: boolean) => {
      await onPinHistorySession(id, pinned);
      void refreshFreeChats();
    },
    [onPinHistorySession, refreshFreeChats],
  );
  const onDeleteFreeChat = useCallback(
    async (id: string) => {
      const confirmed = await ask("Delete this chat? This can’t be undone.", {
        title: "Irgatos",
        kind: "warning",
      });
      if (!confirmed) return;
      const removed = await onRemoveHistorySession(id, "delete", true);
      if (!removed) return;
      undockSurfaceNow(chatDockItem(id));
      if (freeChatIdRef.current === id) setFreeChatId(undefined);
      void refreshFreeChats();
    },
    [freeChatIdRef, onRemoveHistorySession, refreshFreeChats, setFreeChatId],
  );
  const onFreeChatBoard = useCallback(
    async (id: string) => {
      if (!(await ensureOpenSession(id))) return;
      await onSessionBoard(id);
    },
    [ensureOpenSession, onSessionBoard],
  );

  return {
    freeChatDir,
    freeChatLoad,
    refreshFreeChats,
    freeChatList,
    freeChatIndicator,
    onNewChat,
    onRenameFreeChat,
    onPinFreeChat,
    onDeleteFreeChat,
    onFreeChatBoard,
  };
}
