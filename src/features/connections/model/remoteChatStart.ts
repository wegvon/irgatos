import type {
  Attachment,
  HarnessId,
  RuntimeMode,
} from "../../sessions/model/session";
import { withStandingPrompt } from "../../sessions/model/standingPrompt";
import { temporaryWorktreeBranchName } from "../../source-control/model/worktrees";
import {
  loadRemoteSession,
  rememberRemotePendingWorktree,
  rememberRemoteSession,
  remoteRequest,
} from "./connections";
import {
  isRemoteProvider,
  type CommandReceipt,
  type HostCommand,
  type HostWorktree,
  type RemoteMachine,
} from "./protocol";
import { uploadRemoteAttachments } from "./remoteAttachments";
import { deployInstructions } from "./remoteDeploy";
import { browserInstructions } from "./remoteBrowser";
import type { RemoteProject } from "./remoteProjects";
import {
  BEFORE_TURN_TIMEOUT_MS,
  pullRemoteBeforeTurn,
  withTimeout,
} from "./remoteSync";

export type RemoteChatStart = {
  /** The tab's own session id, bound to the host session once it exists. */
  shellId: string;
  prompt: string;
  attachments?: Attachment[];
  harness: HarnessId;
  model: string;
  modelSettings?: Record<string, string>;
  runtimeMode: RuntimeMode;
  intent?: "plan";
  /** A branch to start a new worktree from; unset runs in the checkout. */
  worktreeBase?: string;
};

/** A host error as the caller should read it, without the "Error: " prefix. */
function hostError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  return new Error(String(reason).replace(/^Error: /, ""));
}

const dispatch = (machineId: string, command: HostCommand) =>
  remoteRequest<CommandReceipt>(machineId, "commands.dispatch", command);

/**
 * Starts a chat on its machine without its pane: worktree, host session and
 * first turn, in order. Resolves with the host session id once the first turn
 * reached the host; rejects with the host's error and binds nothing otherwise.
 */
export async function startRemoteChat(
  project: RemoteProject,
  machine: RemoteMachine,
  start: RemoteChatStart,
): Promise<string> {
  if (!isRemoteProvider(start.harness))
    throw new Error(`${start.harness} cannot run on this project's machine.`);
  try {
    await pullRemoteBeforeTurn(machine.id, project);
    const attachments = await uploadRemoteAttachments(
      machine.id,
      start.attachments ?? [],
    );
    let tree: HostWorktree | undefined;
    if (start.worktreeBase)
      tree = await remoteRequest<HostWorktree>(machine.id, "git.worktreeCreate", {
        projectId: project.projectId,
        cwd: project.cwd,
        branch: temporaryWorktreeBranchName(),
        base: start.worktreeBase,
        existing: false,
      });
    const created = await dispatch(machine.id, {
      type: "create",
      commandId: crypto.randomUUID(),
      projectId: project.projectId,
      ...(tree ? { worktreeCwd: tree.path } : {}),
      ...(tree?.branch ? { autoWorktreeBranch: tree.branch } : {}),
      harness: start.harness,
      model: start.model,
      modelSettings: start.modelSettings ?? {},
      runtimeMode: start.runtimeMode,
    });
    const hostId = created.sessionId;
    try {
      const deploy = await withTimeout(
        deployInstructions(machine.id, project, hostId),
        BEFORE_TURN_TIMEOUT_MS,
      ).catch(() => undefined);
      const browser = await withTimeout(
        browserInstructions(machine.id, hostId),
        BEFORE_TURN_TIMEOUT_MS,
      ).catch(() => undefined);
      const context = [withStandingPrompt(start.shellId).context, deploy, browser]
        .filter(Boolean)
        .join("\n\n");
      await dispatch(machine.id, {
        type: "send",
        commandId: crypto.randomUUID(),
        sessionId: hostId,
        text: start.prompt,
        attachments,
        intent: start.intent ?? "default",
        ...(context ? { context } : {}),
      });
    } catch (reason) {
      // An empty host session would only clutter the project's list.
      await remoteRequest(machine.id, "sessions.delete", {
        projectId: project.projectId,
        sessionId: hostId,
      }).catch(() => undefined);
      throw reason;
    }
    if (tree) rememberRemotePendingWorktree(start.shellId, tree.path);
    rememberRemoteSession(start.shellId, hostId);
    return hostId;
  } catch (reason) {
    throw hostError(reason);
  }
}

/**
 * Sends a follow-up straight to a started host session, for a chat whose pane
 * is not there to take it. A running turn gets it queued on the host.
 */
export async function sendRemoteTurn(
  project: RemoteProject,
  machine: RemoteMachine,
  hostId: string,
  text: string,
  attachments: Attachment[],
  intent: "default" | "plan" = "default",
): Promise<void> {
  try {
    const snapshot = await loadRemoteSession(machine.id, hostId);
    await pullRemoteBeforeTurn(machine.id, project);
    const refs = await uploadRemoteAttachments(machine.id, attachments);
    const turn = {
      commandId: crypto.randomUUID(),
      sessionId: hostId,
      text,
      attachments: refs,
      intent,
    };
    await dispatch(
      machine.id,
      snapshot.status === "running" || snapshot.session.busy
        ? { type: "queue", ...turn }
        : { type: "send", ...turn },
    );
  } catch (reason) {
    throw hostError(reason);
  }
}
