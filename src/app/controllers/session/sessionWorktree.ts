import type { Dispatch, RefObject, SetStateAction } from "react";
import type { CiRepairRequest } from "../../../features/inbox/model/ciRepair";
import {
  forgetHarnessSession,
  stopStreaming,
  bindHarnessSession,
} from "../../../integrations/harness";
import {
  isPreparingHandoff,
  sessionChildHarnesses,
} from "../../../features/sessions/model/handoff";
import {
  notifyReviewChanged,
  flushSessionCheckpoint,
} from "../../../features/sessions/model/checkpoint";
import { isEqualOrInside, pathKey } from "../../../shared/lib/paths";
import {
  type Attachment,
  type Session,
  sessionWorkCwd,
  newDefaultSession,
} from "../../../features/sessions/model/session";
import {
  shouldPersistSession,
  upsertSession,
  type SessionSummary,
  flushSessionWrites,
} from "../../../features/sessions/data/sessionStore";
import {
  listWorktrees,
  worktreeSessionIds,
  detachSessionWorktree,
  removeWorktree,
} from "../../../features/source-control/model/worktrees";
import {
  type RecentProject,
  rememberProject,
  sameProjectPath,
} from "../../../features/projects/model/recents";
import { linkedWorkItemFromInboxItem } from "../../../features/sessions/model/sessionWorkItem";
import type { SidebarTabId } from "../../../features/settings/model/appearance";
import { bindResumedSessions } from "../../model/appLifecycle";
import type { InboxItem } from "../../../features/inbox/model/githubTasks";
import { trackCiRepair } from "../../../features/inbox/model/ciRepairTracking";
import type { SubmitOptions } from "./sessionHelpers";
import { SessionPersistence } from "./sessionPersistence";

export type RemoveSessionWorktreeContext = {
  removingWorktreePaths: RefObject<Set<string>>;
  switchingWorktrees: RefObject<Map<string, string>>;
  onCheckWorktreeRemoval: (
    cwd: string,
    path: string,
    force: boolean,
  ) => Promise<void>;
  sessionsRef: RefObject<Session[]>;
  removingSessionIds: RefObject<Set<string>>;
  persistence: RefObject<SessionPersistence>;
  invalidateLoadedSession: (sessionId: string) => void;
  stopSessionForRemoval: (sessionId: string) => Promise<Session | undefined>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  checkOpenWorktreeFiles: (path: string) => void;
  projectCwdRef: RefObject<string>;
  setProjectCwd: Dispatch<SetStateAction<string>>;
  setRecents: Dispatch<SetStateAction<RecentProject[]>>;
  setHistory: Dispatch<SetStateAction<SessionSummary[]>>;
  setStoredLinkedSessions: Dispatch<SetStateAction<SessionSummary[]>>;
};

export async function removeSessionWorktree(
  ctx: RemoveSessionWorktreeContext,
  cwd: string,
  path: string,
  force: boolean,
  keepSessions = false,
) {
  const {
    removingWorktreePaths,
    switchingWorktrees,
    onCheckWorktreeRemoval,
    sessionsRef,
    removingSessionIds,
    persistence,
    invalidateLoadedSession,
    stopSessionForRemoval,
    setSessions,
    checkOpenWorktreeFiles,
    projectCwdRef,
    setProjectCwd,
    setRecents,
    setHistory,
    setStoredLinkedSessions,
  } = ctx;
  if (removingWorktreePaths.current.has(path)) {
    throw new Error("This worktree is already being deleted.");
  }
  removingWorktreePaths.current.add(path);
  const lockedIds = new Set<string>();
  const forgottenIds = new Set<string>();
  try {
    if (
      [...switchingWorktrees.current.values()].some((target) =>
        isEqualOrInside(target, path),
      )
    ) {
      throw new Error(
        "A session is selecting this worktree. Try deleting it again once selection finishes.",
      );
    }
    await onCheckWorktreeRemoval(cwd, path, force);
    const listed = await listWorktrees(cwd);
    const tree = listed.worktrees.find(
      (entry) => pathKey(entry.path) === pathKey(path),
    );
    if (!tree) throw new Error("This worktree is no longer available.");
    const ids = worktreeSessionIds(tree, sessionsRef.current);
    if (!keepSessions && ids.length) {
      throw new Error("Move or delete the sessions using this worktree first.");
    }
    if (
      ids.some(
        (id) =>
          removingSessionIds.current.has(id) ||
          switchingWorktrees.current.has(id),
      )
    ) {
      throw new Error(
        "Wait for these sessions to finish changing before deleting the worktree.",
      );
    }
    for (const id of ids) {
      removingSessionIds.current.add(id);
      lockedIds.add(id);
      persistence.current.pending.delete(id);
      invalidateLoadedSession(id);
    }
    for (const id of ids) {
      await stopSessionForRemoval(id);
      const session = sessionsRef.current.find((entry) => entry.id === id);
      if (!session) continue;
      await flushSessionCheckpoint(id);
      forgottenIds.add(id);
      for (const harness of sessionChildHarnesses(session)) {
        await forgetHarnessSession(harness, id);
      }
      const latest = sessionsRef.current.find((entry) => entry.id === id);
      if (!latest) continue;
      const stopped = {
        ...stopStreaming(latest),
        busy: false,
        queueStatus: "paused" as const,
        pendingQuestion: undefined,
      };
      sessionsRef.current = sessionsRef.current.map((entry) =>
        entry.id === id ? stopped : entry,
      );
      setSessions(sessionsRef.current);
      if (shouldPersistSession(stopped)) await upsertSession(stopped);
    }
    await flushSessionWrites();
    checkOpenWorktreeFiles(path);
    const removed = await removeWorktree(cwd, path, force, keepSessions);
    const affected = new Set([...ids, ...removed.sessionIds]);
    if (isEqualOrInside(projectCwdRef.current, path)) {
      setProjectCwd(removed.projectCwd);
      setRecents(rememberProject(removed.projectCwd));
    }
    for (const id of affected) {
      invalidateLoadedSession(id);
      persistence.current.pending.delete(id);
      persistence.current.lastPersisted.delete(id);
    }
    sessionsRef.current = sessionsRef.current.map((session) =>
      affected.has(session.id)
        ? detachSessionWorktree(session, removed.projectCwd, path)
        : session,
    );
    setSessions(sessionsRef.current);
    const patchSummary = (entry: SessionSummary) =>
      affected.has(entry.id)
        ? detachSessionWorktree(entry, removed.projectCwd, path)
        : entry;
    setHistory((current) => current.map(patchSummary));
    setStoredLinkedSessions((current) => current.map(patchSummary));
    for (const id of affected) notifyReviewChanged(id);
  } catch (error) {
    // Removal may fail after idle agent processes were stopped. Rebind
    // their saved threads so the unchanged working copy can still resume.
    const kept = sessionsRef.current.filter(
      (session) => forgottenIds.has(session.id) && !session.worktreeRemoved,
    );
    bindResumedSessions(kept);
    for (const session of kept) {
      const pending = session.pendingSwitch;
      if (pending?.fromProviderSessionId) {
        bindHarnessSession(
          pending.from,
          session.id,
          pending.fromProviderSessionId,
          sessionWorkCwd(session),
          pending.fromProviderAccountId,
          session.blocks,
        );
      }
    }
    throw error;
  } finally {
    removingWorktreePaths.current.delete(path);
    for (const id of lockedIds) removingSessionIds.current.delete(id);
  }
}

export type RepairSessionChecksContext = {
  ensureOpenSession: (sessionId: string) => Promise<Session | null>;
  sessionDefaults: Pick<Session, "runtimeMode"> | undefined;
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  onSubmit: (
    sessionId: string,
    text: string,
    attachments?: Attachment[] | undefined,
    options?: SubmitOptions | undefined,
  ) => boolean;
  setInboxViewOpen: Dispatch<SetStateAction<boolean>>;
  setNotesViewOpen: Dispatch<SetStateAction<boolean>>;
  setSearchViewOpen: Dispatch<SetStateAction<boolean>>;
  setSidebarTab: (tab: SidebarTabId, project?: string) => void;
  onSelectHistorySession: (sessionId: string) => Promise<void>;
};

export async function repairSessionChecks(
  ctx: RepairSessionChecksContext,
  item: InboxItem,
  request: CiRepairRequest,
  sessionId?: string,
) {
  const {
    ensureOpenSession,
    sessionDefaults,
    sessionsRef,
    setSessions,
    onSubmit,
    setInboxViewOpen,
    setNotesViewOpen,
    setSearchViewOpen,
    setSidebarTab,
    onSelectHistorySession,
  } = ctx;
  const cwd = item.projectPath;
  if (!cwd) throw new Error("Choose a local project for this PR first.");
  let session = sessionId ? await ensureOpenSession(sessionId) : undefined;
  if (
    sessionId &&
    (!session ||
      session.inboxAsk ||
      session.orchestrationLeadId ||
      !sameProjectPath(session.cwd, cwd))
  ) {
    throw new Error("Choose a chat from this project.");
  }
  if (
    session &&
    (session.busy || session.pendingSwitch || isPreparingHandoff(session))
  ) {
    throw new Error(
      "This chat is busy. Choose another chat or start a new one.",
    );
  }
  if (!session) {
    session = {
      ...newDefaultSession(cwd, sessionDefaults?.runtimeMode),
      title: `Fix CI #${item.number}: ${item.title}`,
      linkedWorkItem: linkedWorkItemFromInboxItem(item) ?? undefined,
    };
    const next = [...sessionsRef.current, session];
    sessionsRef.current = next;
    setSessions(next);
  }
  const repairSessionId = session.id;
  trackCiRepair(cwd, request, repairSessionId, (settle) =>
    onSubmit(repairSessionId, request.text, [], {
      ciRepair: request,
      noteCard: undefined,
      handoffCard: undefined,
      onSettled: (outcome) => settle(outcome.status),
    }),
  );
  setInboxViewOpen(false);
  setNotesViewOpen(false);
  setSearchViewOpen(false);
  setSidebarTab("sessions", cwd);
  await onSelectHistorySession(session.id);
}
