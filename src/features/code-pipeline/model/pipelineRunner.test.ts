import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  mergePipelinePr,
  runCodePipeline,
  type PipelineAgentHost,
  type PipelineOps,
} from "./pipelineRunner";
import {
  defaultCodePipelineSettings,
  resetCodePipelineSettingsCache,
} from "./pipelineSettings";
import { getPipelineRun, resetPipelineStoreCache } from "./pipelineStore";

function createMockOps(overrides: Partial<PipelineOps> = {}): PipelineOps {
  return {
    createWorktree: vi.fn(async (_cwd, branch) => ({
      path: `/tmp/wt/${branch}`,
      branch,
    })),
    prepareWorktreeEnv: vi.fn(async () => {}),
    removeWorktree: vi.fn(async () => {}),
    getReviewDiff: vi.fn(async () => ({
      base: "main",
      head: "irgat/fix-1",
      summary: "src/app.ts | 4 ++--",
      patch: "diff --git a/src/app.ts b/src/app.ts\n+const ok = true;",
      changedFiles: ["src/app.ts"],
      truncated: false,
    })),
    runCheck: vi.fn(async () => ({
      status: "passed" as const,
      exitCode: 0,
      output: "ok",
      truncated: 0,
      durationMs: 250,
    })),
    cancelCheck: vi.fn(async () => {}),
    stageAll: vi.fn(async () => ({ paths: ["src/app.ts"] })),
    commit: vi.fn(async () => ({ sha: "abc1234" })),
    push: vi.fn(async () => {}),
    prStatus: vi.fn(async () => null),
    prCreate: vi.fn(async () => "https://github.com/acme/web/pull/99"),
    getGithubRepo: vi.fn(async () => "acme/web"),
    prAction: vi.fn(async () => ({ state: "MERGED" })),
    getGithubPrDiff: vi.fn(async () => ({
      patch: "+change",
      truncated: false,
      files: [{ path: "src/app.ts" }],
    })),
    getGithubWorkItemDetails: vi.fn(async () => ({
      title: "Issue title",
      body: "Issue body",
    })),
    postGithubComment: vi.fn(async () => {}),
    notify: vi.fn(async () => {}),
    ...overrides,
  };
}

describe("code-pipeline runner", () => {
  beforeEach(() => {
    localStorage.clear();
    resetCodePipelineSettingsCache();
    resetPipelineStoreCache();
  });

  it("runs Build -> Verify -> Review (CHANGES_REQUESTED) -> Patch -> Review (APPROVE) -> Auto PR -> 1-Click Merge", async () => {
    const addedSessions: { id: string; harness: string }[] = [];
    let reviewTurnCount = 0;
    const host: PipelineAgentHost = {
      add: (session) => {
        addedSessions.push({ id: session.id, harness: session.harness });
      },
      run: vi.fn(async (sessionId, prompt) => {
        if (prompt.includes("Blind Judge") || prompt.includes("Reviewer Irgat")) {
          reviewTurnCount += 1;
          if (reviewTurnCount === 1) {
            return {
              status: "completed" as const,
              text: '```irgat-review\n{"verdict":"CHANGES_REQUESTED","score":6.8,"dqReasons":[],"summary":"Missing null check","findings":[{"severity":"high","file":"src/app.ts","line":10,"issue":"Missing null check","suggestion":"Check null"}]}\n```',
            };
          }
          return {
            status: "completed" as const,
            text: '```irgat-review\n{"verdict":"APPROVE","score":9.2,"dqReasons":[],"summary":"Null check fixed, looks great.","findings":[]}\n```',
          };
        }
        return {
          status: "completed" as const,
          text: `Completed turn for ${sessionId}`,
        };
      }),
    };

    const settings = {
      ...defaultCodePipelineSettings(),
      builder: { harness: "claude" as const, model: "claude-sonnet-4-6", modelSettings: {} },
      reviewer: { harness: "antigravity" as const, model: "gemini-3-pro", modelSettings: {} },
      verificationCommand: "npm test",
      maxPatchRounds: 2,
      autoCreatePr: true,
      mergeMethod: "squash" as const,
    };
    const ops = createMockOps();

    const result = await runCodePipeline(
      {
        title: "Fix auth crash",
        instruction: "Handle null user safely",
        projectCwd: "/work/web",
        settings,
      },
      host,
      ops,
    );

    expect(result.status).toBe("ready_to_merge");
    expect(result.round).toBe(2);
    expect(result.reviews).toHaveLength(2);
    expect(result.reviews[0]?.verdict).toBe("CHANGES_REQUESTED");
    expect(result.reviews[1]?.verdict).toBe("APPROVE");
    expect(result.pr?.number).toBe(99);
    expect(result.pr?.url).toBe("https://github.com/acme/web/pull/99");
    expect(addedSessions.some((s) => s.harness === "claude")).toBe(true);
    expect(addedSessions.some((s) => s.harness === "antigravity")).toBe(true);
    expect(ops.prCreate).toHaveBeenCalledTimes(1);
    expect(ops.notify).toHaveBeenCalledTimes(1);

    // Now test 1-click Merge!
    const merged = await mergePipelinePr(result.id, "squash", ops);
    expect(merged.status).toBe("merged");
    expect(merged.pr?.state).toBe("merged");
    expect(ops.prAction).toHaveBeenCalledWith("/work/web", "acme/web", 99, "squash");
    expect(ops.removeWorktree).toHaveBeenCalledTimes(1);
    expect(getPipelineRun(result.id)?.status).toBe("merged");
  });

  it("stops with needs_attention when max patch rounds are exhausted", async () => {
    const host: PipelineAgentHost = {
      add: () => {},
      run: vi.fn(async (_id, prompt) => {
        if (prompt.includes("Blind Judge") || prompt.includes("Reviewer Irgat")) {
          return {
            status: "completed" as const,
            text: '```irgat-review\n{"verdict":"CHANGES_REQUESTED","score":5.5,"dqReasons":["Failing edge case"],"summary":"Still broken","findings":[{"severity":"high","issue":"Still broken"}]}\n```',
          };
        }
        return { status: "completed" as const, text: "Tried fixing" };
      }),
    };
    const ops = createMockOps();
    const settings = {
      ...defaultCodePipelineSettings(),
      maxPatchRounds: 1,
      autoCreatePr: true,
    };

    const result = await runCodePipeline(
      {
        title: "Hard bug",
        instruction: "Fix it",
        projectCwd: "/work/web",
        settings,
      },
      host,
      ops,
    );

    expect(result.status).toBe("needs_attention");
    expect(result.reviews).toHaveLength(2);
    expect(ops.prCreate).not.toHaveBeenCalled();
    expect(ops.notify).toHaveBeenCalledTimes(1);
  });

  it("runs remote Builder on remote host and Reviewer locally on Mac (e.g. claude-ekin -> Antigravity)", async () => {
    const addedSessions: { cwd: string; worktreeCwd?: string }[] = [];
    const host: PipelineAgentHost = {
      add: (session) => {
        addedSessions.push({ cwd: session.cwd, worktreeCwd: session.worktreeCwd });
      },
      run: vi.fn(async (_id, prompt) => {
        if (prompt.includes("Blind Judge") || prompt.includes("Reviewer Irgat")) {
          return {
            status: "completed" as const,
            text: '```irgat-review\n{"verdict":"APPROVE","score":9.1,"dqReasons":[],"summary":"Looks good on remote.","findings":[]}\n```',
          };
        }
        return { status: "completed" as const, text: "unexpected" };
      }),
    };
    const remoteProject = "remote://claude-ekin/home/ekin/app";
    const remoteWorktree = "remote://claude-ekin/home/ekin/app-worktrees/wt-irgat-remote";
    const runRemoteBuild = vi.fn(async () => ({
      sessionId: "remote-sess-1",
      machineId: "machine-ekin",
      outcome: { status: "completed" as const, text: "Implemented on remote" },
    }));
    const ops = createMockOps({
      createWorktree: vi.fn(async (_cwd, branch) => ({
        path: remoteWorktree,
        branch,
      })),
      runRemoteBuild,
      getLocalHome: async () => "/Users/boss",
    });

    const result = await runCodePipeline(
      {
        title: "Remote fix",
        instruction: "Fix remote worker",
        projectCwd: remoteProject,
        settings: defaultCodePipelineSettings(),
      },
      host,
      ops,
    );

    expect(result.status).toBe("ready_to_merge");
    expect(result.worktreeCwd).toBe(remoteWorktree);
    expect(result.builderSessionId).toBe("remote-sess-1");
    expect(runRemoteBuild).toHaveBeenCalledWith(
      expect.objectContaining({
        projectCwd: remoteProject,
        worktreeCwd: remoteWorktree,
      }),
    );
    // Reviewer runs locally on Mac with an absolute home path (Local Engine rejects "~")
    expect(addedSessions).toHaveLength(1);
    expect(addedSessions[0]).toEqual({ cwd: "/Users/boss", worktreeCwd: undefined });
    expect(ops.prCreate).toHaveBeenCalledWith(
      remoteWorktree,
      expect.any(String),
      expect.any(String),
      "main",
      expect.stringContaining("irgat/"),
      "acme/web",
    );
  });
});
