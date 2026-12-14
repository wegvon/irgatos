import { invoke } from "@tauri-apps/api/core";
import type { DeployTarget } from "./deployRequest";

/** Per-project deploy & sync settings, kept on this Mac in `deploy-configs.json`. */
export type DeployConfig = {
  autoSync: boolean;
  prodCommand: string;
  stagingCommand?: string | null;
  statusCommand?: string | null;
};

/** Auto-sync is opt-in: nothing is pushed or pulled until the user turns it on. */
export const DEFAULT_DEPLOY_CONFIG: DeployConfig = { autoSync: false, prodCommand: "" };

export const loadDeployConfig = (localPath: string) =>
  invoke<DeployConfig>("remote_deploy_config_get", { localPath });

/** Remote project key → whether its linked Mac repo has auto-sync on, as
 * last looked up; lets a turn skip sync work without a round trip. */
export const autoSyncCache = new Map<string, { autoSync: boolean; at: number }>();

export const saveDeployConfig = (localPath: string, config: DeployConfig) => {
  autoSyncCache.clear();
  return invoke<void>("remote_deploy_config_set", {
    localPath,
    config: {
      autoSync: config.autoSync,
      prodCommand: config.prodCommand.trim(),
      stagingCommand: config.stagingCommand?.trim() || null,
      statusCommand: config.statusCommand?.trim() || null,
    },
  });
};

/** The saved command for a target, if any (shown on approval cards). */
export function deployCommand(config: DeployConfig, target: DeployTarget): string | undefined {
  const command =
    target === "prod"
      ? config.prodCommand
      : target === "staging"
        ? config.stagingCommand
        : config.statusCommand;
  return command?.trim() || undefined;
}

export const hasDeployCommand = (config: DeployConfig) =>
  !!deployCommand(config, "prod") || !!deployCommand(config, "staging");

export type LocalSyncOutcome = "up_to_date" | "updated" | "dirty" | "other_branch" | "diverged";
export type LocalSync = {
  outcome: LocalSyncOutcome;
  branch: string | null;
  head: string | null;
  behind: number;
  /** Mac commits on no remote branch; sync never pushes them itself. */
  ahead: number;
};

export const syncLocalRepo = (localPath: string, branch?: string | null) =>
  invoke<LocalSync>("remote_sync_local_repo", { localPath, branch: branch ?? null });

export const resolveLocalLink = (remoteKey: string, remoteUrl: string | null, candidates: string[]) =>
  invoke<string | null>("remote_deploy_link", { remoteKey, remoteUrl, candidates });

export const saveLocalLink = (remoteKey: string, localPath: string) =>
  invoke<void>("remote_deploy_link_save", { remoteKey, localPath });

export type DeployOutcome = {
  status: "succeeded" | "failed";
  exitCode: number | null;
  urls: string[];
  output: string;
  ranIn: "repo" | "worktree";
  command: string;
};

/** Runs the command saved for `target`; the caller never supplies one. */
export const runDeployOnMac = (args: {
  runId: string;
  localPath: string;
  target: DeployTarget;
  branch: string | null;
  commit: string | null;
}) => invoke<DeployOutcome>("remote_deploy_run", args);

export const cancelDeployOnMac = (runId: string) =>
  invoke<boolean>("remote_deploy_cancel", { runId });
