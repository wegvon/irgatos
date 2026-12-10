import { pathKey } from "../../../../shared/lib/paths";
import { CwdPicker } from "../../../projects/ui/CwdPicker";
import { BranchPicker } from "../../../source-control/ui/BranchPicker";
import { WorktreePicker } from "../../../source-control/ui/WorktreePicker";
import { WorktreePortBadge } from "../../../source-control/ui/WorktreePortBadge";
import {
  WorkspaceIdentity,
  WorkspacePicker,
} from "../../../workspace/ui/WorkspacePicker";
import { ContextMeter } from "../ContextMeter";
import type { ComposerProps } from "./types";

type TopBarProps = Pick<
  ComposerProps,
  | "branch"
  | "context"
  | "draftWorkspace"
  | "executionCwd"
  | "hideBranchPicker"
  | "hideProjectPicker"
  | "onBranchChange"
  | "onCompactContext"
  | "onCwdChange"
  | "onManageWorktrees"
  | "onNewTerminal"
  | "onWorkspaceModeChange"
  | "onWorktreeBaseChange"
  | "onWorktreeChange"
  | "recents"
  | "workspaceMode"
  | "worktreeRemoved"
> & {
  cwd: string;
  enabled: boolean;
  busy: boolean;
  remote: boolean;
  compactSupported: boolean;
  projectLogoPath?: string | null;
  resolvedWorktreeBase?: string;
  /** Hands focus back to the textarea when a picker closes. */
  onClose: () => void;
};

/** Project, workspace/branch pickers and the context meter above the field. */
export function ComposerTopBar({
  cwd,
  recents,
  projectLogoPath,
  enabled,
  busy,
  remote,
  hideProjectPicker,
  hideBranchPicker,
  draftWorkspace,
  executionCwd,
  workspaceMode,
  resolvedWorktreeBase,
  worktreeRemoved,
  branch,
  context,
  compactSupported,
  onCwdChange,
  onNewTerminal,
  onWorkspaceModeChange,
  onWorktreeBaseChange,
  onWorktreeChange,
  onManageWorktrees,
  onBranchChange,
  onCompactContext,
  onClose,
}: TopBarProps) {
  return (
    <div className="flex min-w-0 items-center gap-2.5 overflow-hidden px-3 pt-2.5">
      {!remote && !hideProjectPicker ? (
        <CwdPicker
          cwd={cwd}
          recents={recents ?? []}
          projectLogoPath={projectLogoPath}
          enabled={enabled}
          onCwdChange={onCwdChange}
          onNewTerminal={worktreeRemoved ? undefined : onNewTerminal}
          onClose={onClose}
        />
      ) : null}
      {hideBranchPicker ? null : draftWorkspace &&
        onWorkspaceModeChange &&
        onWorktreeBaseChange ? (
        <>
          <WorkspacePicker
            cwd={executionCwd}
            mode={workspaceMode ?? "current"}
            base={resolvedWorktreeBase}
            enabled={enabled && !busy}
            onModeChange={onWorkspaceModeChange}
            onBaseChange={onWorktreeBaseChange}
            onSelectWorktree={onWorktreeChange}
            onOpenSettings={onManageWorktrees}
            onClose={onClose}
          />
          {(workspaceMode ?? "current") === "current" ? (
            <BranchPicker
              cwd={executionCwd}
              branch={branch}
              enabled={enabled && !busy}
              onChange={onBranchChange}
              onClose={onClose}
            />
          ) : null}
        </>
      ) : worktreeRemoved && onWorktreeChange ? (
        <WorktreePicker
          cwd={cwd}
          executionCwd={executionCwd}
          enabled={enabled && !busy}
          onSelect={onWorktreeChange}
          worktreeRemoved={worktreeRemoved}
          onBranchChange={onBranchChange}
          onManage={onManageWorktrees}
          onClose={onClose}
        />
      ) : (
        <>
          {onWorktreeChange ? (
            <WorkspaceIdentity
              worktree={pathKey(cwd) !== pathKey(executionCwd)}
            />
          ) : null}
          <BranchPicker
            cwd={executionCwd}
            branch={branch}
            enabled={enabled && !busy}
            onChange={onBranchChange}
            onClose={onClose}
          />
          {!remote && pathKey(cwd) !== pathKey(executionCwd) ? (
            <WorktreePortBadge cwd={executionCwd} />
          ) : null}
        </>
      )}
      <div className="ml-auto flex shrink-0 items-center">
        <ContextMeter
          usage={context}
          onCompact={
            compactSupported && !worktreeRemoved ? onCompactContext : undefined
          }
          compactDisabled={busy}
        />
      </div>
    </div>
  );
}
