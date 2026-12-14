import { beforeEach, describe, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import {
  claimCodeGraphHint,
  codeGraphContext,
  codeGraphProjects,
  codeGraphStatusLine,
  forgetCodeGraphHint,
  pickNextDueCodeGraph,
  runCodeGraphTickOnce,
  type CodeGraphStatus,
} from "./codeGraph";
import { sharedMcpLaunches } from "../../../integrations/harness/core/sharedMcp";

const status = (
  root: string,
  over: Partial<CodeGraphStatus> = {},
): CodeGraphStatus => ({
  root,
  state: "ready",
  nodes: 10,
  edges: 20,
  communities: 3,
  updatedAt: 0,
  lastError: null,
  hasHtml: true,
  hasReport: true,
  graphId: "a".repeat(64),
  ...over,
});

const MIN = 60_000;

beforeEach(() => invoke.mockReset());

describe("code graph hint", () => {
  it("is given once per session, only to MCP-attached providers", async () => {
    invoke.mockResolvedValue("## Summary\n- 10 nodes");
    expect(await claimCodeGraphHint("s1", "/Users/me/app", "codex")).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
    expect(await claimCodeGraphHint("s1", "/Users/me/app", "claude")).toContain(
      "10 nodes",
    );
    expect(invoke).toHaveBeenCalledWith("code_graph_summary", {
      cwd: "/Users/me/app",
    });
    expect(
      await claimCodeGraphHint("s1", "/Users/me/app", "claude"),
    ).toBeNull();
    forgetCodeGraphHint("s1");
    expect(
      await claimCodeGraphHint("s1", "/Users/me/app", "vibe"),
    ).not.toBeNull();
  });

  it("skips remote projects and projects without a graph", async () => {
    expect(
      await claimCodeGraphHint("s2", "remote://box/home/me/app", "claude"),
    ).toBeNull();
    invoke.mockResolvedValueOnce(null);
    expect(
      await claimCodeGraphHint("s2", "/Users/me/app", "antigravity"),
    ).toBeNull();
    invoke.mockRejectedValueOnce(new Error("no app"));
    expect(
      await claimCodeGraphHint("s2", "/Users/me/app", "antigravity"),
    ).toBeNull();
  });

  it("names the MCP server and carries the excerpt", () => {
    const text = codeGraphContext("- 10 nodes");
    expect(text).toMatch(/^<code_graph>/);
    expect(text).toContain("`graphify` MCP server");
    expect(text).toContain("- 10 nodes");
    expect(text).toMatch(/<\/code_graph>$/);
  });
});

describe("code graph hint and the live process", () => {
  const graph = { name: "graphify", command: "/g", args: [], env: [] };

  it("stays quiet while the session's process runs without the server", async () => {
    // Launched before the graph existed: no graphify server.
    invoke.mockImplementation(async (command: string) =>
      command === "code_graph_mcp_spec" ? null : [],
    );
    await sharedMcpLaunches("/Users/me/app", "s3");
    invoke.mockImplementation(async (command: string) =>
      command === "code_graph_summary" ? "- 6 nodes" : [],
    );
    expect(
      await claimCodeGraphHint("s3", "/Users/me/app", "claude"),
    ).toBeNull();

    // Relaunched once the graph is ready: the server is there, so is the hint.
    invoke.mockImplementation(async (command: string) =>
      command === "code_graph_mcp_spec"
        ? graph
        : command === "code_graph_summary"
          ? "- 6 nodes"
          : [],
    );
    await sharedMcpLaunches("/Users/me/app", "s3");
    expect(await claimCodeGraphHint("s3", "/Users/me/app", "claude")).toBe(
      "- 6 nodes",
    );
    forgetCodeGraphHint("s3");
  });
});

describe("status line", () => {
  it("describes each state", () => {
    expect(codeGraphStatusLine(status("/p", { state: "none" }))).toBe(
      "No graph yet",
    );
    expect(
      codeGraphStatusLine(status("/p", { state: "error", lastError: "boom" })),
    ).toBe("Failed: boom");
    expect(codeGraphStatusLine(status("/p", { updatedAt: MIN }), 6 * MIN)).toBe(
      "10 nodes, 20 edges, 3 communities · 5 dk önce",
    );
  });
});

describe("auto refresh", () => {
  it("refreshes the stalest ready graph first, then the active project's first build", () => {
    const now = 100 * MIN;
    const statuses = [
      status("/fresh", { updatedAt: now - 5 * MIN }),
      status("/old", { updatedAt: now - 90 * MIN }),
      status("/older", { updatedAt: now - 95 * MIN }),
      status("/active", { state: "none" }),
    ];
    expect(
      pickNextDueCodeGraph({
        statuses,
        intervalMinutes: 30,
        activeRoot: "/active",
        now,
      }),
    ).toBe("/older");
    expect(
      pickNextDueCodeGraph({
        statuses: [statuses[0], statuses[3]],
        intervalMinutes: 30,
        activeRoot: "/active",
        now,
      }),
    ).toBe("/active");
    expect(
      pickNextDueCodeGraph({ statuses, intervalMinutes: 0, now }),
    ).toBeNull();
    expect(
      pickNextDueCodeGraph({
        statuses: [...statuses, status("/b", { state: "building" })],
        intervalMinutes: 30,
        now,
      }),
    ).toBeNull();
    const attemptedAt = new Map([["/older", now - MIN]]);
    expect(
      pickNextDueCodeGraph({ statuses, intervalMinutes: 30, now, attemptedAt }),
    ).toBe("/old");
  });

  it("builds nothing when off or Graphify is missing, and never throws", async () => {
    const build = vi.fn().mockResolvedValue(undefined);
    const deps = {
      loadSettings: vi
        .fn()
        .mockResolvedValue({ enabled: true, autoRefreshMinutes: 30 }),
      loadEnv: vi.fn().mockResolvedValue({ installed: true }),
      loadStatuses: vi.fn().mockResolvedValue([status("/p")]),
      build,
    };
    const attemptedAt = new Map<string, number>();
    expect(
      await runCodeGraphTickOnce({
        projects: ["/p"],
        attemptedAt,
        now: 60 * MIN,
        deps,
      }),
    ).toBe("/p");
    expect(build).toHaveBeenCalledWith("/p");
    expect(attemptedAt.get("/p")).toBe(60 * MIN);

    deps.loadEnv.mockResolvedValueOnce({ installed: false });
    expect(
      await runCodeGraphTickOnce({
        projects: ["/p"],
        attemptedAt: new Map(),
        now: 60 * MIN,
        deps,
      }),
    ).toBeNull();
    deps.loadSettings.mockResolvedValueOnce({
      enabled: false,
      autoRefreshMinutes: 30,
    });
    expect(
      await runCodeGraphTickOnce({
        projects: ["/p"],
        attemptedAt: new Map(),
        now: 60 * MIN,
        deps,
      }),
    ).toBeNull();
    deps.loadStatuses.mockRejectedValueOnce(new Error("down"));
    expect(
      await runCodeGraphTickOnce({
        projects: ["/p"],
        attemptedAt: new Map(),
        now: 60 * MIN,
        deps,
      }),
    ).toBeNull();
  });

  it("adds projects on connected machines only", () => {
    expect(
      codeGraphProjects(
        "remote://box/srv/b",
        [
          { path: "/Users/me/a" },
          { path: "remote://box/srv/b" },
          { path: "remote://gone/srv/c" },
        ],
        ["box"],
      ),
    ).toEqual(["remote://box/srv/b", "/Users/me/a"]);
  });

  it("refreshes machines' graphs without Graphify here, unless turned off", async () => {
    const build = vi.fn().mockResolvedValue(undefined);
    const deps = (includeRemote: boolean) => ({
      loadSettings: vi
        .fn()
        .mockResolvedValue({ enabled: true, autoRefreshMinutes: 30, includeRemote }),
      loadEnv: vi.fn().mockResolvedValue({ installed: false }),
      loadStatuses: vi.fn(async (roots: string[]) =>
        roots.map((root) => status(root)),
      ),
      build,
    });
    const projects = ["/p", "remote://box/srv/q"];
    const on = deps(true);
    expect(
      await runCodeGraphTickOnce({ projects, attemptedAt: new Map(), now: 60 * MIN, deps: on }),
    ).toBe("remote://box/srv/q");
    expect(on.loadStatuses).toHaveBeenCalledWith(["remote://box/srv/q"]);
    const off = deps(false);
    expect(
      await runCodeGraphTickOnce({ projects, attemptedAt: new Map(), now: 60 * MIN, deps: off }),
    ).toBeNull();
    expect(off.loadStatuses).not.toHaveBeenCalled();
  });

  it("describes machines that cannot build", () => {
    expect(codeGraphStatusLine(status("r", { state: "hostOffline" }))).toBe(
      "Machine is offline",
    );
    expect(
      codeGraphStatusLine(status("r", { state: "hostUnsupported" })),
    ).toContain("Update Host gerekli");
  });

  it("lists local projects only, active first, each once", () => {
    expect(
      codeGraphProjects("/Users/me/a", [
        { path: "/Users/me/a" },
        { path: "remote://box/home/me/b" },
        { path: "/Users/me/c" },
      ]),
    ).toEqual(["/Users/me/a", "/Users/me/c"]);
  });
});

describe("first build opt-in", () => {
  it("builds the open project's first graph only when the user opted in", async () => {
    const build = vi.fn().mockResolvedValue(undefined);
    const deps = (autoBuildActive: boolean) => ({
      loadSettings: vi
        .fn()
        .mockResolvedValue({
          enabled: true,
          autoRefreshMinutes: 30,
          autoBuildActive,
        }),
      loadEnv: vi.fn().mockResolvedValue({ installed: true }),
      loadStatuses: vi
        .fn()
        .mockResolvedValue([status("/a", { state: "none" })]),
      build,
    });
    const tick = (autoBuildActive: boolean) =>
      runCodeGraphTickOnce({
        projects: ["/a"],
        activeRoot: "/a",
        attemptedAt: new Map(),
        deps: deps(autoBuildActive),
      });
    expect(await tick(false)).toBeNull();
    expect(build).not.toHaveBeenCalled();
    expect(await tick(true)).toBe("/a");
    expect(build).toHaveBeenCalledWith("/a");
  });
});
