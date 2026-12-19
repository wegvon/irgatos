import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  autoReviewAppliesToTurn,
  autoReviewStatus,
  createAutoReviewController,
  isPipelineManagedSession,
  isSilentAutoReview,
  MAX_CONCURRENT_REVIEWS,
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
import type { ControlOutcome } from "../../orchestration/model/orchestration";
import {
  autoReviewSweepDone,
  idleAutoReviewIds,
  markAutoReviewSweepDone,
} from "./silentAutoReview";

const changedDiff = async () => ({
  base: "main",
  head: "feat",
  summary: "src/a.ts | 1 +",
  patch: "+const x = 1;",
  changedFiles: ["src/a.ts"],
  truncated: false,
});

const review = (verdict: string) => {
  const findings =
    verdict === "APPROVE"
      ? "[]"
      : '[{"severity":"high","file":"a.ts","line":1,"issue":"x"}]';
  return {
    status: "completed" as const,
    text: `\`\`\`irgat-review\n{"verdict":"${verdict}","summary":"s","findings":${findings}}\n\`\`\``,
  };
};

const turn = (sessionId: string) => ({
  sessionId,
  turn: 1,
  projectCwd: "/work/app",
  workCwd: "/work/app",
  title: "Work",
  bounce: false,
});

/** A host whose reviewer turns finish only when the test says so. */
function manualHost() {
  const added: string[] = [];
  const archived: string[] = [];
  const pending = new Map<string, (outcome: ControlOutcome) => void>();
  const silentDuringRun: boolean[] = [];
  const host: PipelineAgentHost = {
    add: (s) => {
      added.push(s.id);
    },
    run: (id) =>
      new Promise((resolve) => {
        silentDuringRun.push(isSilentAutoReview(id));
        pending.set(id, resolve);
      }),
    archive: vi.fn(async (id: string) => {
      archived.push(id);
    }),
  };
  const finish = (id: string, outcome: ControlOutcome) => {
    pending.get(id)!(outcome);
    pending.delete(id);
  };
  return { host, added, archived, pending, finish, silentDuringRun };
}

const flushAsync = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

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
    expect(submitPatch).toHaveBeenCalledWith("chat-2", expect.any(String), "medium");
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

  it.each<[string, ControlOutcome | "throw", string]>([
    ["APPROVE", review("APPROVE"), "approved"],
    ["CHANGES_REQUESTED", review("CHANGES_REQUESTED"), "patching"],
    ["needs_attention", review("CHANGES_REQUESTED"), "needs_attention"],
    ["error", { status: "failed", text: "", error: "boom" }, "error"],
    ["throw", "throw", "error"],
  ])(
    "runs the reviewer silently and archives it after %s",
    async (label, outcome, state) => {
      saveSessionAutoReview("chat", "on");
      const archive = vi.fn(async () => undefined);
      let silentWhileRunning = false;
      const added: string[] = [];
      const host: PipelineAgentHost = {
        add: (s) => {
          added.push(s.id);
        },
        run: vi.fn(async (id: string) => {
          silentWhileRunning = isSilentAutoReview(id);
          if (outcome === "throw") throw new Error("crashed");
          return outcome;
        }),
        archive,
      };
      const ctrl = createAutoReviewController({
        submitPatch: vi.fn(),
        getHost: () => host,
        getSettings: () => ({
          ...defaultCodePipelineSettings(),
          maxPatchRounds: label === "needs_attention" ? 0 : 2,
        }),
        getReviewDiff: changedDiff,
      });
      await ctrl.afterTurn(turn("chat"));
      expect(silentWhileRunning).toBe(true);
      expect(archive).toHaveBeenCalledExactlyOnceWith(added[0]);
      expect(isSilentAutoReview(added[0])).toBe(false);
      expect(isPipelineManagedSession(added[0])).toBe(true);
      expect(autoReviewStatus("chat")).toMatchObject({ state });
      if (state !== "error")
        expect(autoReviewStatus("chat")).toMatchObject({
          reviewerSessionId: added[0],
        });
    },
  );

  it("archives a reviewer whose chat was stopped mid-review", async () => {
    saveSessionAutoReview("chat", "on");
    const h = manualHost();
    const ctrl = createAutoReviewController({
      submitPatch: vi.fn(),
      getHost: () => h.host,
      getSettings: defaultCodePipelineSettings,
      getReviewDiff: changedDiff,
    });
    const done = ctrl.afterTurn(turn("chat"));
    await flushAsync();
    ctrl.stop("chat");
    h.finish(h.added[0], review("APPROVE"));
    await done;
    expect(h.archived).toEqual([h.added[0]]);
    expect(autoReviewStatus("chat")).toBeUndefined();
  });

  it(`runs at most ${MAX_CONCURRENT_REVIEWS} reviewers at once, in order`, async () => {
    for (const id of ["a", "b", "c"]) saveSessionAutoReview(id, "on");
    const h = manualHost();
    const ctrl = createAutoReviewController({
      submitPatch: vi.fn(),
      getHost: () => h.host,
      getSettings: defaultCodePipelineSettings,
      getReviewDiff: changedDiff,
    });
    const runs = ["a", "b", "c"].map((id) => ctrl.afterTurn(turn(id)));
    await flushAsync();
    expect(h.added).toHaveLength(2);
    expect(h.pending.size).toBe(2);
    expect(autoReviewStatus("c")).toMatchObject({ state: "reviewing", queued: true });
    expect(autoReviewStatus("a")).not.toHaveProperty("queued");

    h.finish(h.added[0], review("APPROVE"));
    await flushAsync();
    expect(h.archived).toEqual([h.added[0]]);
    expect(h.added).toHaveLength(3);
    expect(h.pending.size).toBe(2);

    h.finish(h.added[1], review("APPROVE"));
    h.finish(h.added[2], review("APPROVE"));
    await Promise.all(runs);
    expect(h.silentDuringRun).toEqual([true, true, true]);
    expect(h.archived).toHaveLength(3);
    expect(autoReviewStatus("c")).toMatchObject({ state: "approved" });
  });

  it("skips a queued review that is stopped or superseded before its slot", async () => {
    for (const id of ["a", "b", "c", "d"]) saveSessionAutoReview(id, "on");
    const h = manualHost();
    const ctrl = createAutoReviewController({
      submitPatch: vi.fn(),
      getHost: () => h.host,
      getSettings: defaultCodePipelineSettings,
      getReviewDiff: changedDiff,
    });
    const first = [ctrl.afterTurn(turn("a")), ctrl.afterTurn(turn("b"))];
    const queuedC = ctrl.afterTurn(turn("c"));
    const queuedD = ctrl.afterTurn(turn("d"));
    await flushAsync();
    expect(h.added).toHaveLength(2);

    // Stopped while waiting: settles at once, never spawns.
    ctrl.stop("c");
    await queuedC;
    expect(autoReviewStatus("c")).toBeUndefined();
    // Superseded by a new user turn while waiting.
    ctrl.noteUserTurn("d");
    await queuedD;

    h.finish(h.added[0], review("APPROVE"));
    h.finish(h.added[1], review("APPROVE"));
    await Promise.all(first);
    expect(h.added).toHaveLength(2);
    expect(h.archived).toHaveLength(2);

    // Both slots were returned: a later review still starts.
    saveSessionAutoReview("e", "on");
    const later = ctrl.afterTurn(turn("e"));
    await flushAsync();
    expect(h.added).toHaveLength(3);
    h.finish(h.added[2], review("APPROVE"));
    await later;
  });
});

describe("cleanup of reviewer chats left by older builds", () => {
  it("picks only idle, unarchived Auto Review rows", () => {
    const rows = [
      { id: "r1", title: "Auto Review #1: Fix login" },
      { id: "r2", title: "Auto Review #12: Parser" },
      { id: "r3", title: "Auto Review #2: Old", archived: true },
      { id: "busy", title: "Auto Review #1: Running" },
      { id: "chat", title: "Fix the Auto Review #1: bar" },
      { id: "plain", title: "Auto Review notes" },
    ];
    expect(idleAutoReviewIds(rows, (id) => id === "busy")).toEqual(["r1", "r2"]);
  });

  it("unhides a reviewer whose archive failed, so it is kept as a chat", async () => {
    saveSessionAutoReview("chat", "on");
    const added: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const host: PipelineAgentHost = {
      add: (s) => {
        added.push(s.id);
      },
      run: async () => review("APPROVE"),
      archive: async () => {
        throw new Error("disk full");
      },
    };
    const ctrl = createAutoReviewController({
      submitPatch: vi.fn(),
      getHost: () => host,
      getSettings: defaultCodePipelineSettings,
      getReviewDiff: changedDiff,
    });
    await ctrl.afterTurn(turn("chat"));
    expect(isSilentAutoReview(added[0])).toBe(false);
    expect(autoReviewStatus("chat")).toMatchObject({ state: "approved" });
    warn.mockRestore();
  });
});

describe("one-time sweep record", () => {
  it("is set only when marked done, per project", () => {
    localStorage.clear();
    expect(autoReviewSweepDone("/work/app")).toBe(false);
    markAutoReviewSweepDone("/work/app");
    expect(autoReviewSweepDone("/work/app")).toBe(true);
    expect(autoReviewSweepDone("/work/other")).toBe(false);
  });
});

describe("Auto Review and open questions", () => {
  const turn = {
    completed: true,
    sessionId: "chat-q",
    ephemeral: false,
    inboxAsk: false,
    habitRun: false,
    managed: false,
    appRequest: false,
    plan: false,
    orchestration: false,
  };

  it("waits while the turn ended on a question, then reviews the answered turn", () => {
    expect(autoReviewAppliesToTurn({ ...turn, awaitingAnswer: true })).toBe(false);
    expect(autoReviewAppliesToTurn({ ...turn, awaitingAnswer: false })).toBe(true);
  });
});
