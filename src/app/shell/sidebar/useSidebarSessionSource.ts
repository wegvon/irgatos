import { useMemo } from "react";
import type { LinkedWorkItem } from "../../../features/sessions/model/session";
import type { SessionSummary } from "../../../features/sessions/data/sessionStore";
import type { PaneEdge } from "../../../features/workspace/model/layout";
import { isRemoteProjectPath } from "../../../features/projects/model/recents";
import {
  refreshRemoteProjectSessions,
  remotePendingWorktree,
  remoteRequest,
  remoteSessionFor,
  useRemoteProjectSessions,
} from "../../../features/connections/model/connections";
import {
  parseRemotePath,
  remotePath,
  remoteProjectFor,
} from "../../../features/connections/model/remoteProjects";

/** Session actions the sidebar offers; a remote project routes them to its host. */
export type SidebarSessionHandlers = {
  onSelectSession: (sessionId: string) => void;
  onPrefetchSession?: (sessionId: string) => void;
  onPlaceSessionOnPane?: (sessionId: string, targetId: string, edge: PaneEdge) => void;
  onRenameSession?: (sessionId: string, title: string) => void;
  onArchiveSession?: (sessionId: string, archived: boolean) => void;
  onArchiveSessions?: (sessionIds: readonly string[], archived: boolean) => void;
  onPinSession?: (sessionId: string, pinned: boolean) => void;
  onPinSessions?: (sessionIds: readonly string[], pinned: boolean) => void;
  onDeleteSession?: (sessionId: string) => void;
  onDeleteSessions?: (sessionIds: readonly string[]) => void;
  onSetSessionLinkedWorkItem?: (sessionId: string, item: LinkedWorkItem | undefined) => void;
};

/**
 * Picks the sessions, status sets, handlers and git root the sidebar lists:
 * the local ones, or the host's for a project on a connected machine.
 */
export function useSidebarSessionSource({
  cwd,
  gitCwd,
  sessions,
  activeSessionId,
  busySessionIds,
  approvalSessionIds,
  local,
  onSelectRemoteSession,
  onRemoteSessionDeleted,
}: {
  cwd: string;
  gitCwd?: string;
  sessions: SessionSummary[];
  activeSessionId?: string;
  busySessionIds: Set<string>;
  approvalSessionIds: Set<string>;
  local: SidebarSessionHandlers;
  onSelectRemoteSession?: (project: string, sessionId: string) => void;
  onRemoteSessionDeleted?: (sessionId: string) => void;
}) {
  const remoteProject = isRemoteProjectPath(cwd);
  const remote = useRemoteProjectSessions(cwd, remoteProject);
  const hostProject = remoteProject ? remoteProjectFor(cwd) : undefined;
  const remoteChange = async (
    sessionId: string,
    patch: { title?: string; archived?: boolean; pinned?: boolean; linkedWorkItem?: LinkedWorkItem | null;
    },
  ) => {
    if (!remote.machine || !hostProject) {
      window.alert("Connect this project's machine to change its sessions.");
      return;
    }
    try {
      await remoteRequest(remote.machine.id, "sessions.update", {
        projectId: hostProject.projectId,
        sessionId,
        ...patch,
      });
      refreshRemoteProjectSessions();
    } catch (error) {
      window.alert(`Could not update this session.\n\n${String(error)}`);
    }
  };
  const remoteDelete = async (sessionIds: readonly string[]) => {
    if (sessionIds.length === 0) return;
    if (!remote.machine || !hostProject) {
      window.alert("Connect this project's machine to delete its sessions.");
      return;
    }
    if (!window.confirm(
      `Delete ${sessionIds.length === 1 ? "this conversation" : `${sessionIds.length} conversations`}? This can’t be undone.`,
    )) return;
    try {
      for (const sessionId of sessionIds) {
        await remoteRequest(remote.machine.id, "sessions.delete", {
          projectId: hostProject.projectId,
          sessionId,
        });
        onRemoteSessionDeleted?.(sessionId);
      }
      refreshRemoteProjectSessions();
    } catch (error) {
      window.alert(`Could not delete this session.\n\n${String(error)}`);
      refreshRemoteProjectSessions();
    }
  };
  const handlers: SidebarSessionHandlers = remoteProject
    ? {
        onSelectSession: (sessionId) => onSelectRemoteSession?.(cwd, sessionId),
        onPrefetchSession: undefined,
        onPlaceSessionOnPane: undefined,
        onRenameSession: (sessionId, title) => { void remoteChange(sessionId, { title }); },
        onArchiveSession: (sessionId, archived) => { void remoteChange(sessionId, { archived }); },
        onArchiveSessions: (sessionIds, archived) => {
          void Promise.all(sessionIds.map((id) => remoteChange(id, { archived })));
        },
        onPinSession: (sessionId, pinned) => { void remoteChange(sessionId, { pinned }); },
        onPinSessions: (sessionIds, pinned) => {
          void Promise.all(sessionIds.map((id) => remoteChange(id, { pinned })));
        },
        onDeleteSession: (sessionId) => { void remoteDelete([sessionId]); },
        onDeleteSessions: (sessionIds) => { void remoteDelete(sessionIds); },
        onSetSessionLinkedWorkItem: (sessionId, item) => {
          void remoteChange(sessionId, { linkedWorkItem: item ?? null });
        },
      }
    : local;
  const activeRemoteId = activeSessionId
    ? remoteSessionFor(activeSessionId)
    : undefined;
  const activeListedSessionId = remoteProject ? activeRemoteId : activeSessionId;
  const listedBusySessionIds = remoteProject
    ? new Set(remote.sessions.filter((session) => session.status === "running" && !session.needsInput).map((session) => session.id))
    : busySessionIds;
  const listedApprovalSessionIds = remoteProject
    ? new Set(remote.sessions.filter((session) => session.needsInput).map((session) => session.id))
    : approvalSessionIds;
  const projectSessions: SessionSummary[] = useMemo(() => remoteProject
    ? remote.sessions.map((session) => ({
        id: session.id,
        cwd,
        harness: session.harness,
        model: session.model ?? "",
        runtimeMode: session.runtimeMode ?? "supervised",
        providerSessionId: session.providerSessionId ?? undefined,
        title: session.title,
        createdAt: session.createdAt ?? session.updatedAt,
        updatedAt: session.updatedAt,
        archived: session.archived,
        pinned: session.pinned,
        linkedWorkItem: session.linkedWorkItem,
        draft: session.draft,
        repo: session.repo,
        branch: session.branch,
        worktreeCwd: session.worktreeCwd,
      }))
    : sessions, [remoteProject, remote.sessions, sessions, cwd]);
  const remoteExecutionCwd =
    remote.sessions.find((session) => session.id === activeRemoteId)?.cwd ??
    (activeSessionId ? remotePendingWorktree(activeSessionId) : undefined) ??
    (remoteProject && gitCwd && gitCwd !== cwd
      ? (parseRemotePath(gitCwd)?.hostPath ?? gitCwd)
      : undefined) ??
    undefined;
  const gitRoot =
    remoteProject && hostProject
      ? remotePath(hostProject.environmentId, remoteExecutionCwd ?? hostProject.cwd)
      : gitCwd || cwd;
  return {
    remoteProject,
    remote,
    handlers,
    activeListedSessionId,
    listedBusySessionIds,
    listedApprovalSessionIds,
    projectSessions,
    gitRoot,
  };
}
