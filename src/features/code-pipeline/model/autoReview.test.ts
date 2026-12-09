import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  autoReviewStatus,
  createAutoReviewController,
  isPipelineManagedSession,
  loadProjectAutoReview,
  loadSessionAutoReview,
  markPipelineManagedSession,
  resetAutoReviewStateForTests,
  resolveAutoReview,
  saveProjectAutoReview,
  saveSessionAutoReview,
} from "./autoReview";
import {
  defaultCodePipelineSettings,
  resetCodePipelineSettingsCache,
} from "./pipelineSettings";
import type { PipelineAgentHost } from "./pipelineRunner";

describe("per-chat & per-project Auto Review", () => {
  beforeEach(() => {
    localStorage.clear();
    resetCodePipelineSettingsCache();
    resetAutoReviewStateForTests();
  });

  it("inherits project default and lets individual chats override on/off", () => {
    expect(loadProjectAutoReview("/work/app")).toBe(false);
    expect(resolveAutoReview(false, "inherit")).toBe(false);

    saveProjectAutoReview("/work/app", true);
    expect(loadProjectAutoReview("/work/app")).toBe(true);
    expect(resolveAutoReview(true, "inherit")).toBe(true);

    saveSessionAutoReview("s1", "off");
    expect(loadSessionAutoReview("s1")).toBe("off");
    expect(resolveAutoReview(true, "off")).toBe(false);

    saveSessionAutoReview("s1", "on");
    expect(resolveAutoReview(false, "on")).toBe(true);
  });

  it("skips plain Q&A turns with no git diff at zero LLM cost", async () => {
    saveProjectAutoReview("/work/app", true);
    const hostRun = vi.fn();
    const submitPatch = vi.fn();
    const host: PipelineAgentHost = { add: vi.fn(), run: hostRun };
    const ctrl = createAutoReviewController({
      submitPatch,
      getHost: () => host,
      getSettings: defaultCodePipelineSettings,
      getReviewDiff: async () => ({
        base: "main",
        head: "main",
        summary: "",
        patch: "",
        changedFiles: [],
        truncated: false,
      }),
    });

    await ctrl.afterTurn({
      sessionId: "chat-1",
      turn: 1,
      projectCwd: "/work/app",
      workCwd: "/work/app",
      title: "Explain auth",
      bounce: false,
    });

    expect(hostRun).not.toHaveBeenCalled();
    expect(submitPatch).not.toHaveBeenCalled();
    expect(autoReviewStatus("chat-1")).toBeUndefined();
  });

  it("reviews changed code, bounces findings to patch, then approves on second round", async () => {
    saveSessionAutoReview("chat-2", "on");
    const submitPatch = vi.fn();
    const added: string[] = [];
    let calls = 0;
    const host: PipelineAgentHost = {
      add: (s) => {
        added.push(s.id);
      },
      run: vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          return {
            status: "completed" as const,
            text: '```irgat-review\n{"verdict":"CHANGES_REQUESTED","summary":"Handle empty list","findings":[{"severity":"high","file":"src/a.ts","line":5,"issue":"crashes on empty list"}]}\n```',
          };
        }
        return {
          status: "completed" as const,
          text: '```irgat-review\n{"verdict":"APPROVE","summary":"Fixed cleanly","findings":[]}\n```',
        };
      }),
    };

    const ctrl = createAutoReviewController({
      submitPatch,
      getHost: () => host,
      getSettings: () => ({ ...defaultCodePipelineSettings(), maxPatchRounds: 2 }),
      getReviewDiff: async () => ({
        base: "main",
        head: "feat",
        summary: "src/a.ts | 2 +-",
        patch: calls === 0 ? "+const x = arr[0].id;" : "+const x = arr[0]?.id;",
        changedFiles: ["src/a.ts"],
        truncated: false,
      }),
    });

    // Round 1: finds issue -> bounces patch back to chat-2
    await ctrl.afterTurn({
      sessionId: "chat-2",
      turn: 1,
      projectCwd: "/work/app",
      workCwd: "/work/app",
      title: "Refactor parser",
      bounce: false,
    });

    expect(submitPatch).toHaveBeenCalledTimes(1);
    expect(autoReviewStatus("chat-2")).toMatchObject({
      state: "patching",
      reviewerSessionId: added[0],
    });
    expect(added.every((id) => isPipelineManagedSession(id))).toBe(true);

    // Round 2 (after patch bounce): approves!
    await ctrl.afterTurn({
      sessionId: "chat-2",
      turn: 2,
      projectCwd: "/work/app",
      workCwd: "/work/app",
      title: "Refactor parser",
      bounce: true,
    });

    expect(autoReviewStatus("chat-2")).toMatchObject({
      state: "approved",
      round: 2,
      summary: "Fixed cleanly",
      reviewerSessionId: added[1],
    });

    // Guard check: manually marked session is skipped
    markPipelineManagedSession("pipe-99");
    expect(isPipelineManagedSession("pipe-99")).toBe(true);
  });
});
