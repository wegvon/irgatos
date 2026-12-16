/**
 * The Web Access API (`/api/<action>` on port 47620): the phone page, the
 * MCP server and the desktop's relay handler all speak it.
 */
import { isJsonObject } from "./json";

/** Every answer the relay sends back, success or not. */
export type WebApiEnvelope<T = unknown> =
  | { ok: true; result: T }
  | { ok: false; error?: string };

/** A decoded response body as an envelope, or `null` when it is not one. */
export function readWebApiEnvelope<T = unknown>(
  value: unknown,
): WebApiEnvelope<T> | null {
  if (!isJsonObject(value)) return null;
  if (value.ok === true) return { ok: true, result: value.result as T };
  return {
    ok: false,
    ...(typeof value.error === "string" ? { error: value.error } : {}),
  };
}

export const webApiOk = <T>(result: T): WebApiEnvelope<T> => ({
  ok: true,
  result,
});
export const webApiError = (error: unknown): WebApiEnvelope<never> => ({
  ok: false,
  error: error instanceof Error ? error.message : String(error),
});

/*
 * What an outside client reads, as it arrives over the network: a reply from
 * an older or newer app may lack any field, so each one is optional. The
 * app's full shapes in `features/web-access/model/protocol.ts` must stay
 * assignable to these (checked at compile time there).
 */

export const WEB_OVERVIEW_BUCKETS = [
  "needsYou",
  "running",
  "review",
  "interrupted",
  "idle",
] as const;
export type WebOverviewBucket = (typeof WEB_OVERVIEW_BUCKETS)[number];

export type WebQuestionWire = {
  id: string;
  header?: string;
  prompt?: string;
  multiSelect?: boolean;
  allowCustom?: boolean;
  options?: {
    id: string;
    label?: string;
    wireLabel?: string;
    description?: string;
    recommended?: boolean;
  }[];
};

export type WebRequestWire = {
  kind?: string;
  requestId?: number;
  label?: string;
  detail?: string;
  prompt?: { title?: string; questions?: WebQuestionWire[] };
};

export type WebAutoReviewFindingWire = {
  severity?: string;
  file?: string;
  line?: number;
  issue?: string;
  suggestion?: string;
};

export type WebAutoReviewStatusWire = {
  state: "reviewing" | "patching" | "approved" | "needs_attention" | "error";
  round?: number;
  maxRounds?: number;
  summary?: string;
  findingsCount?: number;
  findings?: WebAutoReviewFindingWire[];
  score?: number;
  dqReasons?: string[];
  reviewerHarness?: string;
  reviewerModel?: string;
  reviewerSessionId?: string;
  message?: string;
};

export type WebAutoReviewInfoWire = {
  enabled: boolean;
  mode: "inherit" | "on" | "off";
  projectEnabled: boolean;
  globalEnabled: boolean;
  status?: WebAutoReviewStatusWire;
};

export type WebPipelineReviewWire = {
  round?: number;
  verdict?: string;
  summary?: string;
  findingsCount?: number;
  findings?: WebAutoReviewFindingWire[];
  score?: number;
  dqReasons?: string[];
  at?: number;
};

export type WebPipelineRunWire = {
  id: string;
  title?: string;
  mode?: string;
  projectCwd?: string;
  worktreeCwd?: string;
  branch?: string;
  baseBranch?: string;
  status?: string;
  statusDetail?: string;
  round?: number;
  maxRounds?: number;
  builderSessionId?: string;
  reviewerSessionId?: string;
  reviews?: WebPipelineReviewWire[];
  pr?: {
    repo?: string;
    number?: number;
    url?: string;
    title?: string;
    state?: string;
  };
  error?: string;
  createdAt?: number;
  updatedAt?: number;
  finishedAt?: number;
};

export type WebAutoReviewOverviewWire = {
  settings?: {
    enabled?: boolean;
    reviewerHarness?: string;
    reviewerModel?: string;
    maxPatchRounds?: number;
    targetScore?: number;
  };
  projects?: {
    path: string;
    label?: string;
    autoReview: boolean;
  }[];
  sessions?: {
    sessionId: string;
    title?: string;
    project?: string;
    projectLabel?: string;
    branch?: string;
    mode: "inherit" | "on" | "off";
    enabled: boolean;
    status?: WebAutoReviewStatusWire;
  }[];
  pipelines?: WebPipelineRunWire[];
};

/** An open vault card: a value to use (approval) or to type in (request). */
export type WebSecretWaitWire = {
  kind?: "secretApproval" | "secretRequest";
  blockId?: string;
  approval?: {
    name?: string;
    label?: string;
    action?: string;
    target?: string;
    program?: string;
    interpreter?: boolean;
    chatScope?: string;
  };
  request?: {
    name?: string;
    label?: string;
    description?: string;
    hosts?: string[];
  };
};

/** A deploy a remote agent asked this Mac to run, still waiting. */
export type WebDeployWaitWire = {
  id?: string;
  target?: string;
  note?: string;
  branch?: string | null;
  commit?: string | null;
  dirty?: boolean;
};

export type WebWaitingTaskWire = {
  irgatId?: string;
  irgatName?: string;
  sessionId?: string;
  task?: { id?: string; title?: string; nextStep?: string; target?: string };
};

export type WebFleetEntryWire = {
  sessionId?: string;
  bucket?: string;
  title?: string;
  harness?: string;
  project?: string;
  projectLabel?: string;
  workCwd?: string;
  branch?: string;
  irgat?: string;
  activity?: string;
  requests?: WebRequestWire[];
  secrets?: WebSecretWaitWire[];
  deploys?: WebDeployWaitWire[];
  editedPaths?: string[];
  turnAt?: number;
  autoReview?: WebAutoReviewStatusWire;
};

export type WebOverviewWire = Partial<
  Record<WebOverviewBucket, WebFleetEntryWire[]>
> & { waitingTasks?: WebWaitingTaskWire[] };

export type WebBlockWire = {
  id?: string;
  at?: number;
  files?: string[];
  role?: string;
  text?: string;
  streaming?: boolean;
  tool?: { label?: string; status?: string; detail?: string; output?: string };
  approval?: { requestId: number; decided?: string };
};

export type WebSessionWire = {
  id?: string;
  title?: string;
  harness?: string;
  model?: string;
  effort?: { value?: string };
  projectLabel?: string;
  cwd?: string;
  branch?: string;
  busy?: boolean;
  activity?: string;
  requests?: WebRequestWire[];
  secrets?: WebSecretWaitWire[];
  deploys?: WebDeployWaitWire[];
  workCwd?: string;
  omitted?: number;
  blocks?: WebBlockWire[];
  autoReview?: WebAutoReviewInfoWire;
};

export type WebModelsWire = {
  harnesses?: {
    harness: string;
    title?: string;
    models?: {
      id: string;
      name?: string;
      effort?: { default?: string; options?: string[] };
    }[];
  }[];
};

export type WebProjectsWire = {
  projects?: {
    path?: string;
    label?: string;
    choice?: { harness?: string; model?: string };
    autoReview?: boolean;
    machine?: string;
  }[];
  mode?: string;
};

export type WebNewChatResult = { sessionId: string };

export type WebIrgatChatWire = {
  sessionId: string;
  title?: string;
  status?: string;
};

export type WebIrgatWire = {
  id: string;
  name?: string;
  paused?: boolean;
  projects?: string[];
  status?: string;
  activity?: string;
  /** Missing from builds before 2.14. */
  mainChat?: WebIrgatChatWire;
  chats?: WebIrgatChatWire[];
};

export type WebIrgatsWire = { enabled?: boolean; irgats?: WebIrgatWire[] };

/** `title` is missing from builds before 2.14. */
export type WebIrgatNewChatResult = { sessionId: string; title?: string };
