/**
 * The Irgatos Host's RPC: one JSON POST per call, answered with `result` or
 * `error`. The desktop sends it from Rust (`remote.rs`); the host answers it
 * in `host/server.ts`.
 */
import { isJsonObject, type JsonObject } from "./json";

export const HOST_PROTOCOL_VERSION = 1;

export type HostRpcRequest = {
  version: typeof HOST_PROTOCOL_VERSION;
  /** Absent only on `environment.describe`, which tells the client the id. */
  environmentId?: string;
  /** Unchecked: an unknown method is answered as unsupported by the host. */
  method: string;
  params: JsonObject;
};

export type HostRpcResponse<T = unknown> = { result: T } | { error: string };

/** Checks a decoded request body; throws the message the host answers with. */
export function readHostRpcRequest(value: unknown): HostRpcRequest {
  if (!isJsonObject(value)) throw new Error("Invalid request");
  if (value.version !== HOST_PROTOCOL_VERSION)
    throw new Error("Incompatible protocol version");
  return {
    version: HOST_PROTOCOL_VERSION,
    ...(typeof value.environmentId === "string"
      ? { environmentId: value.environmentId }
      : {}),
    method: typeof value.method === "string" ? value.method : "",
    params: isJsonObject(value.params) ? value.params : {},
  };
}
