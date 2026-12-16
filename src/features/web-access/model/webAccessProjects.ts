import { invoke } from "@tauri-apps/api/core";
import type { WebReadAction, WebWriteAction } from "../../../contracts/actions";
import { homeDir, listDir } from "../../../platform/tauri/fs";
import { remoteRequest } from "../../connections/model/connections";
import type {
  HostDirectory,
  HostProject,
  RemoteMachine,
} from "../../connections/model/protocol";
import { rememberRemoteProject } from "../../connections/model/remoteProjects";
import {
  addRailProject,
  archiveProject,
  loadRecents,
  RECENTS_ADDED,
  sameProjectPath,
} from "../../projects/model/recents";

/**
 * Adding and removing rail projects from the phone: browse folders on this
 * Mac or on a connected machine, add one, or archive one (the desktop's
 * Archive, so it can be brought back).
 */

export const WEB_PROJECTS_READS = [
  "projectBrowse",
] as const satisfies readonly WebReadAction[];
export const WEB_PROJECTS_WRITES = [
  "projectAdd",
  "projectRemove",
] as const satisfies readonly WebWriteAction[];
const ACTIONS = new Set<string>([...WEB_PROJECTS_READS, ...WEB_PROJECTS_WRITES]);

export function isWebProjectsAction(action: string): boolean {
  return ACTIONS.has(action);
}

/** Where a folder can come from: this Mac (no `machine`) or a connected machine. */
export type WebProjectMachine = { id: string; name: string };
export type WebProjectBrowse = HostDirectory & { machines: WebProjectMachine[] };

export type WebProjectsDeps = {
  projects: () => readonly string[];
  machines: () => Promise<RemoteMachine[]>;
  home: () => Promise<string>;
  /** Subfolders of a folder on this Mac. */
  folders: (path: string) => Promise<{ name: string; path: string }[]>;
  remote: <T>(machineId: string, method: "projects.browse" | "projects.open", params: unknown) => Promise<T>;
  /** Puts a folder (or a `remote://` key) on the rail. */
  add: (path: string) => void;
  remoteKey: (environmentId: string, project: HostProject) => string;
  archive: (path: string) => void;
};

export const webProjectsHost: WebProjectsDeps = {
  projects: () => loadRecents().map((project) => project.path),
  machines: async () => {
    const value = await invoke<RemoteMachine[]>("remote_machines");
    return Array.isArray(value) ? value : [];
  },
  home: homeDir,
  folders: async (path) =>
    (await listDir(path))
      .filter((entry) => entry.isDir && !entry.name.startsWith("."))
      .map(({ name, path }) => ({ name, path })),
  remote: (machineId, method, params) => remoteRequest(machineId, method, params),
  add: addRailProject,
  remoteKey: (environmentId, project) =>
    rememberRemoteProject(environmentId, project).key,
  archive: (path) => {
    archiveProject(path);
    // The rail reloads its recents on this, as for an added project.
    window.dispatchEvent(new Event(RECENTS_ADDED));
  },
};

type Input = Record<string, unknown>;

const str = (input: Input, key: string) =>
  typeof input[key] === "string" ? (input[key] as string).trim() : "";

/** The parent of an absolute POSIX path; null at the root. */
export function parentFolder(path: string): string | null {
  const trimmed = path.replace(/\/+$/, "");
  if (!trimmed) return null;
  const at = trimmed.lastIndexOf("/");
  return at <= 0 ? "/" : trimmed.slice(0, at);
}

async function machineOf(deps: WebProjectsDeps, id: string): Promise<RemoteMachine> {
  const machine = (await deps.machines()).find((entry) => entry.id === id);
  if (!machine) throw new Error("That machine is no longer connected to your Mac.");
  return machine;
}

export async function handleWebProjects(
  deps: WebProjectsDeps,
  action: string,
  input: Input,
): Promise<unknown> {
  const machineId = str(input, "machine");
  const path = str(input, "path");
  switch (action) {
    case "projectBrowse": {
      const machines = (await deps.machines()).map(({ id, name }) => ({ id, name }));
      if (machineId) {
        await machineOf(deps, machineId);
        const directory = await deps.remote<HostDirectory>(machineId, "projects.browse", {
          path: path || undefined,
        });
        return { ...directory, machines } satisfies WebProjectBrowse;
      }
      const folder = path || (await deps.home());
      if (!folder.startsWith("/")) throw new Error("Give a full folder path, starting with /.");
      return {
        path: folder,
        parent: parentFolder(folder),
        entries: await deps.folders(folder),
        machines,
      } satisfies WebProjectBrowse;
    }
    case "projectAdd": {
      if (!path) throw new Error("Pick a folder to add.");
      if (machineId) {
        const machine = await machineOf(deps, machineId);
        const project = await deps.remote<HostProject>(machineId, "projects.open", { cwd: path });
        const key = deps.remoteKey(machine.environmentId, project);
        deps.add(key);
        return { path: key };
      }
      if (!path.startsWith("/")) throw new Error("Give a full folder path, starting with /.");
      // Fails, with the Mac's reason, when the folder is missing or unreadable.
      await deps.folders(path);
      deps.add(path);
      return { path };
    }
    case "projectRemove": {
      if (!deps.projects().some((entry) => sameProjectPath(entry, path)))
        throw new Error("That project is not on your Mac's list.");
      deps.archive(path);
      return { removed: true };
    }
    default:
      throw new Error("Unknown action");
  }
}
