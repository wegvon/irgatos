import { useEffect, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { SessionSummary } from "../../../features/sessions/data/sessionStore";
import {
  pruneSessionFolders,
  saveSessionFolders,
  type SessionFolder,
} from "../../../features/sessions/model/sessionFolders";
import { remoteSessionFor } from "../../../features/connections/model/connections";

/**
 * Drops sessions that no longer exist from the project's folders, and swaps a
 * remote tab's shell id for its host session id once the host has it.
 */
export function useSessionFolderPrune({
  cwd,
  pending,
  status,
  remoteProject,
  remoteLoaded,
  projectSessions,
  openSessions,
  activeSessionId,
  activeListedSessionId,
  sessionFolders,
  setSessionFolders,
  pendingFolderSessionIds,
}: {
  cwd: string;
  pending: boolean;
  status: "idle" | "error";
  remoteProject: boolean;
  remoteLoaded: boolean;
  projectSessions: SessionSummary[];
  openSessions: readonly SessionSummary[];
  activeSessionId?: string;
  activeListedSessionId?: string;
  sessionFolders: SessionFolder[];
  setSessionFolders: Dispatch<SetStateAction<SessionFolder[]>>;
  /** New sessions filed into a folder before the listing knows them. */
  pendingFolderSessionIds: RefObject<Set<string>>;
}) {
  useEffect(() => {
    if (pending || status === "error") return;
    if (remoteProject && !remoteLoaded) return;
    const known = new Set(projectSessions.map((session) => session.id));
    const completedFolderSessions = new Map<string, string>();
    for (const session of remoteProject ? [] : openSessions) known.add(session.id);
    if (activeListedSessionId) known.add(activeListedSessionId);
    if (remoteProject && activeSessionId) known.add(activeSessionId);
    if (remoteProject) {
      for (const folder of sessionFolders) {
        for (const shellId of folder.sessionIds) {
          const hostId = remoteSessionFor(shellId);
          if (hostId && known.has(hostId)) completedFolderSessions.set(shellId, hostId);
        }
      }
    }
    for (const id of pendingFolderSessionIds.current) {
      known.add(id);
      const hostId = remoteProject ? remoteSessionFor(id) : undefined;
      if (hostId && known.has(hostId)) {
        completedFolderSessions.set(id, hostId);
        pendingFolderSessionIds.current.delete(id);
        continue;
      }
      if (
        projectSessions.some((session) => session.id === id) ||
        openSessions.some((session) => session.id === id)
      ) {
        pendingFolderSessionIds.current.delete(id);
      }
    }
    setSessionFolders((current) => {
      const migrated = completedFolderSessions.size
        ? current.map((folder) => ({
            ...folder,
            sessionIds: folder.sessionIds.map((id) => completedFolderSessions.get(id) ?? id),
          }))
        : current;
      const next = pruneSessionFolders(migrated, known);
      if (next === current) return current;
      saveSessionFolders(cwd, next);
      return next;
    });
  }, [activeListedSessionId, activeSessionId, cwd, openSessions, pending, pendingFolderSessionIds, projectSessions, remoteProject, remoteLoaded, sessionFolders, setSessionFolders, status]);
}
