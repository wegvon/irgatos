import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { addRailProject } from "../../projects/model/recents";
import { remoteRequest } from "./connections";
import { saveLocalLink } from "./deployConfig";
import type { HostDirectory, HostProject, RemoteMachine } from "./protocol";
import { rememberRemoteProject, remoteProjectsOn } from "./remoteProjects";
import { notifyProjectSyncChanged } from "./remoteSync";

/** What `remote_copy_inspect` finds in a local project (never file contents). */
export type ProjectCopyInspection = {
  name: string;
  isGit: boolean;
  originUrl: string | null;
  branch: string | null;
  envFiles: string[];
  /** More `.env` files exist than `envFiles` lists. */
  envFilesTruncated: boolean;
  /** Uncommitted or unpushed work a Git clone on the machine would not get. */
  unsyncedChanges: boolean;
};

export type RemoteCopyOutcome = "cloned" | "updated" | "uploaded" | "dirty";
export type RemoteCopyResult = {
  project: HostProject;
  outcome: RemoteCopyOutcome;
  message: string | null;
  via: "host" | "ssh";
};

export type RemoteCopyStage =
  | "preparing"
  | "cloning"
  | "updating"
  | "transferring"
  | "env"
  | "opening";

export const COPY_STAGE_LABELS: Record<RemoteCopyStage, string> = {
  preparing: "Preparing…",
  cloning: "Cloning…",
  updating: "Updating…",
  transferring: "Transferring…",
  env: "Copying .env files…",
  opening: "Opening…",
};

export const inspectProjectForCopy = (path: string) =>
  invoke<ProjectCopyInspection>("remote_copy_inspect", { path });

const parentOf = (path: string) =>
  path.replace(/\\/g, "/").replace(/\/+$/, "").replace(/\/[^/]*$/, "") || "/";

/** The folder most of a machine's known projects sit in, if any. */
export function parentFromProjects(cwds: readonly string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const cwd of cwds) {
    const parent = parentOf(cwd);
    if (parent !== "/") counts.set(parent, (counts.get(parent) ?? 0) + 1);
  }
  let best: string | undefined;
  for (const [parent, count] of counts)
    if (best === undefined || count > (counts.get(best) ?? 0)) best = parent;
  return best;
}

const defaults = new Map<string, Promise<string>>();

/** Where copies go on `machine` by default: next to its known projects, else
 * `~/Documents/GitHub` when it exists, else the home folder. */
export function defaultRemoteParentDir(machine: RemoteMachine): Promise<string> {
  const known = parentFromProjects(
    remoteProjectsOn(machine.environmentId).map((project) => project.cwd),
  );
  if (known) return Promise.resolve(known);
  const cached = defaults.get(machine.id);
  if (cached) return cached;
  const found = (async () => {
    const home = await remoteRequest<HostDirectory>(machine.id, "projects.browse", {});
    const github = `${home.path.replace(/\/+$/, "")}/Documents/GitHub`;
    return remoteRequest<HostDirectory>(machine.id, "projects.browse", { path: github }).then(
      () => github,
      () => home.path,
    );
  })();
  defaults.set(machine.id, found);
  found.catch(() => defaults.delete(machine.id));
  return found;
}

let copySequence = 0;

/** Copies a local project onto `machine`, adds it to the rail and returns
 * its rail key. `onStage` receives each step as the desktop reports it. */
export async function copyProjectToRemote({
  machine,
  path,
  parentDir,
  envFiles = [],
  onStage,
}: {
  machine: RemoteMachine;
  path: string;
  parentDir: string;
  envFiles?: string[];
  onStage?: (stage: RemoteCopyStage) => void;
}): Promise<{ result: RemoteCopyResult; key: string }> {
  const copyId = `copy-${Date.now()}-${++copySequence}`;
  const unlisten = await listen<{ copyId: string; stage: RemoteCopyStage }>(
    "irgat:remote-copy-progress",
    (event) => {
      if (event.payload.copyId === copyId) onStage?.(event.payload.stage);
    },
  );
  try {
    const result = await invoke<RemoteCopyResult>("remote_copy_project", {
      copyId,
      machineId: machine.id,
      path,
      parentDir: parentDir.trim(),
      envFiles,
    });
    const { key } = rememberRemoteProject(machine.environmentId, result.project);
    addRailProject(key);
    // Later syncs and Mac deploys find this Mac copy through the link.
    void saveLocalLink(key, path)
      .catch((error: unknown) => console.debug("[irgat] could not save the project link", error))
      .finally(notifyProjectSyncChanged);
    return { result, key };
  } finally {
    unlisten();
  }
}

/** One line for a finished copy. */
export function copyResultText(machine: string, result: RemoteCopyResult): string {
  if (result.outcome === "dirty")
    return `${machine}: ${result.message ?? "left unchanged"} Added to sidebar.`;
  const verb =
    result.outcome === "cloned" ? "Cloned" : result.outcome === "updated" ? "Updated" : "Copied";
  const note = result.message ? ` ${result.message}` : "";
  return `${verb} on ${machine} · Added to sidebar.${note}`;
}

export const copyErrorText = (reason: unknown) =>
  String(reason instanceof Error ? reason.message : reason).replace(/^Error: /, "");
