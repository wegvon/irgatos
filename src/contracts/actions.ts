/**
 * The canonical names every side of the app agrees on. The Rust relay
 * (`src-tauri/src/web_access.rs`, `src-tauri/src/remote.rs`) keeps its own
 * copies; `parity.test.ts` fails as soon as the two drift apart.
 */

/** Web Access reads, relayed with GET. */
export const WEB_READ_ACTIONS = [
  "overview",
  "session",
  "projects",
  "ideas",
  "services",
  "irgats",
  "pushKey",
  "mail",
  "mailThread",
  "search",
  "inbox",
  "inboxItem",
  "usage",
  "agents",
  "automations",
  "automationRuns",
  "irgat",
  "irgatOptions",
  "voice",
  "image",
  "history",
  "models",
  "branches",
  "worktrees",
  "goals",
  "autoReview",
  "irgatGroups",
  "irgatGroup",
  "projectBrowse",
] as const;

/** Web Access writes, relayed with POST and the `X-Irgatos-Web` header. */
export const WEB_WRITE_ACTIONS = [
  "upload",
  "send",
  "approval",
  "answer",
  "stop",
  "renameChat",
  "forkChat",
  "deleteChat",
  "removeWorktree",
  "newChat",
  "irgatOpen",
  "irgatNewChat",
  "ideaAdd",
  "ideaUpdate",
  "ideaMove",
  "ideaDelete",
  "pushSubscribe",
  "pushUnsubscribe",
  "mailMarkRead",
  "automationRun",
  "automationEnabled",
  "irgatCreate",
  "irgatUpdate",
  "irgatSoul",
  "irgatForget",
  "irgatHabit",
  "irgatTask",
  "voiceReply",
  "voiceAudio",
  "nextPrompt",
  "dictateStart",
  "dictateChunk",
  "dictateFinish",
  "inboxStart",
  "setModel",
  "setEffort",
  "setMode",
  "secretApproval",
  "deploy",
  "live",
  "goalDone",
  "goalResume",
  "reviewMark",
  "setAutoReview",
  "irgatGroupCreate",
  "irgatGroupSend",
  "irgatGroupStop",
  "irgatGroupDelete",
  "projectAdd",
  "projectRemove",
] as const;

/** Feed, Notes, Board and Artifacts reads. */
export const WORKSPACE_READ_ACTIONS = [
  "feed",
  "feedTrending",
  "notes",
  "note",
  "board",
  "artifacts",
  "artifact",
] as const;

/** Feed, Notes and Board writes. */
export const WORKSPACE_WRITE_ACTIONS = [
  "feedMark",
  "feedMarkAll",
  "feedInterest",
  "feedInterestDelete",
  "feedCollect",
  "noteSave",
  "noteDelete",
  "noteChat",
  "boardAdd",
  "boardUpdate",
  "boardMove",
  "boardDelete",
  "boardOpenChat",
] as const;

/** An HTML artifact's own page, read with GET inside a sandboxed frame. */
export const WEB_ARTIFACT_FRAME = "artifactFrame";

/** Host RPC methods the desktop forwards to a connected machine. */
export const REMOTE_RPC_METHODS = [
  "environment.describe",
  "projects.list",
  "projects.browse",
  "projects.open",
  "projects.copyGit",
  "projects.copyArchiveBegin",
  "projects.copyArchiveChunk",
  "projects.copyArchiveFinish",
  "projects.gitSync",
  "deploy.instructions",
  "deploy.resolve",
  "browser.instructions",
  "models.list",
  "providers.refresh",
  "sessions.list",
  "sessions.update",
  "sessions.delete",
  "sessions.sync",
  "sessions.syncChunk",
  "commands.dispatch",
  "attachments.upload",
  "attachments.read",
  "devices.revokeSelf",
  "git.diff",
  "git.branches",
  "git.switch",
  "git.createBranch",
  "git.worktrees",
  "git.worktreeCreate",
  "git.worktreeRemove",
  "files.read",
  "files.list",
  "files.index",
  "workspace.run",
  "files.search",
  "files.searchContent",
  "files.create",
  "files.write",
  "git.index",
  "git.fileDiff",
  "git.action",
  "usage.read",
] as const;

/** Host methods only a host's own clients call; the desktop never forwards them. */
export const HOST_ONLY_RPC_METHODS = [
  "sessions.get",
  "events.read",
  // Sent by the Mac's native side only, with the Browser's answer.
  "browser.resolve",
] as const;

/** Every method the Irgatos Host answers. */
export const HOST_RPC_METHODS = [
  ...REMOTE_RPC_METHODS,
  ...HOST_ONLY_RPC_METHODS,
] as const;

export type WebReadAction =
  | (typeof WEB_READ_ACTIONS)[number]
  | (typeof WORKSPACE_READ_ACTIONS)[number];
export type WebWriteAction =
  | (typeof WEB_WRITE_ACTIONS)[number]
  | (typeof WORKSPACE_WRITE_ACTIONS)[number];
export type WebAction =
  | WebReadAction
  | WebWriteAction
  | typeof WEB_ARTIFACT_FRAME;
export type RemoteRpcMethod = (typeof REMOTE_RPC_METHODS)[number];
export type HostRpcMethod = (typeof HOST_RPC_METHODS)[number];

const oneOf =
  <T extends string>(values: readonly T[]) =>
  (value: unknown): value is T =>
    typeof value === "string" && (values as readonly string[]).includes(value);

export const isWebReadAction = oneOf<WebReadAction>([
  ...WEB_READ_ACTIONS,
  ...WORKSPACE_READ_ACTIONS,
]);
export const isWebWriteAction = oneOf<WebWriteAction>([
  ...WEB_WRITE_ACTIONS,
  ...WORKSPACE_WRITE_ACTIONS,
]);
export const isRemoteRpcMethod = oneOf<RemoteRpcMethod>(REMOTE_RPC_METHODS);
export const isHostRpcMethod = oneOf<HostRpcMethod>(HOST_RPC_METHODS);

/** The HTTP method the relay takes for an action, or `undefined` when it has none. */
export function webActionMethod(action: unknown): "GET" | "POST" | undefined {
  if (isWebReadAction(action) || action === WEB_ARTIFACT_FRAME) return "GET";
  return isWebWriteAction(action) ? "POST" : undefined;
}
