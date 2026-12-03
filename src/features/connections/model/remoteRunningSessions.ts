import { useEffect, useMemo, useState } from "react";
import { newSession, type Session } from "../../sessions/model/session";
import {
  loadRemoteSession,
  remoteMachineFor,
  remoteRequest,
  remoteSessionFor,
} from "./connections";
import type { HostCommand, HostSession, HostSessionSummary } from "./protocol";
import { remotePath, remoteProjectFor } from "./remoteProjects";
import { remoteSessionState } from "./remoteSessionState";

const POLL_MS = 5_000;
const STUB_PREFIX = "remote-running|";

/** A session another machine is running or holding for the user's answer. */
export type RemoteLive = {
  summary: HostSessionSummary;
  /** The whole conversation, read once it waits on the user, so the request
   * it asks can be shown and answered. */
  snapshot?: HostSession;
};

/** Remote project path → the sessions live on its machine right now. */
export type RemoteRunning = ReadonlyMap<string, readonly RemoteLive[]>;

const isRunning = (live: RemoteLive) => live.summary.status === "running";

/** The remote projects with a turn in progress. */
export function remoteBusyProjects(running: RemoteRunning): string[] {
  return [...running]
    .filter(([, sessions]) => sessions.some(isRunning))
    .map(([path]) => path);
}

/**
 * The sessions each remote project's machine is running, read from the
 * machine every few seconds whether or not a tab for them is open here.
 * Backs off while a machine is unreachable, keeping what was last seen.
 */
export function useRemoteRunningSessions(
  projectPaths: readonly string[],
): RemoteRunning {
  const key = JSON.stringify([...new Set(projectPaths)].sort());
  const paths = useMemo(() => JSON.parse(key) as string[], [key]);
  const [running, setRunning] = useState<RemoteRunning>(() => new Map());
  useEffect(() => {
    if (paths.length === 0) {
      setRunning((previous) => (previous.size ? new Map() : previous));
      return;
    }
    let disposed = false;
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const found = new Map<string, RemoteLive[]>();
    const snapshots = new Map<string, HostSession>();
    const publish = () => {
      if (disposed) return;
      const next = new Map(
        [...found].filter(([, sessions]) => sessions.length > 0),
      );
      setRunning((previous) => (sameRunning(previous, next) ? previous : next));
    };
    for (const path of paths) {
      let failures = 0;
      const poll = async () => {
        try {
          const remote = remoteProjectFor(path);
          const machine = remote && (await remoteMachineFor(remote.environmentId));
          if (!remote || !machine) throw new Error("Machine is not connected");
          const listed = await remoteRequest<HostSessionSummary[]>(
            machine.id,
            "sessions.list",
            { projectId: remote.projectId },
          );
          failures = 0;
          const live = listed.filter(
            (summary) =>
              !summary.archived &&
              !summary.draft &&
              (summary.status === "running" || summary.needsInput),
          );
          // The list only says that a session waits; its request is in the
          // conversation, read again only when the session has moved on.
          const entries = await Promise.all(
            live.map(async (summary): Promise<RemoteLive> => {
              if (!summary.needsInput) return { summary };
              const known = snapshots.get(summary.id);
              if (known?.revision === summary.revision)
                return { summary, snapshot: known };
              try {
                const snapshot = await loadRemoteSession(
                  machine.id,
                  summary.id,
                  known,
                );
                snapshots.set(summary.id, snapshot);
                return { summary, snapshot };
              } catch {
                return { summary, snapshot: known };
              }
            }),
          );
          if (disposed) return;
          found.set(path, entries);
          publish();
        } catch {
          failures = Math.min(4, failures + 1);
        }
        if (!disposed)
          timers.set(
            path,
            setTimeout(
              () => void poll(),
              failures ? Math.min(60_000, POLL_MS * 2 ** failures) : POLL_MS,
            ),
          );
      };
      void poll();
    }
    return () => {
      disposed = true;
      for (const timer of timers.values()) clearTimeout(timer);
    };
  }, [paths]);
  return running;
}

function sameRunning(a: RemoteRunning, b: RemoteRunning): boolean {
  if (a.size !== b.size) return false;
  for (const [path, sessions] of b) {
    const before = a.get(path);
    if (
      !before ||
      before.length !== sessions.length ||
      sessions.some(
        ({ summary, snapshot }, index) =>
          before[index].summary.id !== summary.id ||
          before[index].summary.title !== summary.title ||
          before[index].summary.status !== summary.status ||
          before[index].summary.needsInput !== summary.needsInput ||
          before[index].snapshot !== snapshot,
      )
    )
      return false;
  }
  return true;
}

/** The project and host session behind a Fleet row that has no tab here. */
export function remoteRunningTarget(
  sessionId: string,
): { project: string; sessionId: string } | undefined {
  if (!sessionId.startsWith(STUB_PREFIX)) return undefined;
  const rest = sessionId.slice(STUB_PREFIX.length);
  const bar = rest.indexOf("|");
  if (bar <= 0) return undefined;
  return { sessionId: rest.slice(0, bar), project: rest.slice(bar + 1) };
}

/**
 * Sends the user's answer for a row that has no tab here straight to the
 * machine holding the request. False when the row or its run is gone.
 */
export async function answerRemoteRunning(
  running: RemoteRunning,
  rowId: string,
  answer:
    | Pick<Extract<HostCommand, { type: "approve" }>, "type" | "requestId" | "decision">
    | Pick<Extract<HostCommand, { type: "answer" }>, "type" | "requestId" | "reply">,
): Promise<boolean> {
  const target = remoteRunningTarget(rowId);
  const live = target
    ? running
        .get(target.project)
        ?.find((entry) => entry.summary.id === target.sessionId)
    : undefined;
  const remote = target && remoteProjectFor(target.project);
  const runId = live?.snapshot?.runId;
  if (!target || !remote || !runId) return false;
  const machine = await remoteMachineFor(remote.environmentId);
  if (!machine) return false;
  await remoteRequest(machine.id, "commands.dispatch", {
    ...answer,
    commandId: crypto.randomUUID(),
    sessionId: target.sessionId,
    runId,
  } as HostCommand);
  return true;
}

/**
 * The sessions the Fleet lists, with what is live on other machines: a
 * remote tab that has not heard of its run yet reads as busy, and a session
 * with no tab here gets a row of its own, which opens it. One waiting on the
 * user carries its conversation, so its request shows under "Needs you".
 */
export function withRemoteRunning(
  sessions: readonly Session[],
  running: RemoteRunning,
  hostSessionOf: (shellId: string) => string | undefined = remoteSessionFor,
): readonly Session[] {
  if (running.size === 0) return sessions;
  const liveIds = new Map<string, RemoteLive>();
  for (const entries of running.values())
    for (const live of entries) liveIds.set(live.summary.id, live);
  const open = new Set<string>();
  const next = sessions.map((session) => {
    if (!running.has(session.cwd)) return session;
    const hostId = hostSessionOf(session.id);
    const live = hostId ? liveIds.get(hostId) : undefined;
    if (!hostId || !live) return session;
    open.add(hostId);
    return session.busy || !isRunning(live)
      ? session
      : { ...session, busy: true };
  });
  for (const [project, entries] of running) {
    const remote = remoteProjectFor(project);
    for (const { summary, snapshot } of entries) {
      if (open.has(summary.id)) continue;
      const row: Session = {
        ...newSession(summary.harness, project, summary.model, summary.runtimeMode),
        id: `${STUB_PREFIX}${summary.id}|${project}`,
        title: summary.title,
        busy: summary.status === "running",
        ...(summary.branch ? { branch: summary.branch } : {}),
        ...(summary.worktreeCwd && remote
          ? { worktreeCwd: remotePath(remote.environmentId, summary.worktreeCwd) }
          : {}),
      };
      next.push(
        snapshot && remote ? remoteSessionState(row, snapshot, remote) : row,
      );
    }
  }
  return next;
}
