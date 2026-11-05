import { useEffect, useMemo, useState } from "react";
import type { StoredSessionStatus } from "../../kanban/model/kanban";
import type { LaunchedSessionState } from "../../irgats/model/irgatSpawnedSessions";
import { remoteMachineFor, remoteRequest } from "./connections";
import type { HostSessionSummary } from "./protocol";
import { remoteProjectFor } from "./remoteProjects";

export type RemoteWatch = { sessionId: string; cwd: string };

const POLL_MS = 5_000;

/** A remote session's state as an Irgat's chat card shows it. */
export function remoteLaunchedState(
  summary: HostSessionSummary,
): LaunchedSessionState {
  if (summary.needsInput) return "input";
  if (summary.status === "running") return "working";
  if (summary.draft) return "draft";
  if (summary.status === "interrupted") return "stopped";
  return "done";
}

/** A remote session's state as a board card follows it. */
export function remoteBoardStatus(
  summary: HostSessionSummary,
): StoredSessionStatus {
  if (summary.needsInput) return "needs-input";
  if (summary.status === "running") return "running";
  if (summary.draft) return "draft";
  if (summary.status === "interrupted") return "stopped";
  return "finished";
}

/**
 * Keeps the state of the given sessions on other machines current by reading
 * each of their projects' session lists from its machine, every few seconds
 * while watched, backing off while a machine is unreachable. A session the
 * machine no longer lists drops out.
 */
export function useRemoteAgentSessionStates(
  watched: readonly RemoteWatch[],
): ReadonlyMap<string, HostSessionSummary> {
  const key = JSON.stringify(
    [...new Map(watched.map((entry) => [entry.sessionId, entry.cwd]))].sort(),
  );
  const projects = useMemo(() => {
    const byProject = new Map<string, Set<string>>();
    for (const [sessionId, cwd] of JSON.parse(key) as [string, string][]) {
      const ids = byProject.get(cwd) ?? new Set<string>();
      ids.add(sessionId);
      byProject.set(cwd, ids);
    }
    return byProject;
  }, [key]);
  const [states, setStates] = useState<ReadonlyMap<string, HostSessionSummary>>(
    () => new Map(),
  );
  useEffect(() => {
    if (projects.size === 0) {
      setStates((previous) => (previous.size ? new Map() : previous));
      return;
    }
    let disposed = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const found = new Map<string, Map<string, HostSessionSummary>>();
    const publish = () => {
      if (disposed) return;
      const next = new Map<string, HostSessionSummary>();
      for (const sessions of found.values())
        for (const [id, summary] of sessions) next.set(id, summary);
      setStates((previous) =>
        sameStates(previous, next) ? previous : next,
      );
    };
    for (const [cwd, ids] of projects) {
      let failures = 0;
      const poll = async () => {
        try {
          const remote = remoteProjectFor(cwd);
          const machine = remote && (await remoteMachineFor(remote.environmentId));
          if (!remote || !machine) throw new Error("Machine is not connected");
          const listed = await remoteRequest<HostSessionSummary[]>(
            machine.id,
            "sessions.list",
            { projectId: remote.projectId },
          );
          failures = 0;
          found.set(
            cwd,
            new Map(
              listed
                .filter((summary) => ids.has(summary.id))
                .map((summary) => [summary.id, summary]),
            ),
          );
          publish();
        } catch {
          // Keep what was last seen while the machine is away.
          failures = Math.min(4, failures + 1);
        }
        if (!disposed)
          timers.push(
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
      for (const timer of timers) clearTimeout(timer);
    };
  }, [projects]);
  return states;
}

function sameStates(
  a: ReadonlyMap<string, HostSessionSummary>,
  b: ReadonlyMap<string, HostSessionSummary>,
) {
  if (a.size !== b.size) return false;
  for (const [id, summary] of b) {
    const before = a.get(id);
    if (
      !before ||
      before.revision !== summary.revision ||
      before.status !== summary.status ||
      before.needsInput !== summary.needsInput ||
      before.title !== summary.title
    )
      return false;
  }
  return true;
}
