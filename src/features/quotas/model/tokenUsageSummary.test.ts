import { describe, expect, it } from "vitest";
import {
  formatTokens,
  projectName,
  sessionTokens,
  summarizeTokenUsage,
  type TokenSessionInput,
} from "./tokenUsageSummary";

const chat = (
  id: string,
  cwd: string,
  metrics: unknown[],
): TokenSessionInput => ({
  id,
  title: `Chat ${id}`,
  cwd,
  model: "claude-opus",
  blocks: metrics.map((turnMetrics) => ({ role: "user", turnMetrics })),
});

describe("sessionTokens", () => {
  it("sums every reported field and the total", () => {
    expect(
      sessionTokens([
        {
          turnMetrics: {
            inputTokens: 10,
            outputTokens: 5,
            cacheReadTokens: 100,
          },
        },
        { turnMetrics: { inputTokens: 2, cacheWriteTokens: 8, costUsd: 1 } },
        { role: "assistant" },
      ]),
    ).toEqual({
      input: 12,
      cacheRead: 100,
      cacheWrite: 8,
      output: 5,
      total: 125,
    });
  });

  it("is null when no turn reported tokens, ignoring bad numbers", () => {
    expect(sessionTokens([])).toBeNull();
    expect(sessionTokens([{ turnMetrics: { costUsd: 2 } }])).toBeNull();
    expect(
      sessionTokens([
        { turnMetrics: { inputTokens: -1, outputTokens: Number.NaN } },
      ]),
    ).toBeNull();
    expect(sessionTokens([{ turnMetrics: "x" }])).toBeNull();
  });
});

describe("summarizeTokenUsage", () => {
  it("ranks chats and projects, and counts chats without data separately", () => {
    const summary = summarizeTokenUsage([
      chat("a", "/code/alpha", [{ inputTokens: 100 }]),
      chat("b", "/code/beta/", [{ outputTokens: 900 }]),
      chat("c", "/code/alpha", [{ cacheReadTokens: 500 }]),
      chat("d", "/code/beta", []),
      ...["e", "f", "g", "h"].map((id) => chat(id, "~", [{ inputTokens: 1 }])),
    ]);
    expect(summary.tracked).toBe(7);
    expect(summary.untracked).toBe(1);
    expect(summary.totals).toEqual({
      input: 104,
      cacheRead: 500,
      cacheWrite: 0,
      output: 900,
      total: 1504,
    });
    expect(summary.topSessions.map((s) => s.id)).toEqual([
      "b",
      "c",
      "a",
      "e",
      "f",
    ]);
    expect(summary.topSessions[0]).toMatchObject({
      title: "Chat b",
      project: "beta",
      model: "claude-opus",
    });
    expect(summary.projects).toEqual([
      { project: "beta", total: 900, sessions: 1 },
      { project: "alpha", total: 600, sessions: 2 },
      { project: "No project", total: 4, sessions: 4 },
    ]);
  });

  it("never invents totals when nothing has data", () => {
    const summary = summarizeTokenUsage([chat("a", "/x", [])]);
    expect(summary).toEqual({
      tracked: 0,
      untracked: 1,
      totals: null,
      topSessions: [],
      projects: [],
    });
  });
});

it("names projects and formats counts", () => {
  expect(projectName("/Users/me/code/app")).toBe("app");
  expect(projectName("")).toBe("No project");
  expect(formatTokens(950)).toBe("950");
  expect(formatTokens(1_250)).toBe("1.3K");
  expect(formatTokens(12_300)).toBe("12K");
  expect(formatTokens(4_560_000)).toBe("4.6M");
  expect(formatTokens(2_000_000_000)).toBe("2.0B");
});
