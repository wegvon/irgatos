import { beforeEach, describe, expect, it } from "vitest";
import {
  PIPELINE_COMMENT_MARKER,
  REVIEW_PROMPT_MAX_FILES,
  buildGithubReplyComment,
  buildPipelineBranchName,
  buildReviewerPrompt,
  formatScoreProgression,
  isAllowedGithubAuthor,
  parseGithubCommand,
  parseReviewVerdict,
} from "./pipelinePrompts";
import {
  defaultCodePipelineSettings,
  loadCodePipelineSettings,
  resetCodePipelineSettingsCache,
  saveCodePipelineSettings,
} from "./pipelineSettings";
import {
  createPipelineRun,
  getPipelineRun,
  hasSeenGithubComment,
  isRepoCommentWatcherInitialized,
  loadPipelineRuns,
  markGithubCommentsSeen,
  markRepoCommentWatcherInitialized,
  resetPipelineStoreCache,
  updatePipelineRun,
} from "./pipelineStore";

describe("code-pipeline settings", () => {
  beforeEach(() => {
    localStorage.clear();
    resetCodePipelineSettingsCache();
  });

  it("loads defaults and persists custom builder/reviewer models", () => {
    const defaults = defaultCodePipelineSettings();
    expect(defaults.autoCreatePr).toBe(true);
    expect(defaults.mergeMethod).toBe("squash");
    expect(defaults.maxPatchRounds).toBe(2);

    const saved = saveCodePipelineSettings({
      ...defaults,
      builder: { harness: "claude", model: "claude-opus-4-6", modelSettings: { effort: "high" } },
      reviewer: { harness: "antigravity", model: "gemini-3-pro", modelSettings: {} },
      maxPatchRounds: 3,
      mergeMethod: "rebase",
      githubTrigger: {
        ...defaults.githubTrigger,
        enabled: true,
        allowedAuthors: ["@Turel", "turel"],
        pollIntervalSeconds: 45,
      },
    });
    expect(saved).toBe(true);

    resetCodePipelineSettingsCache();
    const loaded = loadCodePipelineSettings();
    expect(loaded.builder.harness).toBe("claude");
    expect(loaded.builder.model).toBe("claude-opus-4-6");
    expect(loaded.reviewer.harness).toBe("antigravity");
    expect(loaded.reviewer.model).toBe("gemini-3-pro");
    expect(loaded.maxPatchRounds).toBe(3);
    expect(loaded.mergeMethod).toBe("rebase");
    expect(loaded.githubTrigger.enabled).toBe(true);
    expect(loaded.githubTrigger.allowedAuthors).toEqual(["Turel"]);
    expect(loaded.githubTrigger.pollIntervalSeconds).toBe(45);
  });
});

describe("code-pipeline prompts & parsers", () => {
  it("keeps the reviewer prompt bounded for a branch with hundreds of files", () => {
    const changedFiles = Array.from({ length: 700 }, (_, i) => `src/file-${i}.ts`);
    const prompt = buildReviewerPrompt({
      title: "Huge drift",
      instruction: "Review it",
      diff: {
        base: "main",
        head: "feature",
        summary: "x | 1 +\n".repeat(5_000),
        patch: "+line\n".repeat(20_000),
        changedFiles,
        truncated: false,
      },
      round: 1,
      maxRounds: 3,
    });
    expect(prompt.length).toBeLessThan(55_000);
    expect(prompt).toContain(`Changed files (700)`);
    expect(prompt).toContain(`and ${700 - REVIEW_PROMPT_MAX_FILES} more`);
    expect(prompt).not.toContain("src/file-699.ts");
    expect(prompt).toContain("summary truncated");
    expect(prompt).toContain("Unified diff (truncated");
    expect(prompt).toContain("irgat-review");
  });

  it("leaves a small review prompt untouched", () => {
    const prompt = buildReviewerPrompt({
      title: "Small",
      instruction: "Review it",
      diff: {
        base: "main",
        head: "feature",
        summary: "a.ts | 1 +",
        patch: "+one",
        changedFiles: ["a.ts"],
        truncated: false,
      },
      round: 1,
      maxRounds: 3,
    });
    expect(prompt).toContain("Changed files (1): a.ts\n");
    expect(prompt).toContain("Unified diff:\n```diff\n+one\n```");
    expect(prompt).not.toContain("omitted");
  });
  it("parses fenced irgat-review APPROVE and CHANGES_REQUESTED verdicts", () => {
    const approved = parseReviewVerdict(`
Looks clean!
\`\`\`irgat-review
{"verdict": "APPROVE", "summary": "All checks pass.", "findings": []}
\`\`\`
`);
    expect(approved.verdict).toBe("APPROVE");
    expect(approved.summary).toBe("All checks pass.");
    expect(approved.findings).toEqual([]);

    const changes = parseReviewVerdict(`
Found an issue.
\`\`\`irgat-review
{
  "verdict": "CHANGES_REQUESTED",
  "summary": "Null pointer risk in auth middleware.",
  "findings": [
    {"severity": "high", "file": "src/auth.ts", "line": 42, "issue": "user may be undefined", "suggestion": "guard null user"}
  ]
}
\`\`\`
`);
    expect(changes.verdict).toBe("CHANGES_REQUESTED");
    expect(changes.findings).toHaveLength(1);
    expect(changes.findings[0]).toMatchObject({
      severity: "high",
      file: "src/auth.ts",
      line: 42,
    });
  });

  it("downgrades APPROVE with high-severity findings to CHANGES_REQUESTED", () => {
    const verdict = parseReviewVerdict(`
\`\`\`irgat-review
{"verdict": "APPROVE", "summary": "Almost ok", "findings": [{"severity": "high", "issue": "SQL injection"}]}
\`\`\`
`);
    expect(verdict.verdict).toBe("CHANGES_REQUESTED");
  });

  it("enforces Kaggle-Lite Hard DQ gates and target score bar strictly", () => {
    // Hard DQ forces score=0 and CHANGES_REQUESTED even if model wrote APPROVE
    const dq = parseReviewVerdict(
      `\`\`\`irgat-review
{"verdict": "APPROVE", "score": 9.2, "dqReasons": ["Leftover TODO stub in payment handler"], "summary": "Mostly fine", "findings": []}
\`\`\``,
      8.5,
    );
    expect(dq.verdict).toBe("CHANGES_REQUESTED");
    expect(dq.score).toBe(0);
    expect(dq.dqReasons).toEqual(["Leftover TODO stub in payment handler"]);

    // Below targetScore (8.2 < 8.5) forces CHANGES_REQUESTED
    const low = parseReviewVerdict(
      `\`\`\`irgat-review
{"verdict": "APPROVE", "axes": {"correctness": 8.0, "quality": 8.0, "safety": 8.5, "tests": 8.5}, "dqReasons": [], "summary": "Decent", "findings": []}
\`\`\``,
      8.5,
    );
    expect(low.score).toBe(8.2);
    expect(low.verdict).toBe("CHANGES_REQUESTED");

    // Passing score >= 8.5 with 0 DQs approves
    const pass = parseReviewVerdict(
      `\`\`\`irgat-review
{"verdict": "APPROVE", "score": 9.1, "dqReasons": [], "summary": "Solid", "findings": []}
\`\`\``,
      8.5,
    );
    expect(pass.verdict).toBe("APPROVE");
    expect(pass.score).toBe(9.1);

    expect(
      formatScoreProgression([
        { round: 1, score: 0, dqReasons: ["TODO"] },
        { round: 2, score: 9.1, dqReasons: [] },
      ]),
    ).toBe("T1: DQ → T2: 9.1 / 10");
  });

  it("parses /irgat commands while ignoring quoted lines and self comments", () => {
    expect(parseGithubCommand("/irgat fix the dark mode contrast")).toEqual({
      mode: "implement",
      instruction: "fix the dark mode contrast",
      raw: "/irgat fix the dark mode contrast",
    });

    expect(parseGithubCommand("/irgat review")).toEqual({
      mode: "review",
      instruction: "review",
      raw: "/irgat review",
    });

    expect(parseGithubCommand("> /irgat old quoted command\nThanks!")).toBeNull();
    expect(
      parseGithubCommand(`/irgat do something\n${PIPELINE_COMMENT_MARKER}`),
    ).toBeNull();
  });

  it("enforces GitHub author allowlist strictly", () => {
    expect(isAllowedGithubAuthor("turel", [], "turel")).toBe(true);
    expect(isAllowedGithubAuthor("stranger", [], "turel")).toBe(false);
    expect(isAllowedGithubAuthor("stranger", [], undefined)).toBe(false);
    expect(isAllowedGithubAuthor("Turel", ["turel"], "other")).toBe(true);
  });

  it("embeds anti-loop marker in generated GitHub replies", () => {
    const body = buildGithubReplyComment({
      status: "ready_to_merge",
      summary: "Done",
      prUrl: "https://github.com/acme/web/pull/5",
      rounds: 2,
    });
    expect(body).toContain(PIPELINE_COMMENT_MARKER);
    expect(parseGithubCommand(body)).toBeNull();
    expect(buildPipelineBranchName("Fix Türkçe Başlık!", "abc12399")).toBe(
      "irgat/fix-turkce-baslik-abc123",
    );
  });
});

describe("code-pipeline store", () => {
  beforeEach(() => {
    localStorage.clear();
    resetPipelineStoreCache();
  });

  it("creates, updates, and deduplicates pipeline runs and comments", () => {
    const defaults = defaultCodePipelineSettings();
    createPipelineRun({
      id: "run-1",
      title: "Fix bug",
      instruction: "Fix it",
      mode: "implement",
      projectCwd: "/work/app",
      source: { kind: "manual" },
      status: "building",
      round: 1,
      maxRounds: 3,
      builderChoice: defaults.builder,
      reviewerChoice: defaults.reviewer,
      patcherChoice: defaults.builder,
      reviews: [],
      createdAt: 100,
      updatedAt: 100,
    });
    expect(loadPipelineRuns()).toHaveLength(1);
    updatePipelineRun("run-1", { status: "ready_to_merge" });
    expect(getPipelineRun("run-1")?.status).toBe("ready_to_merge");

    expect(hasSeenGithubComment("ic:10")).toBe(false);
    markGithubCommentsSeen(["ic:10"]);
    expect(hasSeenGithubComment("ic:10")).toBe(true);

    expect(isRepoCommentWatcherInitialized("acme/web")).toBe(false);
    markRepoCommentWatcherInitialized("acme/web");
    expect(isRepoCommentWatcherInitialized("ACME/WEB")).toBe(true);
  });
});
