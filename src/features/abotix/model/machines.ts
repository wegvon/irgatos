import type { RemoteMachine } from "../../connections/model/protocol";
import { projectsByMachine } from "../../connections/model/remoteProjects";
import {
  loadPinnedProjects,
  loadProjectRailOrder,
  projectRailSections,
  type RecentProject,
} from "../../projects/model/recents";

/** Mirrors rateLimitsFetch's `remoteUsageAccountId`, without its heavy imports. */
const REMOTE_ACCOUNT = "remote:";

const PROVIDER_NAMES: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  cursor: "Cursor",
  devin: "Devin",
  "opencode-go": "OpenCode Go",
};

function providerName(id: string): string {
  return PROVIDER_NAMES[id] ?? id.replace(/^\w/, (first) => first.toUpperCase());
}

/**
 * A usage-limit cache key (`claude:default`, `claude:remote:<environment>`)
 * as a person reads it: `Claude`, or `Claude · claude-ekin` for a machine.
 */
export function friendlyLimitName(key: string, machines: readonly RemoteMachine[]): string {
  const colon = key.indexOf(":");
  const provider = providerName(colon < 0 ? key : key.slice(0, colon));
  const account = colon < 0 ? "default" : key.slice(colon + 1);
  if (!account || account === "default") return provider;
  if (account.startsWith(REMOTE_ACCOUNT)) {
    const environmentId = account.slice(REMOTE_ACCOUNT.length);
    const machine = machines.find((entry) => entry.environmentId === environmentId || entry.id === environmentId);
    return `${provider} · ${machine?.name ?? "remote machine"}`;
  }
  return `${provider} · ${account}`;
}

export type MachineGroup = {
  /** `local` for this Mac, else the machine's environment id. */
  id: string;
  name: string;
  machine?: RemoteMachine;
  projects: RecentProject[];
};

/**
 * The rail's projects in its own order (pinned first), split per machine:
 * this Mac first, then every connected machine, even one with no project yet.
 */
export function machineGroups(
  recents: RecentProject[],
  cwd: string,
  machines: readonly RemoteMachine[],
): MachineGroup[] {
  const sections = projectRailSections(recents, cwd, loadProjectRailOrder(), loadPinnedProjects());
  const split = projectsByMachine([...sections.pinned, ...sections.projects]);
  const remote = new Map(split.machines.map((entry) => [entry.environmentId, entry.items]));
  const groups: MachineGroup[] = [{ id: "local", name: "This Mac", projects: split.local }];
  for (const machine of machines) {
    groups.push({
      id: machine.environmentId,
      name: machine.name,
      machine,
      projects: remote.get(machine.environmentId) ?? [],
    });
    remote.delete(machine.environmentId);
  }
  // Projects of a machine no longer connected still show, as "Another machine".
  for (const [environmentId, projects] of remote)
    groups.push({ id: environmentId, name: "Another machine", projects });
  return groups;
}

/** A machine's second line: its projects and whether it answers. */
export function machineDetail(projectCount: number, online: boolean | undefined): string {
  const projects = `${projectCount} ${projectCount === 1 ? "project" : "projects"}`;
  return `${projects} · ${online == null ? "checking" : online ? "connected" : "not reachable"}`;
}
