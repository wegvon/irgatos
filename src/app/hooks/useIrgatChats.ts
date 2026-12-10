import { ask } from "@tauri-apps/plugin-dialog";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  findIrgat,
  irgatActiveSessionIds,
  irgatSessionIds as allIrgatSessionIds,
  irgatState,
  listIrgats,
  updateIrgat,
  type Irgat,
  type IrgatState,
} from "../../features/irgats/model/irgat";
import {
  createIrgatChildSession,
  deleteIrgatChildSession,
} from "../../features/irgats/model/irgatWorkspace";
import {
  forgetIrgatStoredSession,
  rememberIrgatStoredTitle,
  replaceIrgatStoredSessions,
  storedIrgatSessionTitle,
} from "../../features/irgats/model/irgatStoredTitles";
import {
  listRecentSessions,
  upsertSession,
} from "../../features/sessions/data/sessionStore";
import {
  sessionDisplayTitle,
  sessionNeedsInput,
  type Session,
} from "../../features/sessions/model/session";
import type { RailAlertCounts } from "../shell/RailAlert";

/** Each Irgat's rail status and badge, from the chats it has open. */
export function irgatRailSummary(
  roster: readonly Irgat[],
  sessions: readonly Session[],
  replyCounts: ReadonlyMap<string, number>,
  unseenFinishedIds: ReadonlySet<string>,
  irgatViewId: string | null,
) {
  const states = new Map<string, IrgatState>();
  const alerts = new Map<string, RailAlertCounts>();
  for (const irgat of roster) {
    // Archived chats have no row on the rail, so they raise no badge.
    const chats = sessions.filter((entry) =>
      irgatActiveSessionIds(irgat).includes(entry.id),
    );
    const session =
      chats.find((entry) => irgatState(entry).status === "needs-you") ??
      chats.find((entry) => entry.busy) ??
      chats[0];
    if (session) states.set(irgat.id, irgatState(session));
    // Chats, not replies: one busy chat must not read as thousands.
    // Only the chat on screen is read; its siblings still count.
    let needsYou = 0;
    let unread = 0;
    for (const chat of chats) {
      if (sessionNeedsInput(chat)) needsYou += 1;
      else if (
        chat.id !== irgatViewId &&
        ((replyCounts.get(chat.id) ?? 0) > 0 || unseenFinishedIds.has(chat.id))
      )
        unread += 1;
    }
    if (needsYou || unread) alerts.set(irgat.id, { needsYou, unread });
  }
  return { states, alerts };
}

type Options = {
  irgatRoster: readonly Irgat[];
  sessions: Session[];
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  replyCounts: ReadonlyMap<string, number>;
  unseenFinishedIds: ReadonlySet<string>;
  irgatViewId: string | null;
  irgatViewIdRef: RefObject<string | null>;
  ensureOpenSession: (sessionId: string) => Promise<Session | null>;
  onOpenIrgat: (irgatId: string, childId?: string) => Promise<unknown>;
  onOpenBeside: (sessionId: string) => unknown;
  onRemoveHistorySession: (
    sessionId: string,
    mode: "archive" | "delete",
    skipDeleteConfirm?: boolean,
  ) => Promise<boolean>;
  onArchiveHistorySession: (
    sessionId: string,
    archived: boolean,
  ) => Promise<boolean>;
};

/** An Irgat's chats on the rail: stored titles, badges, new, delete, archive. */
export function useIrgatChats({
  irgatRoster,
  sessions,
  sessionsRef,
  setSessions,
  replyCounts,
  unseenFinishedIds,
  irgatViewId,
  irgatViewIdRef,
  ensureOpenSession,
  onOpenIrgat,
  onOpenBeside,
  onRemoveHistorySession,
  onArchiveHistorySession,
}: Options) {
  const irgatStoredTitlesRef = useRef<ReadonlyMap<string, string>>(new Map());
  // Irgat chats load only when opened: their stored titles keep the rail and
  // the next "Chat N" number in step with what is saved.
  const [irgatStoredTitles, setIrgatStoredTitles] = useState<
    ReadonlyMap<string, string>
  >(() => new Map());
  irgatStoredTitlesRef.current = irgatStoredTitles;
  // Refetched when the set of chats changes, not on every roster edit.
  const irgatChatKey = irgatRoster
    .map(
      (irgat) =>
        `${allIrgatSessionIds(irgat).join(",")}|${(irgat.archivedChildSessionIds ?? []).join(",")}`,
    )
    .join(";");
  useEffect(() => {
    const roster = listIrgats();
    const ids = new Set(roster.flatMap(allIrgatSessionIds));
    const archived = roster.flatMap(
      (irgat) => irgat.archivedChildSessionIds ?? [],
    );
    if (!ids.size) return;
    let live = true;
    void Promise.all([
      listRecentSessions(500),
      // Archived chats are only found by id.
      ...archived.map((id) => listRecentSessions(1, id)),
    ])
      .then((lists) => {
        if (!live) return;
        // Shared, so the phone, forks and sibling threads see them too.
        setIrgatStoredTitles(
          replaceIrgatStoredSessions(
            lists
              .flat()
              .filter((row) => ids.has(row.id))
              .map((row) => ({
                id: row.id,
                title: sessionDisplayTitle(row.title, row.harness),
                updatedAt: row.updatedAt,
              })),
          ),
        );
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [irgatChatKey]);
  const onCreateIrgatChat = useCallback(
    async (irgatId: string, beside = false) => {
      if (!findIrgat(irgatId)?.sessionId) await onOpenIrgat(irgatId);
      const irgat = findIrgat(irgatId);
      if (!irgat?.sessionId) return;
      const parent = await ensureOpenSession(irgat.sessionId);
      if (!parent) return;
      const child = createIrgatChildSession(
        irgatId,
        parent,
        (id) =>
          sessionsRef.current.find((entry) => entry.id === id)?.title ??
          irgatStoredTitlesRef.current.get(id) ??
          storedIrgatSessionTitle(id),
      );
      sessionsRef.current = [...sessionsRef.current, child];
      setSessions(sessionsRef.current);
      try {
        await upsertSession(child);
      } catch (error) {
        updateIrgat(irgatId, (current) => ({
          ...current,
          childSessionIds: current.childSessionIds?.filter(
            (id) => id !== child.id,
          ),
        }));
        sessionsRef.current = sessionsRef.current.filter(
          (session) => session.id !== child.id,
        );
        setSessions(sessionsRef.current);
        throw error;
      }
      rememberIrgatStoredTitle(child.id, child.title, Date.now());
      if (beside) await onOpenBeside(child.id);
      else await onOpenIrgat(irgatId, child.id);
    },
    [ensureOpenSession, onOpenBeside, onOpenIrgat, sessionsRef, setSessions],
  );
  const onDeleteIrgatChat = useCallback(
    async (irgatId: string, sessionId: string) => {
      const irgat = findIrgat(irgatId);
      if (
        !irgat?.childSessionIds?.includes(sessionId) &&
        !irgat?.archivedChildSessionIds?.includes(sessionId)
      )
        return;
      const session = sessionsRef.current.find(
        (entry) => entry.id === sessionId,
      );
      const confirmed = await ask(
        `Delete ${session?.title || "this chat"}? Only this conversation will be deleted. The Irgat, its memory and other chats stay. This can’t be undone.`,
        { title: "Delete chat", kind: "warning" },
      );
      if (!confirmed) return;
      const removed = await deleteIrgatChildSession(irgatId, sessionId, () =>
        onRemoveHistorySession(sessionId, "delete", true),
      );
      if (removed) forgetIrgatStoredSession(sessionId);
      if (removed && irgatViewIdRef.current === sessionId)
        await onOpenIrgat(irgatId);
    },
    [irgatViewIdRef, onOpenIrgat, onRemoveHistorySession, sessionsRef],
  );
  /**
   * Archives a finished child chat (off its rail list, still the Irgat's) or
   * brings it back. The main chat is never archived.
   */
  const onArchiveIrgatChat = useCallback(
    async (irgatId: string, sessionId: string, archived: boolean) => {
      // The roster follows the store (see removeHistorySession and
      // onArchiveHistorySession); here only the open view moves on.
      if (!(await onArchiveHistorySession(sessionId, archived))) return;
      if (archived && irgatViewIdRef.current === sessionId)
        await onOpenIrgat(irgatId);
    },
    [irgatViewIdRef, onArchiveHistorySession, onOpenIrgat],
  );
  const irgatRailState = useMemo(
    () =>
      irgatRailSummary(
        irgatRoster,
        sessions,
        replyCounts,
        unseenFinishedIds,
        irgatViewId,
      ),
    [irgatRoster, sessions, replyCounts, unseenFinishedIds, irgatViewId],
  );

  return {
    irgatStoredTitles,
    irgatRailState,
    onCreateIrgatChat,
    onDeleteIrgatChat,
    onArchiveIrgatChat,
  };
}
