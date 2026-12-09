import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultCodePipelineSettings,
  resetCodePipelineSettingsCache,
} from "../../features/code-pipeline/model/pipelineSettings";
import { resetPipelineStoreCache } from "../../features/code-pipeline/model/pipelineStore";
import type { GitHubTriggerComment } from "../../platform/tauri/fs";
import {
  pollGithubTriggerCommentsOnce,
  type WatcherDeps,
} from "./useCodePipelineWatcher";

describe("useCodePipelineWatcher", () => {
  beforeEach(() => {
    localStorage.clear();
    resetCodePipelineSettingsCache();
    resetPipelineStoreCache();
  });

  it("seeds existing comments on first poll, then triggers only new allowed /irgat comments", async () => {
    const started: unknown[] = [];
    const comments: GitHubTriggerComment[] = [
      {
        id: "ic:1",
        repo: "acme/web",
        kind: "issue",
        number: 5,
        url: "https://github.com/acme/web/issues/5#issuecomment-1",
        author: "turel",
        body: "/irgat old comment",
        createdAt: "2026-12-08T10:00:00Z",
        updatedAt: "2026-12-08T10:00:00Z",
      },
    ];
    const deps: WatcherDeps = {
      getViewer: vi.fn(async () => "turel"),
      getRepoForProject: vi.fn(async () => "acme/web"),
      getRecentComments: vi.fn(async () => [...comments]),
      startPipeline: vi.fn((input) => {
        started.push(input);
      }),
    };
    const settings = {
      ...defaultCodePipelineSettings(),
      githubTrigger: {
        ...defaultCodePipelineSettings().githubTrigger,
        enabled: true,
      },
    };

    // First poll: seeds existing comments, triggers 0
    const first = await pollGithubTriggerCommentsOnce({
      projects: ["/work/web"],
      settings,
      deps,
    });
    expect(first).toBe(0);
    expect(started).toHaveLength(0);

    // Add one unauthorized comment and one authorized `/irgat` comment
    comments.unshift(
      {
        id: "ic:2",
        repo: "acme/web",
        kind: "issue",
        number: 6,
        url: "https://github.com/acme/web/issues/6#issuecomment-2",
        author: "stranger",
        body: "/irgat run malicious code",
        createdAt: "2026-12-09T10:00:00Z",
        updatedAt: "2026-12-09T10:00:00Z",
      },
      {
        id: "ic:3",
        repo: "acme/web",
        kind: "pr",
        number: 12,
        url: "https://github.com/acme/web/pull/12#issuecomment-3",
        author: "turel",
        body: "/irgat fix button alignment",
        createdAt: "2026-12-09T10:01:00Z",
        updatedAt: "2026-12-09T10:01:00Z",
      },
    );

    const second = await pollGithubTriggerCommentsOnce({
      projects: ["/work/web"],
      settings,
      deps,
    });
    expect(second).toBe(1);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      mode: "implement",
      instruction: "fix button alignment",
      projectCwd: "/work/web",
    });

    // Third poll with same comments: deduplicated, triggers 0
    const third = await pollGithubTriggerCommentsOnce({
      projects: ["/work/web"],
      settings,
      deps,
    });
    expect(third).toBe(0);
  });

  it("watches remote:// projects (e.g. claude-ekin) and triggers pipelines for them", async () => {
    const started: unknown[] = [];
    const comments: GitHubTriggerComment[] = [];
    const deps: WatcherDeps = {
      getViewer: vi.fn(async () => "turel"),
      getRepoForProject: vi.fn(async () => "turel/ekin-service"),
      getRecentComments: vi.fn(async () => [...comments]),
      startPipeline: vi.fn((input) => {
        started.push(input);
      }),
    };
    const settings = {
      ...defaultCodePipelineSettings(),
      githubTrigger: {
        ...defaultCodePipelineSettings().githubTrigger,
        enabled: true,
      },
    };
    const remoteCwd = "remote://claude-ekin/home/ekin/service";

    // Seed
    await pollGithubTriggerCommentsOnce({
      projects: [remoteCwd],
      settings,
      deps,
    });
    // New comment arrives
    comments.push({
      id: "ic:900",
      repo: "turel/ekin-service",
      kind: "issue",
      number: 7,
      url: "https://github.com/turel/ekin-service/issues/7#issuecomment-900",
      author: "turel",
      body: "/irgat fix redis timeout",
      createdAt: "2026-12-09T14:00:00Z",
      updatedAt: "2026-12-09T14:00:00Z",
    });

    const triggered = await pollGithubTriggerCommentsOnce({
      projects: [remoteCwd],
      settings,
      deps,
    });
    expect(triggered).toBe(1);
    expect(started[0]).toMatchObject({
      projectCwd: remoteCwd,
      instruction: "fix redis timeout",
    });
  });
});
