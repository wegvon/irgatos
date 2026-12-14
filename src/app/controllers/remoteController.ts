import {
  loadRemoteSession,
  refreshRemoteProjectSessions,
  remoteMachineFor,
  remoteRequest,
  remoteSessionFor,
} from "../../features/connections/model/connections";
import {
  REMOTE_PROVIDERS,
  requireHostDescriptor,
  type HostDescriptor,
  type HostModelCatalog,
  type HostSession,
  type RemoteMachine,
} from "../../features/connections/model/protocol";
import {
  parseRemotePath,
  remoteProjectFor,
  type RemoteProject,
} from "../../features/connections/model/remoteProjects";
import { remoteRunningTarget } from "../../features/connections/model/remoteRunningSessions";
import { remoteSessionState } from "../../features/connections/model/remoteSessionState";
import type {
  WebRemoteCatalog,
  WebRemoteConfig,
} from "../../features/web-access/model/webAccess";
import {
  DEFAULT_RUNTIME_MODE,
  type Attachment,
  type Session,
} from "../../features/sessions/model/session";
import type { QuickLaunch } from "../../features/quick-composer/model/quickComposer";
import {
  sendRemoteTurn,
  startRemoteChat,
} from "../../features/connections/model/remoteChatStart";
import {
  leafIds,
  type WorkspaceTab,
} from "../../features/workspace/model/layout";
import { notifyGitChanged } from "../../platform/tauri/fs";

/** The machine and host session behind a remote tab or a tabless Fleet row. */
export type RemoteSessionTarget = {
  project: RemoteProject;
  machine: RemoteMachine;
  hostId: string;
};

export async function remoteSessionTarget(
  session: Session,
): Promise<RemoteSessionTarget | undefined> {
  return requireRemoteSessionTarget(session).catch(() => undefined);
}

/** As `remoteSessionTarget`, but says whether the machine or the chat is missing. */
export async function requireRemoteSessionTarget(
  session: Session,
): Promise<RemoteSessionTarget> {
  const stub = remoteRunningTarget(session.id);
  const project = remoteProjectFor(stub?.project ?? session.cwd);
  const machine = project && (await remoteMachineFor(project.environmentId));
  if (!project || !machine) throw new Error("Connect this chat's machine first.");
  const hostId = stub?.sessionId ?? remoteSessionFor(session.id);
  if (!hostId)
    throw new Error("This remote chat has not started on its machine yet.");
  return { project, machine, hostId };
}

/** The machine a `remote://` project path lives on, once it is connected. */
async function projectMachine(cwd: string) {
  const project = remoteProjectFor(cwd);
  const machine = project && (await remoteMachineFor(project.environmentId));
  return project && machine ? { project, machine } : undefined;
}

function cancelRemoteRun(machineId: string, hostId: string, runId: string) {
  return remoteRequest(machineId, "commands.dispatch", {
    type: "cancel",
    commandId: `stop:${hostId}:${runId}`,
    sessionId: hostId,
    runId,
  });
}

/** A remote chat as its host has it, for a tab whose pane is not polling. */
export async function readRemoteSession(
  session: Session,
): Promise<Session | undefined> {
  const target = await remoteSessionTarget(session);
  if (!target) return undefined;
  const snapshot = await loadRemoteSession(target.machine.id, target.hostId);
  return remoteSessionState(session, snapshot, target.project);
}

/** Deletes a remote chat's conversation on its host; false when it has none. */
export async function removeRemoteSession(session: Session): Promise<boolean> {
  const target = await remoteSessionTarget(session);
  if (!target) return false;
  const { machine, project, hostId } = target;
  let snapshot = await loadRemoteSession(machine.id, hostId);
  if (snapshot.status === "running" && snapshot.runId) {
    await cancelRemoteRun(machine.id, hostId, snapshot.runId);
    // The host refuses to delete a session until its run has ended.
    for (let tries = 0; snapshot.status === "running" && tries < 40; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      snapshot = await loadRemoteSession(machine.id, hostId, snapshot);
    }
  }
  await remoteRequest(machine.id, "sessions.delete", {
    projectId: project.projectId,
    sessionId: hostId,
  });
  return true;
}

/** The providers and models the machine behind a `remote://` project offers. */
export async function remoteCatalog(cwd: string): Promise<WebRemoteCatalog> {
  const target = await projectMachine(cwd);
  if (!target) throw new Error("Connect this project's machine first.");
  const { project, machine } = target;
  const [host, catalog] = await Promise.all([
    remoteRequest<HostDescriptor>(machine.id, "environment.describe", {
      supportedProviders: REMOTE_PROVIDERS,
    }).then(requireHostDescriptor),
    remoteRequest<HostModelCatalog>(machine.id, "models.list", {
      projectId: project.projectId,
    }),
  ]);
  return { harnesses: host.providers, models: catalog.models };
}

/**
 * Starts a new chat on a `remote://` project's machine, then opens its tab
 * already bound to the host session. Nothing is opened when the start fails.
 */
export async function startRemoteChatSession(
  launch: QuickLaunch,
  shellId: string,
  openShell: (launch: QuickLaunch, shellId: string) => Promise<void>,
): Promise<void> {
  const target = await projectMachine(launch.cwd);
  if (!target) throw new Error("Connect this project's machine first.");
  await startRemoteChat(target.project, target.machine, {
    shellId,
    prompt: launch.prompt,
    attachments: launch.attachments,
    harness: launch.harness,
    model: launch.model ?? "",
    modelSettings: launch.modelSettings,
    runtimeMode: launch.runtimeMode ?? DEFAULT_RUNTIME_MODE,
    ...(launch.intent === "plan" ? { intent: "plan" as const } : {}),
    ...(launch.workspaceMode === "worktree" && launch.worktreeBase
      ? { worktreeBase: launch.worktreeBase }
      : {}),
  });
  await openShell({ ...launch, started: true }, shellId);
  refreshRemoteProjectSessions();
}

/** A follow-up for a started remote chat, delivered straight to its host. */
export async function sendRemoteSessionTurn(
  session: Session,
  text: string,
  attachments: Attachment[],
  intent: "default" | "plan",
): Promise<void> {
  const { project, machine, hostId } = await requireRemoteSessionTarget(session);
  await sendRemoteTurn(project, machine, hostId, text, attachments, intent);
}

export async function configureRemoteSession(
  session: Session,
  config: WebRemoteConfig,
): Promise<void> {
  const target = await requireRemoteSessionTarget(session);
  await remoteRequest(target.machine.id, "commands.dispatch", {
    type: "configure",
    commandId: crypto.randomUUID(),
    sessionId: target.hostId,
    ...config,
  });
}

/** The host's `sessions.update` with a new title, then the project's list. */
export async function renameRemoteSession(
  session: Session,
  title: string,
): Promise<void> {
  const target = await requireRemoteSessionTarget(session);
  await remoteRequest(target.machine.id, "sessions.update", {
    projectId: target.project.projectId,
    sessionId: target.hostId,
    title,
  });
  refreshRemoteProjectSessions();
}

/** Deletes a linked worktree on the project's machine; keeps its branch. */
export async function removeRemoteWorktree(
  project: RemoteProject,
  path: string,
  force: boolean,
): Promise<void> {
  const machine = await remoteMachineFor(project.environmentId);
  if (!machine) throw new Error("Connect this project's machine first.");
  const hostPath = parseRemotePath(path)?.hostPath ?? path;
  try {
    await remoteRequest(machine.id, "git.worktreeRemove", {
      projectId: project.projectId,
      path: hostPath,
      force,
    });
  } catch (error) {
    if (String(error).includes("Unsupported host method"))
      throw new Error(
        "Update this machine's Irgatos Host in Settings > Connections to delete its worktrees.",
      );
    throw error;
  }
  notifyGitChanged();
}

/**
 * A Fleet row for a run with no tab here stops on its machine. False when
 * the id is not such a row, so the caller stops it as a local chat.
 */
export function stopRemoteRun(sessionId: string): boolean {
  const target = remoteRunningTarget(sessionId);
  if (!target) return false;
  void (async () => {
    const found = await projectMachine(target.project);
    if (!found) return;
    const { machine } = found;
    const snapshot = await loadRemoteSession(machine.id, target.sessionId);
    if (snapshot.status !== "running" || !snapshot.runId) return;
    await cancelRemoteRun(machine.id, target.sessionId, snapshot.runId);
  })().catch(console.error);
  return true;
}

/** The workspace tab showing the host session, if one is open here. */
export function remoteSessionTab(
  tabs: readonly WorkspaceTab[],
  remoteSessionId: string,
): WorkspaceTab | undefined {
  return tabs.find((entry) =>
    leafIds(entry.layout).some(
      (shellId) => remoteSessionFor(shellId) === remoteSessionId,
    ),
  );
}

/** The shell of a remote tab whose host session went away. */
export function withClearedRemoteShell(
  sessions: Session[],
  shellId: string,
): Session[] {
  return sessions.map((entry) =>
    entry.id === shellId
      ? {
          ...entry,
          title: "New remote session",
          blocks: [],
          busy: false,
        }
      : entry,
  );
}

/** A remote tab's shell, updated from its host's latest snapshot. */
export function withRemoteSnapshot(
  sessions: Session[],
  shellId: string,
  snapshot: HostSession,
): Session[] {
  const shell = sessions.find((entry) => entry.id === shellId);
  if (!shell) return sessions;
  const project = remoteProjectFor(shell.cwd);
  if (!project) return sessions;
  return sessions.map((entry) =>
    entry.id === shellId ? remoteSessionState(entry, snapshot, project) : entry,
  );
}
