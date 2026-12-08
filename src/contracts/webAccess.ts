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
  editedPaths?: string[];
};

export type WebOverviewWire = Partial<
  Record<WebOverviewBucket, WebFleetEntryWire[]>
>;

export type WebBlockWire = {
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
  omitted?: number;
  blocks?: WebBlockWire[];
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
  }[];
  mode?: string;
};

export type WebNewChatResult = { sessionId: string };
