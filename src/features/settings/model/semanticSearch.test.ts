import { describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import {
  claimCodeSearchHint,
  codeSearchContext,
  defaultSemanticAutoRefresh,
  formatSemanticUpdatedAt,
  indexableProjects,
  loadSemanticAutoRefresh,
  parseSemanticAutoRefresh,
  pickNextDueSemanticProject,
  resetSemanticAutoRefreshCache,
  saveSemanticAutoRefresh,
  semanticIndexSummary,
  semanticIndexSummaryWithTime,
  type SemanticIndexStatus,
} from "./semanticSearch";

const status = (patch: Partial<SemanticIndexStatus>): SemanticIndexStatus => ({
  root: "/repo",
  state: "none",
  files: 0,
  chunks: 0,
  progress: null,
  updatedAt: null,
  lastError: null,
  ...patch,
});

describe("semantic index summary", () => {
  it("describes each state", () => {
    expect(semanticIndexSummary(status({}))).toBe("Not indexed");
    expect(
      semanticIndexSummary(
        status({ state: "complete", files: 1607, chunks: 9714 }),
      ),
    ).toBe("Indexed · 1,607 files, 9,714 chunks");
    expect(semanticIndexSummary(status({ state: "partial", files: 1 }))).toBe(
      "Partial · 1 file",
    );
    expect(
      semanticIndexSummary(
        status({ state: "partial", files: 3, lastError: "offline" }),
      ),
    ).toBe("Partial · 3 files · stopped: offline");
  });

  it("shows indexing progress by chunks and files", () => {
    expect(
      semanticIndexSummary(
        status({
          state: "indexing",
          files: 10,
          progress: {
            totalFiles: 40,
            doneFiles: 12,
            totalChunks: 200,
            doneChunks: 51,
            removedFiles: 0,
          },
        }),
      ),
    ).toBe("Indexing 25% · 12 of 40 changed files");
    expect(
      semanticIndexSummary(
        status({
          state: "indexing",
          files: 10,
          progress: {
            totalFiles: 0,
            doneFiles: 0,
            totalChunks: 0,
            doneChunks: 0,
            removedFiles: 0,
          },
        }),
      ),
    ).toBe("Checking for changes · 10 files indexed");
  });
});

describe("indexable projects", () => {
  it("lists the open project first and each project once", () => {
    expect(
      indexableProjects("/Users/me/code/a", [
        { path: "/Users/me/code/b" },
        { path: "/Users/me/code/a" },
      ]),
    ).toEqual(["/Users/me/code/a", "/Users/me/code/b"]);
    expect(indexableProjects(undefined, undefined)).toEqual([]);
  });
});

describe("code search hint", () => {
  it("names the command and the JSON it takes", () => {
    const hint = codeSearchContext("/Apps/irgat app");
    expect(hint).toContain("/Apps/irgat app code.search --json");
    expect(hint).toContain('"query"');
    expect(hint.startsWith("<code_search>")).toBe(true);
  });
});

describe("code search hint once per session", () => {
  it("is claimed once, and only where an index exists", async () => {
    invoke.mockResolvedValue(false);
    expect(await claimCodeSearchHint("s1", "/repo")).toBe(false);
    invoke.mockResolvedValue(true);
    expect(await claimCodeSearchHint("s1", "/repo")).toBe(true);
    expect(await claimCodeSearchHint("s1", "/repo")).toBe(false);
    expect(await claimCodeSearchHint("s2", "/repo")).toBe(true);
    expect(invoke).toHaveBeenCalledWith("semantic_index_available", {
      cwd: "/repo",
    });
    invoke.mockRejectedValue(new Error("no app"));
    expect(await claimCodeSearchHint("s3", "/repo")).toBe(false);
  });
});

describe("semantic auto-refresh settings", () => {
  it("defaults to 30 minutes with remote and unindexed projects enabled", () => {
    resetSemanticAutoRefreshCache();
    localStorage.clear();
    expect(loadSemanticAutoRefresh()).toEqual({
      intervalMinutes: 30,
      includeRemote: true,
      indexUnindexed: true,
    });
  });

  it("persists and clamps invalid values safely", () => {
    resetSemanticAutoRefreshCache();
    localStorage.clear();
    const saved = saveSemanticAutoRefresh({
      intervalMinutes: 60,
      includeRemote: false,
      indexUnindexed: true,
    });
    expect(saved).toEqual({
      intervalMinutes: 60,
      includeRemote: false,
      indexUnindexed: true,
    });
    resetSemanticAutoRefreshCache();
    expect(loadSemanticAutoRefresh()).toEqual(saved);
    expect(parseSemanticAutoRefresh({ intervalMinutes: -5 })).toEqual(
      defaultSemanticAutoRefresh(),
    );
    expect(parseSemanticAutoRefresh({ intervalMinutes: 99999 }).intervalMinutes).toBe(
      1440,
    );
  });
});

describe("semantic updatedAt formatting", () => {
  it("normalizes both Unix seconds (Rust) and milliseconds", () => {
    const now = 1_750_000_000_000;
    const tenMinAgoSec = Math.floor((now - 10 * 60_000) / 1000);
    expect(formatSemanticUpdatedAt(tenMinAgoSec, now)).toBe("10 dk önce");
    expect(formatSemanticUpdatedAt(now - 20_000, now)).toBe("Az önce");
    expect(formatSemanticUpdatedAt(now - 3 * 3_600_000, now)).toBe(
      "3 saat önce",
    );
    expect(formatSemanticUpdatedAt(now - 2 * 86_400_000, now)).toBe(
      "2 gün önce",
    );
    expect(formatSemanticUpdatedAt(null, now)).toBeNull();
  });

  it("appends relative time to complete and partial summaries only", () => {
    const now = 1_750_000_000_000;
    const updatedAtSec = Math.floor((now - 12 * 60_000) / 1000);
    expect(
      semanticIndexSummaryWithTime(
        status({
          state: "complete",
          files: 20,
          chunks: 100,
          updatedAt: updatedAtSec,
        }),
        now,
      ),
    ).toBe("Indexed · 20 files, 100 chunks · 12 dk önce");
    expect(
      semanticIndexSummaryWithTime(
        status({ state: "none", updatedAt: updatedAtSec }),
        now,
      ),
    ).toBe("Not indexed");
  });
});

describe("pickNextDueSemanticProject", () => {
  const now = 1_750_000_000_000;
  const agoSec = (minutes: number) =>
    Math.floor((now - minutes * 60_000) / 1000);
  const settings = defaultSemanticAutoRefresh(); // 30 min, includeRemote=true, indexUnindexed=true

  it("returns null when disabled or when any project is currently indexing", () => {
    expect(
      pickNextDueSemanticProject({
        statuses: [status({ root: "/a", state: "none" })],
        settings: { ...settings, intervalMinutes: 0 },
        now,
      }),
    ).toBeNull();

    expect(
      pickNextDueSemanticProject({
        statuses: [
          status({ root: "/a", state: "indexing" }),
          status({ root: "/b", state: "none" }),
        ],
        settings,
        now,
      }),
    ).toBeNull();
  });

  it("prioritizes oldest stale indexed project before unindexed projects", () => {
    expect(
      pickNextDueSemanticProject({
        statuses: [
          status({ root: "/unindexed", state: "none" }),
          status({
            root: "/fresh",
            state: "complete",
            updatedAt: agoSec(5),
          }),
          status({
            root: "/stale-newer",
            state: "complete",
            updatedAt: agoSec(45),
          }),
          status({
            root: "/stale-older",
            state: "complete",
            updatedAt: agoSec(120),
          }),
        ],
        settings,
        now,
      }),
    ).toBe("/stale-older");
  });

  it("picks unindexed projects once all indexed projects are fresh", () => {
    expect(
      pickNextDueSemanticProject({
        statuses: [
          status({
            root: "/fresh",
            state: "complete",
            updatedAt: agoSec(5),
          }),
          status({ root: "remote://claude-eren/srv/app", state: "none" }),
        ],
        settings,
        now,
      }),
    ).toBe("remote://claude-eren/srv/app");
  });

  it("respects includeRemote, indexUnindexed, and failure cooldown", () => {
    expect(
      pickNextDueSemanticProject({
        statuses: [
          status({ root: "remote://claude-eren/srv/app", state: "none" }),
        ],
        settings: { ...settings, includeRemote: false },
        now,
      }),
    ).toBeNull();

    expect(
      pickNextDueSemanticProject({
        statuses: [status({ root: "/local-unindexed", state: "none" })],
        settings: { ...settings, indexUnindexed: false },
        now,
      }),
    ).toBeNull();

    const failedAt = new Map([["/broken", now - 5 * 60_000]]);
    expect(
      pickNextDueSemanticProject({
        statuses: [
          status({ root: "/broken", state: "none" }),
          status({ root: "/healthy", state: "none" }),
        ],
        settings,
        now,
        failedAt,
      }),
    ).toBe("/healthy");
  });
});
