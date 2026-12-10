import { useEffect, useRef } from "react";
import {
  isAllowedGithubAuthor,
  parseGithubCommand,
} from "../../features/code-pipeline/model/pipelinePrompts";
import {
  registerPipelineHost,
  runCodePipeline,
  type PipelineAgentHost,
  type StartPipelineInput,
} from "../../features/code-pipeline/model/pipelineRunner";
import {
  loadCodePipelineSettings,
  subscribeCodePipelineSettings,
  type CodePipelineSettings,
} from "../../features/code-pipeline/model/pipelineSettings";
import {
  hasSeenGithubComment,
  isRepoCommentWatcherInitialized,
  markGithubCommentsSeen,
  markRepoCommentWatcherInitialized,
} from "../../features/code-pipeline/model/pipelineStore";
import { subscribeDutyTick } from "../../platform/tauri/duty";
import {
  gitGithubRecentComments,
  gitGithubRepo,
  gitGithubViewer,
  type GitHubTriggerComment,
} from "../../platform/tauri/fs";

const OWNER = "__irgatCodePipelineWatcher";
type OwnedWindow = Window & { [OWNER]?: symbol };

export type WatcherDeps = {
  getViewer: () => Promise<string>;
  getRepoForProject: (cwd: string) => Promise<string | null>;
  getRecentComments: (cwd: string, repo: string) => Promise<GitHubTriggerComment[]>;
  startPipeline: (input: StartPipelineInput) => void;
};

export async function pollGithubTriggerCommentsOnce(params: {
  projects: readonly string[];
  settings: CodePipelineSettings;
  deps: WatcherDeps;
}): Promise<number> {
  const { projects, settings, deps } = params;
  if (!settings.enabled || !settings.githubTrigger.enabled) return 0;

  let viewerLogin: string | undefined;
  if (settings.githubTrigger.allowedAuthors.length === 0) {
    viewerLogin = await deps.getViewer().catch(() => undefined);
    if (!viewerLogin) return 0;
  }

  const repoFilter = new Set(
    settings.githubTrigger.repos.map((r) => r.trim().toLowerCase()).filter(Boolean),
  );
  const watchedRepos = new Map<string, string>(); // repo lower -> projectCwd
  for (const cwd of projects) {
    if (!cwd) continue;
    const repo = await deps.getRepoForProject(cwd).catch(() => null);
    if (!repo) continue;
    const key = repo.trim().toLowerCase();
    if (repoFilter.size > 0 && !repoFilter.has(key)) continue;
    if (!watchedRepos.has(key)) watchedRepos.set(key, cwd);
  }

  let triggered = 0;
  for (const [repoKey, cwd] of watchedRepos) {
    const comments = await deps.getRecentComments(cwd, repoKey).catch(() => []);
    if (!isRepoCommentWatcherInitialized(repoKey)) {
      // Seed existing comments on first sight so enabling the watcher never replays history.
      markGithubCommentsSeen(comments.map((c) => c.id));
      markRepoCommentWatcherInitialized(repoKey);
      continue;
    }

    // Process oldest-first so sequential comments preserve intent.
    const unseen = comments
      .filter((c) => !hasSeenGithubComment(c.id))
      .reverse();

    for (const comment of unseen) {
      markGithubCommentsSeen([comment.id]);
      if (
        !isAllowedGithubAuthor(
          comment.author,
          settings.githubTrigger.allowedAuthors,
          viewerLogin,
        )
      ) {
        continue;
      }
      const parsed = parseGithubCommand(
        comment.body,
        settings.githubTrigger.commandPrefix,
      );
      if (!parsed) continue;

      const label =
        comment.kind === "pr"
          ? `PR #${comment.number}: ${parsed.instruction.slice(0, 60)}`
          : `Issue #${comment.number}: ${parsed.instruction.slice(0, 60)}`;
      deps.startPipeline({
        title: label,
        instruction: parsed.instruction,
        projectCwd: cwd,
        mode: parsed.mode,
        source: {
          kind: "github_comment",
          repo: comment.repo,
          itemKind: comment.kind,
          number: comment.number,
          commentId: comment.id,
          commentUrl: comment.url,
          author: comment.author,
        },
        settings,
      });
      triggered += 1;
    }
  }
  return triggered;
}

/**
 * Registers the Code Pipeline execution host and watches configured GitHub repos
 * for `/irgat` comments on the 24/7 native duty heartbeat (zero GitHub Actions CI).
 */
export function useCodePipelineWatcher(
  host: PipelineAgentHost,
  projects: readonly string[],
) {
  const hostRef = useRef(host);
  const projectsRef = useRef(projects);
  hostRef.current = host;
  projectsRef.current = projects;

  useEffect(() => {
    const proxyHost: PipelineAgentHost = {
      add: (session) => hostRef.current.add(session),
      run: (sessionId, prompt) => hostRef.current.run(sessionId, prompt),
      remove: (sessionId) =>
        hostRef.current.remove ? hostRef.current.remove(sessionId) : Promise.resolve(),
      archive: (sessionId) =>
        hostRef.current.archive ? hostRef.current.archive(sessionId) : Promise.resolve(),
    };
    registerPipelineHost(proxyHost);
    return () => {
      registerPipelineHost(null);
    };
  }, []);

  useEffect(() => {
    const token = Symbol("code-pipeline-watcher");
    (window as OwnedWindow)[OWNER] = token;
    const isOwner = () => (window as OwnedWindow)[OWNER] === token;

    let inFlight = false;
    let lastPollAt = 0;
    let cachedViewer: { login: string; at: number } | null = null;
    const repoCache = new Map<string, string | null>();

    const deps: WatcherDeps = {
      getViewer: async () => {
        if (cachedViewer && Date.now() - cachedViewer.at < 10 * 60_000) {
          return cachedViewer.login;
        }
        const login = await gitGithubViewer();
        cachedViewer = { login, at: Date.now() };
        return login;
      },
      getRepoForProject: async (cwd) => {
        if (repoCache.has(cwd)) return repoCache.get(cwd) ?? null;
        try {
          const repo = await gitGithubRepo(cwd);
          const clean = repo.trim() || null;
          repoCache.set(cwd, clean);
          return clean;
        } catch {
          repoCache.set(cwd, null);
          return null;
        }
      },
      getRecentComments: (cwd, repo) => gitGithubRecentComments(cwd, repo),
      startPipeline: (input) => {
        void runCodePipeline(input, {
          add: (session) => hostRef.current.add(session),
          run: (sessionId, prompt) => hostRef.current.run(sessionId, prompt),
          remove: (sessionId) =>
            hostRef.current.remove
              ? hostRef.current.remove(sessionId)
              : Promise.resolve(),
        });
      },
    };

    const tick = (force = false) => {
      if (!isOwner() || inFlight) return;
      const settings = loadCodePipelineSettings();
      if (!settings.enabled || !settings.githubTrigger.enabled) return;
      const minIntervalMs = settings.githubTrigger.pollIntervalSeconds * 1000;
      const now = Date.now();
      if (!force && now - lastPollAt < minIntervalMs) return;
      inFlight = true;
      lastPollAt = now;
      void pollGithubTriggerCommentsOnce({
        projects: projectsRef.current,
        settings,
        deps,
      })
        .catch((error) => console.warn("[code-pipeline-watcher]", error))
        .finally(() => {
          inFlight = false;
        });
    };

    // Initial seed check when enabled
    tick(true);
    const stopDuty = subscribeDutyTick(() => tick(false));
    const stopSettings = subscribeCodePipelineSettings(() => tick(true));

    return () => {
      stopDuty();
      stopSettings();
      if ((window as OwnedWindow)[OWNER] === token) {
        delete (window as OwnedWindow)[OWNER];
      }
    };
  }, []);
}
