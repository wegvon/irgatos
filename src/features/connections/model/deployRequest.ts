/** A remote agent's request for a deploy that runs on this Mac. Shared by
 * the host (which records it on the session) and the app (which runs it). */
export type DeployTarget = "prod" | "staging" | "status";
export type DeployStatus =
  | "pending_approval"
  | "syncing"
  | "running"
  | "succeeded"
  | "failed"
  | "denied";

export type DeployRequest = {
  id: string;
  target: DeployTarget;
  note?: string;
  branch: string | null;
  commit: string | null;
  dirty: boolean;
  status: DeployStatus;
  requestedAt: number;
  updatedAt: number;
  exitCode?: number | null;
  urls?: string[];
  /** Scrubbed and trimmed by the Mac before it reaches the host. */
  output?: string;
};

export const DEPLOY_TARGETS: readonly DeployTarget[] = ["prod", "staging", "status"];
export const DEPLOY_STATUSES: readonly DeployStatus[] = [
  "pending_approval",
  "syncing",
  "running",
  "succeeded",
  "failed",
  "denied",
];
export const DEPLOY_TARGET_LABELS: Record<DeployTarget, string> = {
  prod: "Production",
  staging: "Staging",
  status: "Status check",
};
/** The most output kept on a request (the Mac sends at most this much). */
export const MAX_DEPLOY_OUTPUT = 8 * 1024;

export const isDeployTarget = (value: unknown): value is DeployTarget =>
  DEPLOY_TARGETS.includes(value as DeployTarget);
export const isDeployStatus = (value: unknown): value is DeployStatus =>
  DEPLOY_STATUSES.includes(value as DeployStatus);
export const deployFinished = (status: DeployStatus) =>
  status === "succeeded" || status === "failed" || status === "denied";

/** Requests still waiting for the user's click. */
export const pendingDeploys = (requests: readonly DeployRequest[] | undefined) =>
  (requests ?? []).filter((request) => request.status === "pending_approval");

/** What the remote agent reads when its request ends. */
export function deployResultMessage(request: DeployRequest): string {
  const what = `${DEPLOY_TARGET_LABELS[request.target]} deploy ${request.id}`;
  if (request.status === "denied") return `[Mac deploy] ${what} was denied by the user.`;
  const lines = [
    `[Mac deploy] ${what} ${request.status === "succeeded" ? "succeeded" : "failed"}` +
      (request.exitCode != null ? ` (exit ${request.exitCode})` : "") +
      ".",
  ];
  if (request.urls?.length) lines.push(`URLs: ${request.urls.join(" ")}`);
  if (request.output?.trim())
    lines.push("Last output:", "```", request.output.trim().slice(-4000), "```");
  if (request.status === "failed")
    lines.push("Fix the problem, commit, and request the deploy again if needed.");
  return lines.join("\n");
}
