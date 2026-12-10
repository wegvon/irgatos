import {
  useCallback,
  useEffect,
  useMemo,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { FreeChatRow } from "../../features/freechat/model/freeChat";
import {
  findIrgat,
  irgatLook,
  type Irgat,
} from "../../features/irgats/model/irgat";
import { ensureIrgatSession } from "../../features/irgats/model/irgatWorkspace";
import {
  newDefaultSession,
  type Session,
} from "../../features/sessions/model/session";
import {
  chatDockItem,
  dockedChatId,
  dockedIrgatId,
  dockedProjectPath,
  irgatDockItem,
  undockSurfaceNow,
  type DockItem,
} from "../../features/workspace/model/surfaceDock";
import { defaultDockLabel } from "../../features/workspace/ui/SurfaceDocks";
import { homeDir } from "../../platform/tauri/fs";
import { projectName } from "../../shared/lib/paths";

type Options = {
  dockedSurfaces: ReadonlySet<DockItem>;
  sessions: Session[];
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  ensureOpenSession: (sessionId: string) => Promise<Session | null>;
  /** Changes whenever the Irgat roster does. */
  irgatsSnap: string;
  irgatRoster: readonly Irgat[];
  freeChatList: readonly FreeChatRow[];
};

/** Chats and Irgats pinned in panels of their own: loading and labels. */
export function useDockedPanels({
  dockedSurfaces,
  sessions,
  sessionsRef,
  setSessions,
  ensureOpenSession,
  irgatsSnap,
  irgatRoster,
  freeChatList,
}: Options) {
  // Chats pinned in panels of their own: load each one, and let a panel
  // whose chat no longer exists go.
  const dockedChatIds = useMemo(
    () =>
      [...dockedSurfaces].map(dockedChatId).filter((id): id is string => !!id),
    [dockedSurfaces],
  );
  useEffect(() => {
    for (const id of dockedChatIds) {
      if (sessionsRef.current.some((session) => session.id === id)) continue;
      void ensureOpenSession(id).then((session) => {
        if (!session) undockSurfaceNow(chatDockItem(id));
      });
    }
  }, [dockedChatIds, ensureOpenSession, sessionsRef]);
  // Irgats pinned in panels: load each one's main chat (making it, as
  // opening the Irgat would); a panel whose Irgat is gone goes too.
  const dockedIrgatIds = useMemo(
    () =>
      [...dockedSurfaces].map(dockedIrgatId).filter((id): id is string => !!id),
    [dockedSurfaces],
  );
  useEffect(() => {
    for (const irgatId of dockedIrgatIds) {
      const sessionId = findIrgat(irgatId)?.sessionId;
      if (
        sessionId &&
        sessionsRef.current.some((session) => session.id === sessionId)
      )
        continue;
      void ensureIrgatSession(irgatId, {
        home: homeDir,
        load: ensureOpenSession,
        create: (path) => newDefaultSession(path),
        add: (created) => {
          sessionsRef.current = [...sessionsRef.current, created];
          setSessions(sessionsRef.current);
        },
      }).then((session) => {
        if (!session && !findIrgat(irgatId))
          undockSurfaceNow(irgatDockItem(irgatId));
      });
    }
  }, [dockedIrgatIds, ensureOpenSession, irgatsSnap, sessionsRef, setSessions]);
  const dockedChatLabel = useCallback(
    (item: DockItem) => {
      const irgatId = dockedIrgatId(item);
      if (irgatId) {
        const irgat = irgatRoster.find((entry) => entry.id === irgatId);
        return irgat ? irgatLook(irgat).name : "Irgat";
      }
      const projectPath = dockedProjectPath(item);
      if (projectPath) return projectName(projectPath);
      const chatId = dockedChatId(item);
      if (!chatId) return defaultDockLabel(item);
      return (
        freeChatList.find((row) => row.id === chatId)?.title ||
        sessions.find((session) => session.id === chatId)?.title ||
        "Chat"
      );
    },
    [freeChatList, sessions, irgatRoster],
  );

  return dockedChatLabel;
}
