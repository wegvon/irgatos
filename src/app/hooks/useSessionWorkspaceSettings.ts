import { useCallback } from "react";
import { isBlankSession } from "../../features/projects/model/projectReturn";
import { notifyReviewChanged } from "../../features/sessions/model/checkpoint";
import {
  type Session,
  type WorkspaceMode,
} from "../../features/sessions/model/session";
import { type Worktree } from "../../features/source-control/model/worktrees";
import { forgetHarnessSession } from "../../integrations/harness";
import { notifyGitChanged } from "../../platform/tauri/fs";
import {
  changeSessionCwd,
  type ChangeSessionCwdContext,
  changeSessionWorktree,
  type ChangeSessionWorktreeContext,
} from "../controllers/workspaceLayoutController";

type Options = ChangeSessionCwdContext &
  ChangeSessionWorktreeContext & {
    persistSession: (session: Session | undefined) => void;
  };

/** A session's folder, branch, workspace mode and worktree. */
export function useSessionWorkspaceSettings({
  appendTab,
  invalidateLoadedSession,
  persistence,
  persistSession,
  projectOfTab,
  refreshHistory,
  removingSessionIds,
  removingWorktreePaths,
  sessionsRef,
  setActiveTabId,
  setComposerFocused,
  setProjectCwd,
  setRecents,
  setSessions,
  setTabs,
  switchingWorktrees,
  workspacePins,
}: Options) {
  const onCwdChange = useCallback(
    (sessionId: string, cwd: string) =>
      changeSessionCwd(
        {
          sessionsRef,
          setProjectCwd,
          setRecents,
          setSessions,
          appendTab,
          setActiveTabId,
          setComposerFocused,
          setTabs,
          projectOfTab,
        },
        sessionId,
        cwd,
      ),
    [
      appendTab,
      projectOfTab,
      sessionsRef,
      setActiveTabId,
      setComposerFocused,
      setProjectCwd,
      setRecents,
      setSessions,
      setTabs,
    ],
  );

  const onBranchChange = useCallback(
    (sessionId: string) => {
      notifyGitChanged();
      const current = sessionsRef.current.find((s) => s.id === sessionId);
      if (!current) return;
      void forgetHarnessSession(current.harness, sessionId);
      const next = {
        ...current,
        branch: undefined,
        providerSessionId: undefined,
        context: undefined,
      };
      sessionsRef.current = sessionsRef.current.map((s) =>
        s.id === sessionId ? next : s,
      );
      setSessions((prev) => prev.map((s) => (s.id === sessionId ? next : s)));
      persistSession(next);
      notifyReviewChanged(sessionId);
    },
    [persistSession, sessionsRef, setSessions],
  );

  const onWorkspaceModeChange = useCallback(
    (sessionId: string, mode: WorkspaceMode, base?: string) => {
      setSessions((prev) =>
        prev.map((session) => {
          if (
            session.id !== sessionId ||
            (!isBlankSession(session) &&
              !(session.workspaceMode && !session.worktreeCwd && !session.busy))
          ) {
            return session;
          }
          return mode === "worktree"
            ? base || session.worktreeBase
              ? {
                  ...session,
                  workspaceMode: "worktree",
                  worktreeBase: base || session.worktreeBase,
                }
              : session
            : {
                ...session,
                workspaceMode: undefined,
                worktreeBase: undefined,
              };
        }),
      );
    },
    [setSessions],
  );

  const onWorktreeBaseChange = useCallback(
    (sessionId: string, base: string) => {
      setSessions((prev) =>
        prev.map((session) =>
          session.id === sessionId &&
          (isBlankSession(session) ||
            (!!session.workspaceMode &&
              !session.worktreeCwd &&
              !session.busy)) &&
          session.workspaceMode === "worktree"
            ? { ...session, worktreeBase: base }
            : session,
        ),
      );
    },
    [setSessions],
  );

  const onWorktreeChange = useCallback(
    (
      sessionId: string,
      tree: Worktree,
      fromComposer = false,
      isCurrent: () => boolean = () => true,
    ) =>
      changeSessionWorktree(
        {
          sessionsRef,
          removingSessionIds,
          switchingWorktrees,
          removingWorktreePaths,
          persistence,
          workspacePins,
          setSessions,
          appendTab,
          setActiveTabId,
          setComposerFocused,
          invalidateLoadedSession,
          refreshHistory,
        },
        sessionId,
        tree,
        fromComposer,
        isCurrent,
      ),
    [
      appendTab,
      invalidateLoadedSession,
      persistence,
      refreshHistory,
      removingSessionIds,
      removingWorktreePaths,
      sessionsRef,
      setActiveTabId,
      setComposerFocused,
      setSessions,
      switchingWorktrees,
      workspacePins,
    ],
  );

  const onComposerWorktreeChange = useCallback(
    (sessionId: string, tree: Worktree) =>
      onWorktreeChange(sessionId, tree, true),
    [onWorktreeChange],
  );

  return {
    onBranchChange,
    onComposerWorktreeChange,
    onCwdChange,
    onWorkspaceModeChange,
    onWorktreeBaseChange,
    onWorktreeChange,
  };
}
