import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../../connections/model/connections", () => ({
  loadRemoteSession: vi.fn(),
  remoteRequest: vi.fn(),
}));
vi.mock("../../connections/model/remoteProjects", async (original) => ({
  ...(await original<typeof import("../../connections/model/remoteProjects")>()),
  remoteProjectsOn: vi.fn(),
}));
vi.mock("../../connections/model/remoteAgentSessions", async (original) => ({
  ...(await original<typeof import("../../connections/model/remoteAgentSessions")>()),
  listRemoteAgentSessions: vi.fn(),
}));

import { invoke } from "@tauri-apps/api/core";
import { loadRemoteSession } from "../../connections/model/connections";
import type { HostSession } from "../../connections/model/protocol";
import { listRemoteAgentSessions } from "../../connections/model/remoteAgentSessions";
import { remoteProjectsOn } from "../../connections/model/remoteProjects";
import { newSession } from "../../sessions/model/session";
import { appRemoteHost, remoteWebSession, hostRefused } from "./remote";

const KEY = "remote://env-1/home/t/api";
const UNREACHABLE = "Machine is unreachable. Check the host and SSH tunnel, then reconnect.";
const TIMED_OUT = "The host request did not complete. Retry to confirm its result.";
const machine = { id: "m1", name: "boss", endpoint: "", environmentId: "env-1" };

function hostSession(id: string, revision: number): HostSession {
  return {
    session: { ...newSession("codex", "/home/t/api", "gpt"), id, title: `Chat ${revision}` },
    projectId: "p1",
    revision,
    status: "idle",
    updatedAt: revision,
  };
}

function farMachine() {
  vi.mocked(invoke).mockReset().mockResolvedValue([machine]);
  vi.mocked(remoteProjectsOn).mockReset().mockReturnValue([{ key: KEY, environmentId: "env-1", projectId: "p1", cwd: "/home/t/api" }]);
  vi.mocked(listRemoteAgentSessions).mockReset().mockResolvedValue([
    { id: "far", title: "Chat", harness: "codex", model: "gpt", busy: false, hasDraft: false, archived: false },
  ]);
  let revision = 0;
  vi.mocked(loadRemoteSession).mockReset().mockImplementation(async (_machine, id) => hostSession(id, ++revision));
}

describe("remote chats", () => {
  it("shows a remote chat like a local one, without hidden or draft turns", () => {
    const session = {
      ...newSession("codex", "remote://env-1/home/t/api", "gpt"),
      id: "far",
      title: "Deploy",
      busy: true,
      blocks: [
        { id: "a", role: "user" as const, text: "deploy" },
        { id: "b", role: "user" as const, text: "nudge", internal: true },
        { id: "c", role: "user" as const, text: "later", draft: true },
        { id: "d", role: "assistant" as const, text: "on it" },
      ],
    };
    const web = remoteWebSession(session, "boss · api");
    expect(web).toMatchObject({ id: "far", title: "Deploy", projectLabel: "boss · api", busy: true, omitted: 0, deletable: false });
    expect(web.blocks.map((b) => b.id)).toEqual(["a", "d"]);
  });

  it("syncs each refresh from the chat's last snapshot", async () => {
    farMachine();
    const host = appRemoteHost();
    await host.chats();
    await host.chats();
    const calls = vi.mocked(loadRemoteSession).mock.calls;
    expect(calls[0]).toEqual(["m1", "far", undefined]);
    expect(calls[1]).toEqual(["m1", "far", expect.objectContaining({ revision: 1 })]);
  });

  it("keeps the last chats of a machine that can't be read right now", async () => {
    farMachine();
    const host = appRemoteHost();
    const first = await host.chats();
    expect(first.map((chat) => chat.sessionId)).toEqual(["far"]);

    vi.mocked(listRemoteAgentSessions).mockRejectedValueOnce(new Error(UNREACHABLE));
    await expect(host.chats()).resolves.toEqual(first);
    vi.mocked(loadRemoteSession).mockRejectedValueOnce(new Error(TIMED_OUT));
    await expect(host.chats()).resolves.toEqual(first);
    vi.mocked(invoke).mockRejectedValueOnce(new Error("offline"));
    await expect(host.chats()).rejects.toThrow("offline");
    // The kept chat still syncs from its last snapshot once the machine answers.
    await host.chats();
    expect(vi.mocked(loadRemoteSession).mock.calls.at(-1)).toEqual(["m1", "far", expect.objectContaining({ revision: 1 })]);
  });

  it("drops chats only when the machine says so or is removed", async () => {
    farMachine();
    const host = appRemoteHost();
    await host.chats();
    vi.mocked(listRemoteAgentSessions).mockResolvedValueOnce([]);
    await expect(host.chats()).resolves.toEqual([]);

    await host.chats();
    vi.mocked(invoke).mockResolvedValueOnce([]);
    await expect(host.chats()).resolves.toEqual([]);
    await host.chats();
    expect(vi.mocked(loadRemoteSession).mock.calls.at(-1)).toEqual(["m1", "far", undefined]);
  });

  it("drops kept chats when the host refuses, as after a revoked credential", async () => {
    farMachine();
    const host = appRemoteHost();
    await host.chats();
    vi.mocked(listRemoteAgentSessions).mockRejectedValueOnce(new Error("Host returned HTTP 401"));
    await expect(host.chats()).resolves.toEqual([]);

    await host.chats();
    vi.mocked(loadRemoteSession).mockRejectedValueOnce(new Error("Host rejected request: Unauthorized"));
    await expect(host.chats()).resolves.toEqual([]);
    await host.chats();
    expect(vi.mocked(loadRemoteSession).mock.calls.at(-1)).toEqual(["m1", "far", undefined]);
  });

  it("tells a failed trip from a host's answer", () => {
    for (const message of [
      UNREACHABLE,
      TIMED_OUT,
      "SSH timed out. Open Settings → Connections and reconnect to authenticate.",
      "SSH connection failed: Connection refused. Open Settings → Connections and reconnect to check access.",
      "Host returned HTTP 503",
      "Host returned HTTP 429",
      "Session transfer ended early",
    ])
      expect(hostRefused(new Error(message)), message).toBe(false);
    for (const message of [
      "Host returned HTTP 401",
      "Host returned HTTP 403",
      "Host rejected request: Unauthorized",
      "Host identity changed. Add this machine again before continuing.",
      "Machine is no longer connected",
    ])
      expect(hostRefused(new Error(message)), message).toBe(true);
  });
});
