import { useEffect, useSyncExternalStore } from "react";
import { useProjectBranchesState } from "../../../source-control/hooks/useProjectBranches";
import {
  loadNewChatWorktree,
  subscribeNewChatWorktree,
} from "../../../settings/model/settings";
import type { WorkspaceMode } from "../../model/session";

/**
 * The branch a new chat's worktree starts from, and the Settings default that
 * starts new chats in their own worktree.
 */
export function useDraftWorkspace({
  executionCwd,
  draftWorkspace,
  active,
  branch,
  workspaceMode,
  worktreeBase,
  onWorkspaceModeChange,
  onWorktreeBaseChange,
}: {
  executionCwd: string;
  draftWorkspace: boolean;
  /** Loads the project's branches only while the draft can still change. */
  active: boolean;
  branch?: string;
  workspaceMode?: WorkspaceMode;
  worktreeBase?: string;
  onWorkspaceModeChange?: (mode: WorkspaceMode, base?: string) => void;
  onWorktreeBaseChange?: (base: string) => void;
}) {
  const { branches: draftBranches } = useProjectBranchesState(
    executionCwd,
    draftWorkspace && active,
  );
  const draftCurrentBranch = draftBranches?.current;
  const resolvedWorktreeBase =
    worktreeBase && worktreeBase !== "HEAD"
      ? worktreeBase
      : branch || draftCurrentBranch || worktreeBase || undefined;
  const newChatWorktree = useSyncExternalStore(
    subscribeNewChatWorktree,
    loadNewChatWorktree,
    () => false,
  );
  // A new chat starts in its own worktree when Settings says so. Waiting for
  // the project's branches keeps it to git projects; once a mode is chosen,
  // here or by the user, it is left alone.
  useEffect(() => {
    if (
      newChatWorktree &&
      draftWorkspace &&
      workspaceMode === undefined &&
      draftCurrentBranch
    )
      onWorkspaceModeChange?.("worktree", draftCurrentBranch);
  }, [
    draftCurrentBranch,
    draftWorkspace,
    newChatWorktree,
    onWorkspaceModeChange,
    workspaceMode,
  ]);
  useEffect(() => {
    if (
      draftWorkspace &&
      workspaceMode === "worktree" &&
      worktreeBase === "HEAD" &&
      draftCurrentBranch
    ) {
      onWorktreeBaseChange?.(draftCurrentBranch);
    }
  }, [
    draftCurrentBranch,
    draftWorkspace,
    onWorktreeBaseChange,
    workspaceMode,
    worktreeBase,
  ]);
  return resolvedWorktreeBase;
}
