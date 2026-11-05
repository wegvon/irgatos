import type { Session } from "../../sessions/model/session";
import { loadRemoteSession, remoteMachineFor, remoteRequest } from "./connections";
import type { HostSession, HostSessionSummary } from "./protocol";
import { remoteProjectFor } from "./remoteProjects";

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

/** Remote sessions the app CLI has seen, by ID, with their project. */
const seen = new Map<string, string>();

/** Remembers which remote project a session belongs to. */
export function noteRemoteAgentSession(sessionId: string, cwd: string) {
  seen.set(sessionId, cwd);
}

/** The remote project of a session the app CLI listed or started. */
export function remoteAgentSessionProject(sessionId: string): string | undefined {
  return seen.get(sessionId);
}

async function machineOf(cwd: string) {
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

/** The sessions of a project on another machine, read from that machine. */
export async function listRemoteAgentSessions(
  cwd: string,
): Promise<RemoteAgentListing[]> {
  const { remote, machine } = await machineOf(cwd);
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

/**
 * A session on another machine as this computer sees it: the host's copy,
 * placed in the remote project so the app CLI can read it like a local one.
 */
export function remoteAgentSession(cwd: string, snapshot: HostSession): Session {
  return {
    ...snapshot.session,
    cwd,
    busy: snapshot.status === "running",
  };
}

/** Loads one session of a project on another machine. */
export async function loadRemoteAgentSession(
  cwd: string,
  sessionId: string,
): Promise<Session> {
  const { machine } = await machineOf(cwd);
  return remoteAgentSession(cwd, await loadRemoteSession(machine.id, sessionId));
}
