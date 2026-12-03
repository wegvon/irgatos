// @vitest-environment happy-dom
import { beforeEach, expect, it } from "vitest";
import { buildFleet } from "../../fleet/model/fleet";
import { newSession } from "../../sessions/model/session";
import type { HostSession, HostSessionSummary } from "./protocol";
import { rememberRemoteProject } from "./remoteProjects";
import {
  remoteBusyProjects,
  remoteRunningTarget,
  withRemoteRunning,
} from "./remoteRunningSessions";

const summary = (id: string, title: string) =>
  ({
    id,
    title,
    harness: "claude",
    status: "running",
    projectId: "p",
    revision: 1,
    updatedAt: 1,
  }) as HostSessionSummary;

let project: string;
beforeEach(() => {
  localStorage.clear();
  project = rememberRemoteProject("env", { id: "p", cwd: "/home/me/repo" } as never).key;
});

it("leaves the sessions alone while no machine is running anything", () => {
  const sessions = [newSession("claude", "/work/local")];
  expect(withRemoteRunning(sessions, new Map())).toBe(sessions);
});

it("lists a run on another machine that has no tab here, and opens it", () => {
  const local = newSession("claude", "/work/local");
  const sessions = withRemoteRunning(
    [local],
    new Map([[project, [{ summary: summary("host-1", "Fix the build") }]]]),
    () => undefined,
  );
  expect(sessions).toHaveLength(2);
  const fleet = buildFleet(sessions);
  expect(fleet.running.map((entry) => [entry.title, entry.project])).toEqual([
    ["Fix the build", project],
  ]);
  expect(remoteRunningTarget(fleet.running[0].sessionId)).toEqual({
    project,
    sessionId: "host-1",
  });
  expect(remoteRunningTarget(local.id)).toBeUndefined();
});

it("marks the open tab of a remote run busy instead of adding a second row", () => {
  const shell = newSession("claude", project);
  const sessions = withRemoteRunning(
    [shell],
    new Map([[project, [{ summary: summary("host-1", "Fix the build") }]]]),
    (shellId) => (shellId === shell.id ? "host-1" : undefined),
  );
  expect(sessions).toEqual([{ ...shell, busy: true }]);
});

it("lists a remote session waiting on the user under Needs you, with its request", () => {
  const waiting = { ...summary("host-2", "Deploy"), needsInput: true };
  const snapshot = {
    projectId: "p",
    revision: 3,
    runId: "run",
    status: "running",
    updatedAt: 2,
    session: {
      ...newSession("claude", "/home/me/repo"),
      id: "host-2",
      title: "Deploy",
      busy: true,
      blocks: [
        { id: "turn", role: "user", text: "Deploy it" },
        {
          id: "ask",
          role: "tool",
          text: "",
          approval: { requestId: 7, title: "Run deploy.sh" },
        },
      ],
    },
  } as unknown as HostSession;
  const running = new Map([[project, [{ summary: waiting, snapshot }]]]);
  const fleet = buildFleet(withRemoteRunning([], running, () => undefined));
  expect(fleet.running).toEqual([]);
  expect(fleet.needsYou).toHaveLength(1);
  expect(fleet.needsYou[0]).toMatchObject({ title: "Deploy", project });
  expect(fleet.needsYou[0].requests).toHaveLength(1);
  expect(remoteRunningTarget(fleet.needsYou[0].sessionId)).toEqual({
    project,
    sessionId: "host-2",
  });
  expect(remoteBusyProjects(running)).toEqual([project]);
});
