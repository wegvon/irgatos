import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { RemoteRpcMethod } from "../../../contracts/actions";

/** What the desktop reports about its local engine; never its credential. */
export type LocalEngineStatus = {
  enabled: boolean;
  state: "stopped" | "starting" | "running" | "failed";
  port?: number;
  environmentId?: string;
  pid?: number;
  error?: string;
};

export type LocalEngineEventHandlers = {
  onEvent: (event: string, data: unknown) => void;
  /** Runs only when the stream stops on its own. */
  onEnd: (error?: string) => void;
};

/** How the transport reaches the engine; tests substitute their own. */
export type LocalEngineClient = {
  request<T>(method: RemoteRpcMethod, params?: unknown): Promise<T>;
  openEvents(
    sessionId: string,
    afterRev: number | undefined,
    handlers: LocalEngineEventHandlers,
  ): Promise<() => void>;
};

export const localEngineStatus = () =>
  invoke<LocalEngineStatus>("local_engine_status");

export const setLocalEngineEnabled = (enabled: boolean) =>
  invoke<LocalEngineStatus>("local_engine_set_enabled", { enabled });

export function localEngineRequest<T>(
  method: RemoteRpcMethod,
  params: unknown = {},
): Promise<T> {
  return invoke<T>("local_engine_request", { method, params });
}

const EVENTS = "irgat:local-engine-events";
type EventMessage = {
  streamId: string;
  event: string;
  data?: string;
  error?: string;
};

/** Subscribes to the engine's live changes of one session (`GET /events`).
 * The native side adds the credential; the returned function stops the
 * stream without calling `onEnd`. */
export async function openLocalEngineEvents(
  sessionId: string,
  afterRev: number | undefined,
  handlers: LocalEngineEventHandlers,
): Promise<() => void> {
  const streamId = crypto.randomUUID();
  let closed = false;
  let unlisten = () => {};
  const stop = () => {
    closed = true;
    unlisten();
  };
  unlisten = await listen<EventMessage>(EVENTS, ({ payload }) => {
    if (closed || payload?.streamId !== streamId) return;
    if (payload.event === "end") {
      stop();
      handlers.onEnd(payload.error);
      return;
    }
    let data: unknown;
    try {
      data = payload.data === undefined ? undefined : JSON.parse(payload.data);
    } catch {
      return;
    }
    handlers.onEvent(payload.event, data);
  });
  if (closed) unlisten();
  try {
    await invoke("local_engine_events_open", { streamId, sessionId, afterRev });
  } catch (reason) {
    stop();
    throw reason;
  }
  return () => {
    if (closed) return;
    stop();
    void invoke("local_engine_events_close", { streamId }).catch(() => {});
  };
}

export const tauriLocalEngineClient: LocalEngineClient = {
  request: localEngineRequest,
  openEvents: openLocalEngineEvents,
};
