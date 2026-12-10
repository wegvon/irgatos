import { describe, expect, it, vi } from "vitest";
import {
  defaultSemanticAutoRefresh,
  type SemanticIndexStatus,
} from "../../features/settings/model/semanticSearch";
import {
  runSemanticSchedulerTickOnce,
  type SemanticSchedulerDeps,
} from "./useSemanticIndexScheduler";

const makeStatus = (
  patch: Partial<SemanticIndexStatus>,
): SemanticIndexStatus => ({
  root: "/repo",
  state: "none",
  files: 0,
  chunks: 0,
  progress: null,
  updatedAt: null,
  lastError: null,
  ...patch,
});

const makeDeps = (
  overrides: Partial<SemanticSchedulerDeps> = {},
): SemanticSchedulerDeps => ({
  loadServiceSettings: vi.fn(async () => ({
    enabled: true,
    endpoint: "https://embed.turel.se",
    hasKey: true,
  })),
  loadStatuses: vi.fn(async () => []),
  buildIndex: vi.fn(async () => undefined),
  ...overrides,
});

describe("runSemanticSchedulerTickOnce", () => {
  const now = 1_750_000_000_000;
  const agoSec = (minutes: number) =>
    Math.floor((now - minutes * 60_000) / 1000);

  it("skips when auto-refresh is turned off or semantic search service is disabled", async () => {
    const deps = makeDeps();
    expect(
      await runSemanticSchedulerTickOnce({
        projects: ["/a"],
        autoRefresh: { ...defaultSemanticAutoRefresh(), intervalMinutes: 0 },
        attemptedAt: new Map(),
        now,
        deps,
      }),
    ).toBeNull();
    expect(deps.loadServiceSettings).not.toHaveBeenCalled();

    const disabledDeps = makeDeps({
      loadServiceSettings: vi.fn(async () => ({
        enabled: false,
        endpoint: "https://embed.turel.se",
        hasKey: true,
      })),
    });
    expect(
      await runSemanticSchedulerTickOnce({
        projects: ["/a"],
        autoRefresh: defaultSemanticAutoRefresh(),
        attemptedAt: new Map(),
        now,
        deps: disabledDeps,
      }),
    ).toBeNull();
    expect(disabledDeps.loadStatuses).not.toHaveBeenCalled();
  });

  it("starts incremental build for one due project (including remote) and records cooldown", async () => {
    const deps = makeDeps({
      loadStatuses: vi.fn(async () => [
        makeStatus({ root: "/fresh", state: "complete", updatedAt: agoSec(5) }),
        makeStatus({
          root: "remote://claude-eren/home/ubuntu/subnetpanel",
          state: "complete",
          updatedAt: agoSec(45),
        }),
        makeStatus({ root: "/unindexed", state: "none" }),
      ]),
    });
    const attemptedAt = new Map<string, number>();

    const started = await runSemanticSchedulerTickOnce({
      projects: [
        "/fresh",
        "remote://claude-eren/home/ubuntu/subnetpanel",
        "/unindexed",
      ],
      autoRefresh: defaultSemanticAutoRefresh(),
      attemptedAt,
      now,
      deps,
    });

    expect(started).toBe("remote://claude-eren/home/ubuntu/subnetpanel");
    expect(deps.buildIndex).toHaveBeenCalledTimes(1);
    expect(deps.buildIndex).toHaveBeenCalledWith(
      "remote://claude-eren/home/ubuntu/subnetpanel",
      false,
    );
    expect(
      attemptedAt.get("remote://claude-eren/home/ubuntu/subnetpanel"),
    ).toBe(now);
  });

  it("never starts a second project while one is still indexing", async () => {
    const deps = makeDeps({
      loadStatuses: vi.fn(async () => [
        makeStatus({ root: "/busy", state: "indexing" }),
        makeStatus({ root: "/waiting", state: "none" }),
      ]),
    });
    const started = await runSemanticSchedulerTickOnce({
      projects: ["/busy", "/waiting"],
      autoRefresh: defaultSemanticAutoRefresh(),
      attemptedAt: new Map(),
      now,
      deps,
    });
    expect(started).toBeNull();
    expect(deps.buildIndex).not.toHaveBeenCalled();
  });

  it("backs off cleanly when a project fails to start", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const deps = makeDeps({
      loadStatuses: vi.fn(async () => [
        makeStatus({ root: "remote://offline/app", state: "none" }),
      ]),
      buildIndex: vi.fn(async () => {
        throw new Error("ssh unreachable");
      }),
    });
    const attemptedAt = new Map<string, number>();

    expect(
      await runSemanticSchedulerTickOnce({
        projects: ["remote://offline/app"],
        autoRefresh: defaultSemanticAutoRefresh(),
        attemptedAt,
        now,
        deps,
      }),
    ).toBeNull();

    // 1 minute later: still in 30-minute cooldown, should not retry.
    expect(
      await runSemanticSchedulerTickOnce({
        projects: ["remote://offline/app"],
        autoRefresh: defaultSemanticAutoRefresh(),
        attemptedAt,
        now: now + 60_000,
        deps,
      }),
    ).toBeNull();
    expect(deps.buildIndex).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
