import type { ControlOutcome } from "../../orchestration/model/orchestration";
import type { Session } from "../../sessions/model/session";
import type {
  Worktree,
  Worktrees,
} from "../../source-control/model/worktrees";
import { loadRemoteSession, remoteMachineFor, remoteRequest } from "./connections";
import type {
  CommandReceipt,
  HostSession,
  HostSessionSummary,
  HostWorktree,
} from "./protocol";
import { waitForRemoteTurn } from "./remoteCompletion";
import { parseRemotePath, remotePath, remoteProjectFor } from "./remoteProjects";

/*
 * Sessions in a project on another machine, as the app CLI sees them. The
 * machine runs and names them, so every command an Irgat gives one (read,
 * follow up, save a draft, stop, archive, delete) goes to that machine. The
 * app remembers which project each such session belongs to, so a command
 * that names only the session finds its machine, after a restart too.
 */

/** What `app sessions.list` shows for one session. */
export type RemoteAgentListing = {
  id: string;
  title: string;
  harness: Session["harness"];
  model: string;
  busy: boolean;
  hasDraft: boolean;
  archived: boolean;
};

const REGISTRY_KEY = "irgat:remote-agent-sessions";
const REGISTRY_LIMIT = 500;
export const REMOTE_AGENT_SESSIONS_CHANGED = "irgat:remote-agent-sessions-changed";

let registry: Map<string, string> | undefined;

function loadRegistry(): Map<string, string> {
  if (registry) return registry;
  registry = new Map();
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(REGISTRY_KEY) ?? "[]");
    if (Array.isArray(saved))
      for (const entry of saved)
        if (
          Array.isArray(entry) &&
          typeof entry[0] === "string" &&
          typeof entry[1] === "string"
        )
          registry.set(entry[0], entry[1]);
  } catch {
    /* an unreadable list starts empty; listing a project refills it */
  }
  return registry;
}

/** Remembers which remote project a session belongs to. */
export function noteRemoteAgentSession(sessionId: string, cwd: string) {
  const known = loadRegistry();
  if (known.get(sessionId) === cwd) return;
  known.delete(sessionId);
  known.set(sessionId, cwd);
  while (known.size > REGISTRY_LIMIT)
    known.delete(known.keys().next().value as string);
  try {
    localStorage.setItem(REGISTRY_KEY, JSON.stringify([...known]));
  } catch {
    /* kept in memory for this run */
  }
  if (typeof window !== "undefined")
    window.dispatchEvent(new Event(REMOTE_AGENT_SESSIONS_CHANGED));
}

/** The remote project of a session the app CLI listed or started. */
export function remoteAgentSessionProject(sessionId: string): string | undefined {
  return loadRegistry().get(sessionId);
}

/** For tests: forget everything remembered. */
export function resetRemoteAgentSessions() {
  registry = undefined;
}

export async function remoteAgentMachine(cwd: string) {
  const remote = remoteProjectFor(cwd);
  if (!remote)
    throw new Error(
      "This remote project is not open on this computer; open it from the project rail first",
    );
  const machine = await remoteMachineFor(remote.environmentId);
  if (!machine)
    throw new Error(
      "The machine for this project is not connected; reconnect it in Settings > Connections",
    );
  return { remote, machine };
}

function projectOf(sessionId: string): string {
  const cwd = remoteAgentSessionProject(sessionId);
  if (!cwd) throw new Error("Session was not found in this project");
  return cwd;
}

/** The sessions of a project on another machine, read from that machine. */
export async function listRemoteAgentSessions(
  cwd: string,
): Promise<RemoteAgentListing[]> {
  const { remote, machine } = await remoteAgentMachine(cwd);
  const sessions = await remoteRequest<HostSessionSummary[]>(
    machine.id,
    "sessions.list",
    { projectId: remote.projectId },
  );
  for (const session of sessions) noteRemoteAgentSession(session.id, cwd);
  return sessions.map(remoteListing);
}

export function remoteListing(summary: HostSessionSummary): RemoteAgentListing {
  return {
    id: summary.id,
    title: summary.title,
    harness: summary.harness,
    model: summary.model ?? "",
    busy: summary.status === "running",
    hasDraft: !!summary.draft,
    archived: !!summary.archived,
  };
}

/** A host path as this app addresses it, under the project's machine. */
function addressed(cwd: string, hostPath: string | undefined) {
  const machine = parseRemotePath(cwd);
  return hostPath && machine ? remotePath(machine.environmentId, hostPath) : undefined;
}

/**
 * A session on another machine as this computer sees it: the host's copy,
 * placed in the remote project so the app CLI can read it like a local one.
 */
export function remoteAgentSession(cwd: string, snapshot: HostSession): Session {
  const worktree = snapshot.session.worktreeCwd;
  const { worktreeCwd: _hostWorktree, ...session } = snapshot.session;
  const remoteWorktree = addressed(cwd, worktree);
  return {
    ...session,
    cwd,
    ...(remoteWorktree ? { worktreeCwd: remoteWorktree } : {}),
    busy: snapshot.status === "running",
  };
}

async function snapshotOf(sessionId: string) {
  const cwd = projectOf(sessionId);
  const { remote, machine } = await remoteAgentMachine(cwd);
  const snapshot = await loadRemoteSession(machine.id, sessionId);
  if (snapshot.projectId !== remote.projectId)
    throw new Error("Session was not found in this project");
  return { cwd, remote, machine, snapshot };
}

/** Loads one session of a project on another machine. */
export async function loadRemoteAgentSession(
  sessionId: string,
): Promise<Session> {
  const { cwd, snapshot } = await snapshotOf(sessionId);
  return remoteAgentSession(cwd, snapshot);
}

function hasDraft(snapshot: HostSession) {
  return snapshot.session.blocks.some(
    (block) => block.role === "user" && block.draft,
  );
}

function busyError(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  if (/already running/i.test(message))
    throw new Error("Session is busy; try again when it finishes");
  throw error instanceof Error ? error : new Error(message);
}

/**
 * Sends a follow-up to a session on another machine. The command ID comes
 * from the request ID, so a retry gets the machine's earlier receipt rather
 * than a second turn.
 */
export async function sendRemoteAgentSession(
  sessionId: string,
  prompt: string,
  requestId: string,
): Promise<{ alreadySubmitted: boolean; machineId: string }> {
  const { machine, snapshot } = await snapshotOf(sessionId);
  if (hasDraft(snapshot))
    throw new Error("Session already has a draft; send or remove it first");
  // A running session refuses a new turn, but still returns the receipt of
  // an earlier send with this ID.
  const receipt = await remoteRequest<CommandReceipt>(
    machine.id,
    "commands.dispatch",
    { type: "send", commandId: `${requestId}:send`, sessionId, text: prompt },
  ).catch(busyError);
  return {
    alreadySubmitted: receipt.revision <= snapshot.revision,
    machineId: machine.id,
  };
}

/** Saves a draft in a session on another machine. */
export async function draftRemoteAgentSession(
  sessionId: string,
  prompt: string,
  requestId: string,
): Promise<{ alreadySaved: boolean; draft: boolean }> {
  const { machine, snapshot } = await snapshotOf(sessionId);
  if (snapshot.status === "running")
    throw new Error("Session is busy; try again when it finishes");
  const receipt = await remoteRequest<CommandReceipt>(
    machine.id,
    "commands.dispatch",
    { type: "draft", commandId: `${requestId}:draft`, sessionId, text: prompt },
  );
  return { alreadySaved: receipt.revision <= snapshot.revision, draft: true };
}

/** Stops the turn a session on another machine is running, if any. */
export async function stopRemoteAgentSession(sessionId: string): Promise<void> {
  const { machine, snapshot } = await snapshotOf(sessionId);
  if (snapshot.status !== "running" || !snapshot.runId) return;
  await remoteRequest<CommandReceipt>(machine.id, "commands.dispatch", {
    type: "cancel",
    commandId: `stop:${sessionId}:${snapshot.runId}`,
    sessionId,
    runId: snapshot.runId,
  });
}

const STOP_POLL_MS = 250;

/**
 * Waits until a session on another machine is no longer running, or is
 * gone. The machine acknowledges a cancel before its provider has stopped,
 * and refuses to delete a session that is still running.
 */
export async function waitForRemoteSessionStopped(
  machineId: string,
  sessionId: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let known: HostSession | undefined;
  for (;;) {
    try {
      known = await loadRemoteSession(machineId, sessionId, known);
    } catch (error) {
      if (/not found/i.test(error instanceof Error ? error.message : String(error))) return;
      throw error;
    }
    if (known.status !== "running") return;
    if (Date.now() >= deadline)
      throw new Error("Session is still stopping; try again in a moment");
    await new Promise((resolve) => setTimeout(resolve, STOP_POLL_MS));
  }
}

/** Archives or deletes a session on another machine, stopping it first. */
export async function removeRemoteAgentSession(
  sessionId: string,
  mode: "archive" | "delete",
): Promise<void> {
  await stopRemoteAgentSession(sessionId);
  const { remote, machine, snapshot } = await snapshotOf(sessionId);
  if (mode === "archive")
    await remoteRequest(machine.id, "sessions.update", {
      projectId: remote.projectId,
      sessionId,
      archived: true,
    });
  else {
    if (snapshot.status === "running")
      await waitForRemoteSessionStopped(machine.id, sessionId);
    await remoteRequest(machine.id, "sessions.delete", {
      projectId: remote.projectId,
      sessionId,
    });
  }
}

function remoteWorktree(cwd: string, tree: HostWorktree): Worktree {
  return {
    path: addressed(cwd, tree.path) ?? tree.path,
    branch: tree.branch,
    head: tree.head,
    isMain: tree.isMain,
    locked: false,
    prunable: false,
    missing: tree.missing,
    dirty: null,
    unpushed: null,
    sessionIds: [],
  };
}

/** The working copies of a project on another machine, addressed from here. */
export async function remoteAgentWorktrees(cwd: string): Promise<Worktrees> {
  const { remote, machine } = await remoteAgentMachine(cwd);
  const listed = await remoteRequest<{
    worktrees: HostWorktree[];
    defaultRoot: string;
  }>(machine.id, "git.worktrees", { projectId: remote.projectId });
  return {
    worktrees: listed.worktrees.map((tree) => remoteWorktree(cwd, tree)),
    defaultRoot: addressed(cwd, listed.defaultRoot) ?? listed.defaultRoot,
  };
}

/** Makes a working copy in a project on another machine. */
export async function createRemoteAgentWorktree(
  cwd: string,
  branch: string,
  base: string,
  existing: boolean,
): Promise<Worktree> {
  const { remote, machine } = await remoteAgentMachine(cwd);
  const tree = await remoteRequest<HostWorktree>(
    machine.id,
    "git.worktreeCreate",
    {
      projectId: remote.projectId,
      branch,
      ...(existing ? {} : { base }),
      existing,
    },
  );
  return remoteWorktree(cwd, tree);
}

/** Waits for the turn a session on another machine is running to end. */
export function followRemoteAgentTurn(
  machineId: string,
  sessionId: string,
): Promise<ControlOutcome> {
  return waitForRemoteTurn((known) =>
    loadRemoteSession(machineId, sessionId, known),
  );
}
