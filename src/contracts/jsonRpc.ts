/** JSON-RPC 2.0 as the MCP server speaks it on stdio, one message per line. */
import { isJsonObject, type JsonObject } from "./json";

export type JsonRpcId = string | number | null;

export type JsonRpcRequest = {
  jsonrpc: "2.0";
  /** Absent (or null) on a notification, which gets no response. */
  id?: JsonRpcId;
  method: string;
  params?: JsonObject;
};

export type JsonRpcError = { code: number; message: string };

export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id?: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id?: JsonRpcId; error: JsonRpcError };

export const JSON_RPC_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
} as const;

const isId = (value: unknown): value is JsonRpcId =>
  value === null || typeof value === "string" || typeof value === "number";

/** A decoded message as a request, or `null` when it is not one. */
export function readJsonRpcRequest(value: unknown): JsonRpcRequest | null {
  if (!isJsonObject(value) || typeof value.method !== "string") return null;
  if (value.id !== undefined && !isId(value.id)) return null;
  return {
    jsonrpc: "2.0",
    ...(value.id !== undefined ? { id: value.id } : {}),
    method: value.method,
    ...(isJsonObject(value.params) ? { params: value.params } : {}),
  };
}

/** The id to answer an invalid message with, when it carries one. */
export function jsonRpcIdOf(value: unknown): JsonRpcId {
  return isJsonObject(value) && isId(value.id) ? value.id : null;
}
