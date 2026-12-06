import type { Attachment, ComposerTurnOptions, PlanBuildTarget } from "../../sessions/model/session";
import type { ApprovalDecision, UserQuestionReply } from "../../../integrations/harness";

type RemoteActions = {
  buildPlan: (blockId: string, target?: PlanBuildTarget) => void;
  submit: (text: string, attachments: Attachment[], options?: ComposerTurnOptions) => boolean | void;
  saveDraft: (text: string, attachments: Attachment[]) => boolean | void;
  stop: () => void;
  compact: () => boolean;
  approve: (requestId: number, decision: ApprovalDecision) => void;
  answer: (requestId: number, reply: UserQuestionReply) => void;
};

const actions = new Map<string, RemoteActions>();

export function registerRemoteSessionActions(shellId: string, value: RemoteActions) {
  actions.set(shellId, value);
  return () => {
    if (actions.get(shellId) === value) actions.delete(shellId);
  };
}

export function buildRemotePlan(shellId: string, blockId: string, target?: PlanBuildTarget) {
  actions.get(shellId)?.buildPlan(blockId, target);
}

export function remoteSessionActions(shellId: string): RemoteActions | undefined {
  return actions.get(shellId);
}

/**
 * A remote chat takes turns only once its pane has mounted, reached the
 * machine and loaded its models. A chat launched in the background (from the
 * phone page, the MCP server or the quick composer) gets its first turn before
 * any of that, so keep offering it until the pane takes it. A refused submit
 * has no side effects, so offering it again cannot send it twice.
 */
export async function submitWhenRemoteReady(
  shellId: string,
  attempt: (actions: RemoteActions) => boolean | void,
  {
    timeoutMs = 45_000,
    intervalMs = 400,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    now = () => Date.now(),
  } = {},
): Promise<boolean> {
  const deadline = now() + timeoutMs;
  for (;;) {
    const current = actions.get(shellId);
    if (current && attempt(current)) return true;
    if (now() >= deadline) return false;
    await sleep(intervalMs);
  }
}
