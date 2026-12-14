import { useEffect, useState, type ReactNode } from "react";
import { CloudUpload, RefreshCw, Settings } from "../../../shared/ui/icons";
import { isRemoteProjectPath } from "../../projects/model/recents";
import type { TabGroupMenuExtraItem } from "../../workspace/ui/TabGroupMenu";
import { useRemoteMachines } from "../model/connections";
import { deployCommand, type DeployConfig } from "../model/deployConfig";
import { DEPLOY_TARGET_LABELS, DEPLOY_TARGETS, type DeployTarget } from "../model/deployRequest";
import { deployFromRemote } from "../model/remoteDeploy";
import { remoteProjectFor } from "../model/remoteProjects";
import {
  linkedConfig,
  notifyProjectSyncChanged,
  remoteGitStatus,
  syncRemoteProject,
} from "../model/remoteSync";
import { ProjectDeployDialog } from "./ProjectDeployDialog";
import { useToasts } from "./useToasts";

const PREFIX = "remote-sync:";
const SYNC = `${PREFIX}now`;
const CONFIG = `${PREFIX}config`;
const DEPLOY = `${PREFIX}deploy:`;

type Linked = { localPath?: string; config: DeployConfig };

const errorText = (reason: unknown) =>
  String(reason instanceof Error ? reason.message : reason).replace(/^Error: /, "");

/** The project menu's "Sync with Mac / remote", "Deploy on Mac" and
 * "Deploy & Sync…" items, with their result toasts and settings dialog. */
export function useRemoteSyncMenu(menuPath: string | undefined) {
  const remote = menuPath ? remoteProjectFor(menuPath) : undefined;
  const { machines } = useRemoteMachines(!!remote);
  const machine = remote && machines.find((entry) => entry.environmentId === remote.environmentId);
  const toasts = useToasts();
  const [dialogPath, setDialogPath] = useState<string>();
  const [linked, setLinked] = useState<{ key: string; value: Linked }>();

  // A remote project's Mac repo and its commands, looked up when its menu opens.
  const machineId = machine?.id;
  const remoteKey = remote?.key;
  useEffect(() => {
    if (!remote || !machineId) return;
    let alive = true;
    remoteGitStatus(machineId, remote.projectId)
      .then((status) => linkedConfig(remote, status.remoteUrl))
      .then(
        (value) => alive && setLinked({ key: remote.key, value }),
        () => undefined,
      );
    return () => {
      alive = false;
    };
    // `remote` is re-read from storage each render; its key identifies it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remoteKey, machineId]);

  const current = linked && linked.key === remoteKey ? linked.value : undefined;
  const targets = current
    ? DEPLOY_TARGETS.filter((target) => deployCommand(current.config, target))
    : [];

  const items: TabGroupMenuExtraItem[] = [];
  if (menuPath && !isRemoteProjectPath(menuPath))
    items.push({ id: CONFIG, label: "Deploy & Sync…", icon: Settings });
  if (remote) {
    items.push({
      id: SYNC,
      label: "Sync with Mac / remote",
      icon: RefreshCw,
      disabled: !machine,
      ...(machine ? {} : { description: "Machine not connected" }),
    });
    if (targets.length)
      items.push({
        id: `${PREFIX}deploy`,
        label: "Deploy on Mac",
        icon: CloudUpload,
        submenu: targets.map((target) => ({
          kind: "item" as const,
          id: `${DEPLOY}${target}`,
          label: DEPLOY_TARGET_LABELS[target],
          description: deployCommand(current!.config, target),
        })),
      });
    items.push({
      id: CONFIG,
      label: "Deploy & Sync…",
      icon: Settings,
      disabled: !current?.localPath,
      ...(current && !current.localPath ? { description: "No linked Mac repo" } : {}),
    });
  }

  /** Handles a picked menu action; false when it is not one of ours. */
  const pick = (action: string, path: string): boolean => {
    if (!action.startsWith(PREFIX)) return false;
    if (action === CONFIG) {
      const local = isRemoteProjectPath(path) ? current?.localPath : path;
      if (local) setDialogPath(local);
      return true;
    }
    const project = remoteProjectFor(path);
    if (!project || !machine) return true;
    if (action === SYNC) {
      const id = toasts.push(`${machine.name}: syncing…`);
      syncRemoteProject(machine.id, project).then(
        (summary) => toasts.update(id, `${machine.name}: ${summary?.text ?? "Nothing to sync."}`, summary?.tone ?? "done"),
        (reason: unknown) => toasts.update(id, `${machine.name}: ${errorText(reason)}`, "error"),
      );
      return true;
    }
    if (action.startsWith(DEPLOY)) {
      const target = action.slice(DEPLOY.length) as DeployTarget;
      const label = DEPLOY_TARGET_LABELS[target];
      const id = toasts.push(`${label}: syncing…`);
      deployFromRemote(machine.id, project, target, undefined, (progress) =>
        toasts.update(id, `${label}: ${progress.stage === "syncing" ? "syncing…" : "running on Mac…"}`, "running"),
      ).then(
        (outcome) =>
          toasts.update(
            id,
            `${label} ${outcome.status}${outcome.urls.length ? `\n${outcome.urls.join("\n")}` : ""}${
              outcome.status === "failed" ? `\n${outcome.output.slice(-400)}` : ""
            }`,
            outcome.status === "succeeded" ? "done" : "error",
          ),
        (reason: unknown) => toasts.update(id, `${label}: ${errorText(reason)}`, "error"),
      ).finally(notifyProjectSyncChanged);
    }
    return true;
  };

  const element: ReactNode = (
    <>
      {toasts.element}
      {dialogPath ? <ProjectDeployDialog localPath={dialogPath} onClose={() => setDialogPath(undefined)} /> : null}
    </>
  );

  return { items, pick, element, dialogOpen: dialogPath !== undefined };
}
