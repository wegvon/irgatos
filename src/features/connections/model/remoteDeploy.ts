import { listen } from "@tauri-apps/api/event";
import { remoteRequest } from "./connections";
import { hasDeployCommand, runDeployOnMac, type DeployOutcome } from "./deployConfig";
import type { DeployRequest, DeployStatus, DeployTarget } from "./deployRequest";
import type { RemoteProject } from "./remoteProjects";
import { linkedConfig, linkedLocalRepo, remoteGitPush, remoteGitStatus } from "./remoteSync";

/** Where a remote chat's deploy requests live. */
export type RemoteDeployContext = {
  machineId: string;
  hostSessionId: string;
  remote: RemoteProject;
};

/** `runId` arrives once the Mac starts; it is what "Cancel on Mac" stops. */
export type DeployProgress = { stage: "syncing" | "running"; output?: string; runId?: string };

const contexts = new Map<string, RemoteDeployContext>();
const inFlight = new Set<string>();

/** A mounted remote chat registers itself so Fleet and the phone can approve. */
export function registerRemoteDeploy(shellId: string, context: RemoteDeployContext) {
  contexts.set(shellId, context);
  return () => {
    if (contexts.get(shellId) === context) contexts.delete(shellId);
  };
}

export const remoteDeployContext = (shellId: string) => contexts.get(shellId);
export const deployInFlight = (requestId: string) => inFlight.has(requestId);

const report = (
  context: RemoteDeployContext,
  requestId: string,
  status: Exclude<DeployStatus, "pending_approval">,
  extra: { exitCode?: number | null; urls?: string[]; output?: string } = {},
) =>
  remoteRequest<DeployRequest>(context.machineId, "deploy.resolve", {
    sessionId: context.hostSessionId,
    requestId,
    status,
    ...extra,
  });

const errorText = (reason: unknown) =>
  String(reason instanceof Error ? reason.message : reason).replace(/^Error: /, "");

let runSequence = 0;

/**
 * Pushes the remote branch if it is ahead, then runs the Mac's saved command
 * for `target` on that exact commit. `onProgress` gets stages and scrubbed
 * output while it runs.
 */
export async function deployFromRemote(
  machineId: string,
  remote: RemoteProject,
  target: DeployTarget,
  pinned: { branch: string | null; commit: string | null } | undefined,
  onProgress?: (progress: DeployProgress) => void,
): Promise<DeployOutcome> {
  onProgress?.({ stage: "syncing" });
  let status = await remoteGitStatus(machineId, remote.projectId);
  if (status.ahead > 0 && status.branch) {
    const pushed = await remoteGitPush(machineId, remote.projectId);
    if (pushed.outcome === "failed")
      throw new Error(`Could not push the remote branch: ${pushed.message ?? "rejected"}`);
    status = pushed;
  }
  const localPath = await linkedLocalRepo(remote, status.remoteUrl);
  if (!localPath)
    throw new Error("No Mac repo is linked to this project. Open the local copy here or link it in Deploy & Sync…");
  const runId = `deploy-${Date.now()}-${++runSequence}`;
  onProgress?.({ stage: "syncing", runId });
  const unlisten = await listen<{ runId: string; stage: DeployProgress["stage"]; output?: string }>(
    "irgat:remote-deploy-progress",
    (event) => {
      if (event.payload.runId === runId)
        onProgress?.({ stage: event.payload.stage, output: event.payload.output ?? undefined, runId });
    },
  );
  try {
    return await runDeployOnMac({
      runId,
      localPath,
      target,
      branch: pinned?.branch ?? status.branch,
      commit: pinned?.commit ?? status.head,
    });
  } finally {
    unlisten();
  }
}

/** The user's "Deploy on Mac" click on an agent's request. */
export async function approveRemoteDeploy(
  context: RemoteDeployContext,
  request: DeployRequest,
  onProgress?: (progress: DeployProgress) => void,
): Promise<DeployRequest> {
  if (inFlight.has(request.id)) throw new Error("This deploy is already running.");
  inFlight.add(request.id);
  try {
    await report(context, request.id, "syncing");
    let outcome: DeployOutcome;
    try {
      outcome = await deployFromRemote(
        context.machineId,
        context.remote,
        request.target,
        { branch: request.branch, commit: request.commit },
        (progress) => {
          if (progress.stage === "running" && !progress.output)
            void report(context, request.id, "running").catch(() => undefined);
          onProgress?.(progress);
        },
      );
    } catch (reason) {
      return await report(context, request.id, "failed", { output: errorText(reason) });
    }
    return await report(context, request.id, outcome.status, {
      exitCode: outcome.exitCode,
      urls: outcome.urls,
      output: outcome.output,
    });
  } finally {
    inFlight.delete(request.id);
  }
}

export const denyRemoteDeploy = (context: RemoteDeployContext, requestId: string) =>
  report(context, requestId, "denied");

/** Fleet / phone: decide a request of a remote chat that is open in a tab. */
export async function decideRemoteDeploy(
  shellId: string,
  request: DeployRequest,
  decision: "deploy" | "deny",
): Promise<DeployRequest> {
  const context = contexts.get(shellId);
  if (!context) throw new Error("Open this chat on the Mac to answer its deploy request.");
  return decision === "deny"
    ? denyRemoteDeploy(context, request.id)
    : approveRemoteDeploy(context, request);
}

/** The agent's how-to for Mac deploys, only when the linked repo has a deploy
 * command. Handed over as first-turn context; undefined otherwise. */
export async function deployInstructions(
  machineId: string,
  remote: RemoteProject,
  hostSessionId: string,
): Promise<string | undefined> {
  const status = await remoteGitStatus(machineId, remote.projectId);
  const { config } = await linkedConfig(remote, status.remoteUrl);
  if (!hasDeployCommand(config)) return undefined;
  const { text } = await remoteRequest<{ text: string }>(machineId, "deploy.instructions", {
    sessionId: hostSessionId,
  });
  return text;
}
