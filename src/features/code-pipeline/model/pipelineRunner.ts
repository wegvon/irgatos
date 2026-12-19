import { invoke } from "@tauri-apps/api/core";
import { removeRemoteWorktree } from "../../../app/controllers/remoteController";
import {
  gitCommit,
  gitCommitPushCommit,
  gitCommitPushPush,
  gitCommitPushStage,
  gitGithubPrCreateForRepo,
  gitGithubRepo,
  gitPrCreate,
  gitPrStatus,
  gitPush,
  gitStageAll,
  gitWorktreeReviewDiff,
  homeDir,
  runWorkspaceCheckCommand,
  type GitWorktreeReviewDiff,
} from "../../../platform/tauri/fs";
import {
  createRemoteAgentWorktree,
  followRemoteAgentTurn,
  sendRemoteAgentSession,
} from "../../connections/model/remoteAgentSessions";
import { launchRemoteSession } from "../../connections/model/remoteAgentLaunch";
import {
  parseRemotePath,
  remoteProjectFor,
} from "../../connections/model/remoteProjects";

const isRemoteProjectPath = (path: string) => Boolean(parseRemotePath(path));
import {
  githubPrAction,
  githubPrDiff,
  githubWorkItemComment,
  githubWorkItemDetails,
} from "../../inbox/model/githubTasks";
import { notifyProjectActivity } from "../../notifications/model/notifications";
import type { ControlOutcome } from "../../orchestration/model/orchestration";
import {
  DEFAULT_GATE_TIMEOUT_MS,
  loadProjectGate,
  type CheckResult,
} from "../../sessions/model/completionGate";
import { newSession, type Session } from "../../sessions/model/session";
import {
  createOrchestrationWorktree,
  prepareWorkerEnvironment,
  removeWorktree,
} from "../../source-control/model/worktrees";
import {
  buildBuilderPrompt,
  buildGithubReplyComment,
  buildPatcherPrompt,
  buildPipelineBranchName,
  buildPrBody,
  buildPrTitle,
  buildReviewerPrompt,
  parseReviewVerdict,
} from "./pipelinePrompts";
import { markPipelineManagedSession } from "./autoReview";
import {
  loadCodePipelineSettings,
  resolvePatcherChoice,
  type CodePipelineSettings,
  type PipelineMergeMethod,
  type PipelineModelChoice,
} from "./pipelineSettings";
import {
  createPipelineRun,
  getPipelineRun,
  updatePipelineRun,
  type PipelineMode,
  type PipelinePrInfo,
  type PipelineRun,
  type PipelineSource,
} from "./pipelineStore";

export type PipelineAgentHost = {
  add: (session: Session) => void;
  run: (sessionId: string, prompt: string) => Promise<ControlOutcome>;
  remove?: (sessionId: string) => Promise<void>;
  /** Stop the session's agent, save it once as archived, drop it from the live list. */
  archive?: (sessionId: string) => Promise<void>;
};

export type PipelineOps = {
  createWorktree: (
    cwd: string,
    branch: string,
  ) => Promise<{ path: string; branch: string | null }>;
  prepareWorktreeEnv: (leadCwd: string, worktreePath: string) => Promise<void>;
  removeWorktree: (cwd: string, path: string) => Promise<void>;
  getReviewDiff: (cwd: string) => Promise<GitWorktreeReviewDiff>;
  runCheck: (
    cwd: string,
    command: string,
    timeoutMs: number,
    runId: string,
  ) => Promise<CheckResult>;
  cancelCheck: (runId: string) => Promise<void>;
  stageAll: (cwd: string) => Promise<{ paths: string[] }>;
  commit: (cwd: string, message: string) => Promise<{ sha: string }>;
  push: (cwd: string, setUpstream: boolean) => Promise<void>;
  prStatus: (cwd: string) => Promise<{ number: number; title: string; url: string; state: string } | null>;
  prCreate: (
    cwd: string,
    title: string,
    body: string,
    base: string,
    head: string,
    repo?: string,
  ) => Promise<string>;
  getGithubRepo: (cwd: string) => Promise<string>;
  prAction: (
    cwd: string,
    repo: string,
    number: number,
    action: PipelineMergeMethod,
  ) => Promise<{ state: string }>;
  getGithubPrDiff: (
    cwd: string,
    repo: string,
    number: number,
  ) => Promise<{ patch: string; truncated: boolean; files: { path: string }[] }>;
  getGithubWorkItemDetails: (
    cwd: string,
    repo: string,
    kind: "issue" | "pr",
    number: number,
  ) => Promise<{ title?: string; body?: string }>;
  postGithubComment: (
    cwd: string,
    repo: string,
    kind: "issue" | "pr",
    number: number,
    body: string,
  ) => Promise<void>;
  notify: (
    sessionId: string,
    title: string,
    subtitle: string,
    body: string,
    tag: string,
    activity: { projectCwd: string; kind: "input" | "finished" },
  ) => Promise<void>;
  runRemoteBuild?: (params: {
    projectCwd: string;
    worktreeCwd: string;
    choice: PipelineModelChoice;
    prompt: string;
    requestId: string;
  }) => Promise<{ sessionId: string; machineId: string; outcome: ControlOutcome }>;
  runRemotePatch?: (params: {
    machineId: string;
    sessionId: string;
    prompt: string;
    requestId: string;
  }) => Promise<ControlOutcome>;
  getLocalHome?: () => Promise<string>;
};

const defaultOps: PipelineOps = {
  createWorktree: (cwd, branch) =>
    isRemoteProjectPath(cwd)
      ? createRemoteAgentWorktree(cwd, branch, "HEAD", false)
      : createOrchestrationWorktree(cwd, branch),
  prepareWorktreeEnv: async (leadCwd, worktreePath) => {
    if (isRemoteProjectPath(leadCwd)) return;
    await prepareWorkerEnvironment(leadCwd, worktreePath).catch(() => {});
  },
  removeWorktree: async (cwd, path) => {
    if (isRemoteProjectPath(cwd)) {
      const remote = remoteProjectFor(cwd);
      if (remote) {
        await removeRemoteWorktree(remote, path, true).catch(() => {});
      }
      return;
    }
    await removeWorktree(cwd, path, true).catch(() => {});
  },
  getReviewDiff: (cwd) => gitWorktreeReviewDiff(cwd),
  runCheck: (cwd, command, timeoutMs, runId) =>
    runWorkspaceCheckCommand(cwd, command, timeoutMs, runId),
  cancelCheck: async (runId) => {
    await invoke("check_command_cancel", { runId }).catch(() => {});
  },
  stageAll: async (cwd) => {
    if (isRemoteProjectPath(cwd)) {
      await gitStageAll(cwd);
      return { paths: [] };
    }
    return gitCommitPushStage(cwd);
  },
  commit: async (cwd, message) => {
    if (isRemoteProjectPath(cwd)) {
      await gitCommit(cwd, message);
      return { sha: "" };
    }
    return gitCommitPushCommit(cwd, message);
  },
  push: async (cwd, setUpstream) => {
    if (isRemoteProjectPath(cwd)) {
      await gitPush(cwd);
      return;
    }
    await gitCommitPushPush(cwd, setUpstream);
  },
  prStatus: (cwd) => gitPrStatus(cwd),
  prCreate: async (cwd, title, body, base, head, repo) => {
    try {
      return await gitPrCreate(cwd, title, body, base, head);
    } catch (error) {
      if (isRemoteProjectPath(cwd) && repo) {
        return gitGithubPrCreateForRepo(repo, title, body, base, head);
      }
      throw error;
    }
  },
  getGithubRepo: (cwd) => gitGithubRepo(cwd),
  prAction: (cwd, repo, number, action) =>
    githubPrAction(isRemoteProjectPath(cwd) ? "~" : cwd, repo, number, action),
  getGithubPrDiff: (cwd, repo, number) =>
    githubPrDiff(isRemoteProjectPath(cwd) ? "~" : cwd, repo, number),
  getGithubWorkItemDetails: (cwd, repo, kind, number) =>
    githubWorkItemDetails(
      isRemoteProjectPath(cwd) ? "~" : cwd,
      repo,
      kind,
      number,
    ),
  postGithubComment: async (cwd, repo, kind, number, body) => {
    await githubWorkItemComment(
      isRemoteProjectPath(cwd) ? "~" : cwd,
      repo,
      kind,
      number,
      body,
    );
  },
  notify: async (sessionId, title, subtitle, body, tag, activity) => {
    await notifyProjectActivity(
      sessionId,
      activity.projectCwd,
      activity.kind,
      { title, subtitle, body },
      tag,
    );
  },
  runRemoteBuild: async ({ projectCwd, worktreeCwd, choice, prompt, requestId }) => {
    const launched = await launchRemoteSession(
      {
        cwd: projectCwd,
        worktreeCwd,
        harness: choice.harness,
        model: choice.model,
        modelSettings: choice.modelSettings,
        runtimeMode: "full-access",
        prompt,
        reveal: false,
      },
      requestId,
    );
    markPipelineManagedSession(launched.sessionId);
    const outcome = await followRemoteAgentTurn(
      launched.machineId,
      launched.sessionId,
    );
    return { ...launched, outcome };
  },
  runRemotePatch: async ({ machineId, sessionId, prompt, requestId }) => {
    await sendRemoteAgentSession(sessionId, prompt, requestId);
    return followRemoteAgentTurn(machineId, sessionId);
  },
  getLocalHome: () => homeDir().catch(() => "/tmp"),
};

export type StartPipelineInput = {
  title: string;
  instruction: string;
  projectCwd: string;
  mode?: PipelineMode;
  source?: PipelineSource;
  settings?: CodePipelineSettings;
};

const activeControllers = new Map<string, { cancelled: boolean; activeCheckId?: string }>();
let registeredHost: PipelineAgentHost | null = null;

export function registerPipelineHost(host: PipelineAgentHost | null) {
  registeredHost = host;
}

export function getRegisteredPipelineHost(): PipelineAgentHost | null {
  return registeredHost;
}

export function cancelPipelineRun(runId: string) {
  const ctrl = activeControllers.get(runId);
  if (ctrl) {
    ctrl.cancelled = true;
    if (ctrl.activeCheckId) {
      void defaultOps.cancelCheck(ctrl.activeCheckId);
    }
  }
  updatePipelineRun(runId, {
    status: "cancelled",
    statusDetail: "İptal edildi",
    finishedAt: Date.now(),
  });
}

function makePipelineSession(
  projectCwd: string,
  title: string,
  choice: PipelineModelChoice,
  worktreeCwd?: string,
): Session {
  const session = newSession(
    choice.harness,
    projectCwd,
    choice.model,
    "full-access",
    choice.modelSettings,
  );
  markPipelineManagedSession(session.id);
  return {
    ...session,
    title,
    ...(worktreeCwd && worktreeCwd !== projectCwd ? { worktreeCwd } : {}),
  };
}

function parsePrNumberFromUrl(url: string): number | null {
  const match = url.match(/\/pull\/(\d+)/);
  if (!match?.[1]) return null;
  const num = Number(match[1]);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function resolveVerificationCommand(
  projectCwd: string,
  settings: CodePipelineSettings,
): { command: string; timeoutMs: number } | null {
  const explicit = settings.verificationCommand.trim();
  if (explicit) {
    return { command: explicit, timeoutMs: DEFAULT_GATE_TIMEOUT_MS };
  }
  const projectGate = loadProjectGate(projectCwd);
  if (projectGate?.enabled && projectGate.command.trim()) {
    return { command: projectGate.command.trim(), timeoutMs: projectGate.timeoutMs };
  }
  return null;
}

function isNothingToCommitError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === "object" && "kind" in error && (error as { kind?: string }).kind === "nothingToCommit") {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(error);
  return msg.toLowerCase().includes("nothing to commit");
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object") {
    const obj = error as Record<string, unknown>;
    if (typeof obj.detail === "string" && obj.detail) return obj.detail;
    if (typeof obj.kind === "string" && obj.kind) return obj.kind;
  }
  return String(error);
}

export async function runCodePipeline(
  input: StartPipelineInput,
  hostArg?: PipelineAgentHost,
  ops: PipelineOps = defaultOps,
): Promise<PipelineRun> {
  const host = hostArg ?? registeredHost;
  if (!host) {
    throw new Error("Code Pipeline host is not ready yet.");
  }
  const settings = input.settings ?? loadCodePipelineSettings();
  const mode: PipelineMode = input.mode ?? "implement";
  const source: PipelineSource = input.source ?? { kind: "manual" };
  const runId = crypto.randomUUID();
  const now = Date.now();
  const patcherChoice = resolvePatcherChoice(settings);

  const initialRun = createPipelineRun({
    id: runId,
    title: input.title.trim() || "Irgatos Code Pipeline",
    instruction: input.instruction.trim(),
    mode,
    projectCwd: input.projectCwd,
    source,
    status: "preparing",
    statusDetail: "Çalışma alanı hazırlanıyor…",
    round: 1,
    maxRounds: settings.maxPatchRounds + 1,
    builderChoice: { ...settings.builder },
    reviewerChoice: { ...settings.reviewer },
    patcherChoice: { ...patcherChoice },
    reviews: [],
    createdAt: now,
    updatedAt: now,
  });

  const ctrl = { cancelled: false, activeCheckId: undefined as string | undefined };
  activeControllers.set(runId, ctrl);

  const checkCancelled = () => {
    if (ctrl.cancelled) throw new Error("PIPELINE_CANCELLED");
  };

  const replyGithub = async (
    status: "ready_to_merge" | "needs_attention" | "failed" | "reviewed",
    summary: string,
    prUrl?: string,
    findings?: PipelineRun["reviews"][number]["findings"],
  ) => {
    if (source.kind !== "github_comment" || !settings.githubTrigger.postComments) {
      return;
    }
    const current = getPipelineRun(runId);
    const body = buildGithubReplyComment({
      status,
      summary,
      prUrl,
      rounds: current?.round ?? 1,
      findings,
    });
    await ops
      .postGithubComment(
        input.projectCwd,
        source.repo,
        source.itemKind,
        source.number,
        body,
      )
      .catch(() => {});
  };

  try {
    let githubDetailsText: string | undefined;
    if (source.kind === "github_comment") {
      const details = await ops
        .getGithubWorkItemDetails(
          input.projectCwd,
          source.repo,
          source.itemKind,
          source.number,
        )
        .catch(() => undefined);
      if (details) {
        githubDetailsText = [details.title, details.body].filter(Boolean).join("\n\n");
      }
    }

    // Review-only mode (e.g. `/irgat review` on an existing PR)
    if (mode === "review" && source.kind === "github_comment" && source.itemKind === "pr") {
      checkCancelled();
      updatePipelineRun(runId, {
        status: "reviewing",
        statusDetail: `PR #${source.number} inceleniyor (${settings.reviewer.harness})…`,
      });
      const prDiff = await ops.getGithubPrDiff(
        input.projectCwd,
        source.repo,
        source.number,
      );
      const reviewerCwd = isRemoteProjectPath(input.projectCwd)
        ? await (ops.getLocalHome ? ops.getLocalHome() : homeDir().catch(() => "/tmp"))
        : input.projectCwd;
      const reviewerSession = makePipelineSession(
        reviewerCwd,
        `Review: PR #${source.number}`,
        settings.reviewer,
      );
      host.add(reviewerSession);
      updatePipelineRun(runId, { reviewerSessionId: reviewerSession.id });
      const reviewOutcome = await host.run(
        reviewerSession.id,
        buildReviewerPrompt({
          title: initialRun.title,
          instruction: initialRun.instruction,
          diff: {
            base: "base",
            head: `PR #${source.number}`,
            summary: `${prDiff.files.length} changed file(s)`,
            patch: prDiff.patch,
            changedFiles: prDiff.files.map((f) => f.path),
            truncated: prDiff.truncated,
          },
          round: 1,
          maxRounds: 1,
          targetScore: settings.targetScore,
        }),
      );
      checkCancelled();
      if (reviewOutcome.status !== "completed") {
        throw new Error(reviewOutcome.error || "Reviewer turn failed");
      }
      const verdict = parseReviewVerdict(reviewOutcome.text, settings.targetScore);
      const prUrl = `https://github.com/${source.repo}/pull/${source.number}`;
      const prInfo: PipelinePrInfo = {
        repo: source.repo,
        number: source.number,
        url: prUrl,
        title: initialRun.title,
        state: "open",
      };
      const finalStatus =
        verdict.verdict === "APPROVE" ? "ready_to_merge" : "needs_attention";
      updatePipelineRun(runId, (cur) => ({
        ...cur,
        status: finalStatus,
        statusDetail:
          verdict.verdict === "APPROVE"
            ? `Review onaylandı${verdict.score !== undefined ? ` (${verdict.score.toFixed(1)}/10)` : ""} — tek tıkla merge hazır`
            : `Review bulguları (${verdict.findings.length})`,
        reviews: [
          ...cur.reviews,
          {
            round: 1,
            verdict: verdict.verdict,
            summary: verdict.summary,
            findings: verdict.findings,
            ...(verdict.score !== undefined ? { score: verdict.score } : {}),
            ...(verdict.dqReasons.length ? { dqReasons: verdict.dqReasons } : {}),
            ...(verdict.axes ? { axes: verdict.axes } : {}),
            at: Date.now(),
          },
        ],
        pr: prInfo,
        finishedAt: Date.now(),
      }));
      await replyGithub("reviewed", verdict.summary, prUrl, verdict.findings);
      if (settings.notifyOnReady) {
        await ops.notify(
          reviewerSession.id,
          `Code Review · PR #${source.number}`,
          verdict.verdict === "APPROVE" ? "Onaylandı — Merge hazır" : "Bulgular var",
          verdict.summary,
          `pipeline:${runId}`,
          { projectCwd: input.projectCwd, kind: "finished" },
        );
      }
      return getPipelineRun(runId) ?? initialRun;
    }

    // 1. Prepare isolated git worktree
    checkCancelled();
    const branch = buildPipelineBranchName(initialRun.title, runId);
    const tree = await ops.createWorktree(input.projectCwd, branch);
    const worktreeCwd = tree.path;
    const activeBranch = tree.branch ?? branch;
    await ops.prepareWorktreeEnv(input.projectCwd, worktreeCwd);
    checkCancelled();

    const verificationConfig = resolveVerificationCommand(
      input.projectCwd,
      settings,
    );

    // 2. Run Builder Irgat
    const isRemote = isRemoteProjectPath(input.projectCwd);
    const builderPrompt = buildBuilderPrompt({
      title: initialRun.title,
      instruction: initialRun.instruction,
      githubContext:
        source.kind === "github_comment"
          ? {
              repo: source.repo,
              kind: source.itemKind,
              number: source.number,
              url: source.commentUrl,
              details: githubDetailsText,
            }
          : undefined,
      verificationCommand: verificationConfig?.command,
    });

    let builderSessionId: string;
    let remoteMachineId: string | undefined;
    let buildOutcome: ControlOutcome;

    if (isRemote && ops.runRemoteBuild) {
      updatePipelineRun(runId, {
        worktreeCwd,
        branch: activeBranch,
        status: "building",
        statusDetail: `Remote kod yazılıyor (${settings.builder.harness})…`,
      });
      const remoteBuild = await ops.runRemoteBuild({
        projectCwd: input.projectCwd,
        worktreeCwd,
        choice: settings.builder,
        prompt: builderPrompt,
        requestId: `pipeline:${runId}:build`,
      });
      builderSessionId = remoteBuild.sessionId;
      remoteMachineId = remoteBuild.machineId;
      buildOutcome = remoteBuild.outcome;
      updatePipelineRun(runId, { builderSessionId });
    } else {
      const builderSession = makePipelineSession(
        input.projectCwd,
        `Pipeline: ${initialRun.title}`,
        settings.builder,
        worktreeCwd,
      );
      host.add(builderSession);
      builderSessionId = builderSession.id;
      updatePipelineRun(runId, {
        worktreeCwd,
        branch: activeBranch,
        builderSessionId,
        status: "building",
        statusDetail: `Kod yazılıyor (${settings.builder.harness})…`,
      });
      buildOutcome = await host.run(builderSessionId, builderPrompt);
    }
    checkCancelled();
    if (buildOutcome.status !== "completed") {
      throw new Error(buildOutcome.error || "Builder Irgat başarısız oldu.");
    }

    // 3. Verify -> Independent Review -> Patch Loop
    const totalRounds = settings.maxPatchRounds + 1;
    let approvedDiff: GitWorktreeReviewDiff | null = null;
    let approved = false;

    for (let round = 1; round <= totalRounds; round++) {
      checkCancelled();
      updatePipelineRun(runId, { round });

      // 3a. Local Verification Gate
      let verificationSummary:
        | { command: string; status: string; output: string }
        | undefined;
      if (verificationConfig) {
        updatePipelineRun(runId, {
          status: "verifying",
          statusDetail: `Doğrulanıyor: ${verificationConfig.command}`,
        });
        const checkId = `pipeline-check:${runId}:${round}`;
        ctrl.activeCheckId = checkId;
        const check = await ops.runCheck(
          worktreeCwd,
          verificationConfig.command,
          verificationConfig.timeoutMs,
          checkId,
        );
        ctrl.activeCheckId = undefined;
        checkCancelled();

        updatePipelineRun(runId, {
          lastCheck: {
            command: verificationConfig.command,
            status: check.status,
            output: check.output,
            durationMs: check.durationMs,
            at: Date.now(),
          },
        });
        verificationSummary = {
          command: verificationConfig.command,
          status: check.status,
          output: check.output,
        };

        if (check.status !== "passed") {
          if (round < totalRounds) {
            await runPatchTurn({
              runId,
              title: initialRun.title,
              round,
              maxRounds: settings.maxPatchRounds,
              targetScore: settings.targetScore,
              freshPatchOnRetry: settings.freshPatchOnRetry,
              projectCwd: input.projectCwd,
              worktreeCwd,
              builderSessionId,
              remoteMachineId,
              patcherMode: settings.patcherMode,
              patcherChoice,
              host,
              ops,
              verificationFailure: {
                command: verificationConfig.command,
                output: check.output,
              },
            });
            continue;
          }
          const detail = `Doğrulama komutu ${totalRounds} tur sonunda geçemedi: ${verificationConfig.command}`;
          updatePipelineRun(runId, {
            status: "needs_attention",
            statusDetail: detail,
            finishedAt: Date.now(),
          });
          await replyGithub("needs_attention", detail);
          if (settings.notifyOnReady) {
            await ops.notify(
              builderSessionId,
              `Code Pipeline · ${initialRun.title}`,
              "Müdahale gerekiyor",
              detail,
              `pipeline:${runId}`,
              { projectCwd: input.projectCwd, kind: "input" },
            );
          }
          return getPipelineRun(runId) ?? initialRun;
        }
      }

      // 3b. Collect diff in worktree
      const diff = await ops.getReviewDiff(worktreeCwd);
      updatePipelineRun(runId, { baseBranch: diff.base });
      if (diff.changedFiles.length === 0 && !diff.patch.trim()) {
        const detail = "Yazıcı Irgat herhangi bir dosya değişikliği üretmedi.";
        updatePipelineRun(runId, {
          status: "needs_attention",
          statusDetail: detail,
          finishedAt: Date.now(),
        });
        await replyGithub("needs_attention", detail);
        return getPipelineRun(runId) ?? initialRun;
      }

      // 3c. Independent Reviewer Irgat (fresh session per round, runs locally
      // on this Mac for remote projects so any local model like Antigravity can review!)
      updatePipelineRun(runId, {
        status: "reviewing",
        statusDetail: `Review Tur ${round}/${totalRounds} (${settings.reviewer.harness})…`,
      });
      const reviewerCwd = isRemote
        ? await (ops.getLocalHome ? ops.getLocalHome() : homeDir().catch(() => "/tmp"))
        : input.projectCwd;
      const reviewerSession = makePipelineSession(
        reviewerCwd,
        `Review #${round}: ${initialRun.title}`,
        settings.reviewer,
        isRemote ? undefined : worktreeCwd,
      );
      host.add(reviewerSession);
      updatePipelineRun(runId, { reviewerSessionId: reviewerSession.id });

      const reviewOutcome = await host.run(
        reviewerSession.id,
        buildReviewerPrompt({
          title: initialRun.title,
          instruction: initialRun.instruction,
          diff,
          verification: verificationSummary,
          round,
          maxRounds: totalRounds,
          targetScore: settings.targetScore,
        }),
      );
      checkCancelled();
      if (reviewOutcome.status !== "completed") {
        throw new Error(reviewOutcome.error || "Reviewer Irgat başarısız oldu.");
      }

      const verdict = parseReviewVerdict(reviewOutcome.text, settings.targetScore);
      updatePipelineRun(runId, (cur) => ({
        ...cur,
        reviews: [
          ...cur.reviews,
          {
            round,
            verdict: verdict.verdict,
            summary: verdict.summary,
            findings: verdict.findings,
            ...(verdict.score !== undefined ? { score: verdict.score } : {}),
            ...(verdict.dqReasons.length ? { dqReasons: verdict.dqReasons } : {}),
            ...(verdict.axes ? { axes: verdict.axes } : {}),
            at: Date.now(),
          },
        ],
      }));

      if (verdict.verdict === "APPROVE") {
        approved = true;
        approvedDiff = diff;
        break;
      }

      if (verdict.verdict === "CHANGES_REQUESTED" && round < totalRounds) {
        await runPatchTurn({
          runId,
          title: initialRun.title,
          round,
          maxRounds: settings.maxPatchRounds,
          targetScore: settings.targetScore,
          freshPatchOnRetry: settings.freshPatchOnRetry,
          projectCwd: input.projectCwd,
          worktreeCwd,
          builderSessionId,
          remoteMachineId,
          patcherMode: settings.patcherMode,
          patcherChoice,
          host,
          ops,
          verdict,
        });
        continue;
      }

      // Exhausted patch rounds or NEEDS_HUMAN
      const detail =
        verdict.verdict === "NEEDS_HUMAN"
          ? verdict.summary
          : `${settings.maxPatchRounds} patch turu sonrası hâlâ bulgu var: ${verdict.summary}`;
      updatePipelineRun(runId, {
        status: "needs_attention",
        statusDetail: detail,
        finishedAt: Date.now(),
      });
      await replyGithub("needs_attention", detail, undefined, verdict.findings);
      if (settings.notifyOnReady) {
        await ops.notify(
          builderSessionId,
          `Code Pipeline · ${initialRun.title}`,
          "İncelemen gerekiyor",
          detail,
          `pipeline:${runId}`,
          { projectCwd: input.projectCwd, kind: "input" },
        );
      }
      return getPipelineRun(runId) ?? initialRun;
    }

    if (!approved || !approvedDiff) {
      return getPipelineRun(runId) ?? initialRun;
    }

    // 4. Publish: Commit, Push, Auto-PR + Notification
    checkCancelled();
    const current = getPipelineRun(runId) ?? initialRun;
    let prInfo: PipelinePrInfo | undefined;

    if (settings.autoCreatePr) {
      updatePipelineRun(runId, {
        status: "publishing",
        statusDetail: "Commit atılıyor, push ediliyor ve PR açılıyor…",
      });
      await ops.stageAll(worktreeCwd);
      try {
        await ops.commit(
          worktreeCwd,
          buildPrTitle(
            initialRun.title,
            source.kind === "github_comment" && source.itemKind === "issue"
              ? source.number
              : undefined,
          ),
        );
      } catch (err) {
        if (!isNothingToCommitError(err)) throw err;
      }
      await ops.push(worktreeCwd, true);
      checkCancelled();

      const repo =
        source.kind === "github_comment"
          ? source.repo
          : await ops.getGithubRepo(worktreeCwd);
      const existingPr = await ops.prStatus(worktreeCwd).catch(() => null);
      const issueNumber =
        source.kind === "github_comment" && source.itemKind === "issue"
          ? source.number
          : undefined;
      const prTitle = buildPrTitle(initialRun.title, issueNumber);
      const prBody = buildPrBody({
        instruction: initialRun.instruction,
        builder: settings.builder,
        reviewer: settings.reviewer,
        rounds: current.round,
        targetScore: settings.targetScore,
        reviews: current.reviews.map((r) => ({
          round: r.round,
          verdict: r.verdict,
          summary: r.summary,
          findingsCount: r.findings.length,
          score: r.score,
          dqReasons: r.dqReasons,
        })),
        verification: current.lastCheck
          ? { command: current.lastCheck.command, status: current.lastCheck.status }
          : undefined,
        issueNumber,
      });

      if (existingPr) {
        prInfo = {
          repo,
          number: existingPr.number,
          url: existingPr.url,
          title: existingPr.title || prTitle,
          state: "open",
        };
      } else {
        const prUrl = await ops.prCreate(
          worktreeCwd,
          prTitle,
          prBody,
          approvedDiff.base,
          activeBranch,
          repo,
        );
        const statusAfter = await ops.prStatus(worktreeCwd).catch(() => null);
        const number = statusAfter?.number ?? parsePrNumberFromUrl(prUrl) ?? 0;
        prInfo = {
          repo,
          number,
          url: statusAfter?.url || prUrl,
          title: statusAfter?.title || prTitle,
          state: "open",
        };
      }
    }

    const lastReview = current.reviews[current.reviews.length - 1];
    const summaryText =
      lastReview?.summary || "Kod yazıldı, review onaylandı ve PR hazır.";
    updatePipelineRun(runId, {
      status: "ready_to_merge",
      statusDetail: prInfo
        ? `PR #${prInfo.number} açıldı — tek tıkla merge hazır`
        : "Review onaylandı — branch hazır",
      ...(prInfo ? { pr: prInfo } : {}),
      finishedAt: Date.now(),
    });

    await replyGithub("ready_to_merge", summaryText, prInfo?.url);
    if (settings.notifyOnReady) {
      await ops.notify(
        builderSessionId,
        prInfo
          ? `PR #${prInfo.number} Hazır · ${initialRun.title}`
          : `Hazır · ${initialRun.title}`,
        prInfo ? "Review geçti · Tek tıkla merge edebilirsin" : "Review geçti",
        summaryText,
        `pipeline:${runId}`,
        { projectCwd: input.projectCwd, kind: "finished" },
      );
    }
    return getPipelineRun(runId) ?? initialRun;
  } catch (err) {
    if (ctrl.cancelled || (err instanceof Error && err.message === "PIPELINE_CANCELLED")) {
      updatePipelineRun(runId, {
        status: "cancelled",
        statusDetail: "İptal edildi",
        finishedAt: Date.now(),
      });
      return getPipelineRun(runId) ?? initialRun;
    }
    const message = errorText(err);
    updatePipelineRun(runId, {
      status: "failed",
      statusDetail: message,
      error: message,
      finishedAt: Date.now(),
    });
    await replyGithub("failed", message);
    return getPipelineRun(runId) ?? initialRun;
  } finally {
    activeControllers.delete(runId);
  }
}

async function runPatchTurn(params: {
  runId: string;
  title: string;
  round: number;
  maxRounds: number;
  targetScore: number;
  freshPatchOnRetry: boolean;
  projectCwd: string;
  worktreeCwd: string;
  builderSessionId: string;
  remoteMachineId?: string;
  patcherMode: "builder" | "custom";
  patcherChoice: PipelineModelChoice;
  host: PipelineAgentHost;
  ops: PipelineOps;
  verdict?: ReturnType<typeof parseReviewVerdict>;
  verificationFailure?: { command: string; output: string };
}) {
  // Context-bloat recovery: round 2+ spawns a fresh Patcher session on the same
  // worktree/branch so the agent isn't weighed down by stale history.
  const useFreshSession =
    params.patcherMode === "custom" ||
    (params.freshPatchOnRetry && params.round >= 2);
  updatePipelineRun(params.runId, {
    status: "patching",
    statusDetail: `Patch Tur ${params.round}/${params.maxRounds}${useFreshSession ? " (taze oturum)" : ""} (${params.patcherChoice.harness})…`,
  });
  const patchPrompt = buildPatcherPrompt({
    title: params.title,
    round: params.round,
    maxRounds: params.maxRounds,
    targetScore: params.targetScore,
    verdict: params.verdict,
    verificationFailure: params.verificationFailure,
    freshSession: useFreshSession,
  });

  if (params.remoteMachineId && params.ops.runRemotePatch && !useFreshSession) {
    const outcome = await params.ops.runRemotePatch({
      machineId: params.remoteMachineId,
      sessionId: params.builderSessionId,
      prompt: patchPrompt,
      requestId: `pipeline:${params.runId}:patch:${params.round}`,
    });
    if (outcome.status !== "completed") {
      throw new Error(outcome.error || "Patch Irgat başarısız oldu.");
    }
    return;
  }

  if (isRemoteProjectPath(params.projectCwd) && params.ops.runRemoteBuild) {
    const remotePatch = await params.ops.runRemoteBuild({
      projectCwd: params.projectCwd,
      worktreeCwd: params.worktreeCwd,
      choice: params.patcherChoice,
      prompt: patchPrompt,
      requestId: `pipeline:${params.runId}:patch:${params.round}`,
    });
    if (remotePatch.outcome.status !== "completed") {
      throw new Error(remotePatch.outcome.error || "Patch Irgat başarısız oldu.");
    }
    return;
  }

  let targetSessionId = params.builderSessionId;
  if (useFreshSession) {
    const patchSession = makePipelineSession(
      params.projectCwd,
      `Patch #${params.round}: ${params.title}`,
      params.patcherChoice,
      params.worktreeCwd,
    );
    params.host.add(patchSession);
    targetSessionId = patchSession.id;
  }
  const outcome = await params.host.run(targetSessionId, patchPrompt);
  if (outcome.status !== "completed") {
    throw new Error(outcome.error || "Patch Irgat başarısız oldu.");
  }
}

/** One-click merge from Fleet / Pipeline card. */
export async function mergePipelinePr(
  runId: string,
  overrideMethod?: PipelineMergeMethod,
  ops: PipelineOps = defaultOps,
): Promise<PipelineRun> {
  const run = getPipelineRun(runId);
  if (!run) throw new Error("Pipeline run not found");
  if (!run.pr || !run.pr.repo || !run.pr.number) {
    throw new Error("Bu pipeline için açık bir Pull Request bulunamadı.");
  }
  const settings = loadCodePipelineSettings();
  const method = overrideMethod ?? settings.mergeMethod;

  updatePipelineRun(runId, {
    statusDetail: `Merge ediliyor (${method})…`,
  });

  await ops.prAction(run.projectCwd, run.pr.repo, run.pr.number, method);

  const mergedAt = Date.now();
  const updated = updatePipelineRun(runId, (cur) => ({
    ...cur,
    status: "merged",
    statusDetail: `PR #${cur.pr?.number ?? ""} merge edildi (${method})`,
    pr: cur.pr
      ? { ...cur.pr, state: "merged", mergedAt, mergeMethod: method }
      : cur.pr,
    finishedAt: mergedAt,
  }));

  if (settings.cleanupWorktreeAfterMerge && run.worktreeCwd) {
    await ops.removeWorktree(run.projectCwd, run.worktreeCwd);
  }
  return updated ?? run;
}
