import { describe, expect, it } from "vitest";
import {
  isRemoteRpcMethod,
  webActionMethod,
  WEB_ARTIFACT_FRAME,
} from "./actions";
import { HOST_PROTOCOL_VERSION, readHostRpcRequest } from "./hostRpc";
import { jsonRpcIdOf, readJsonRpcRequest } from "./jsonRpc";
import { readWebApiEnvelope, webApiError, webApiOk } from "./webAccess";

describe("actions", () => {
  it("routes reads to GET and writes to POST", () => {
    expect(webActionMethod("overview")).toBe("GET");
    expect(webActionMethod("feed")).toBe("GET");
    expect(webActionMethod(WEB_ARTIFACT_FRAME)).toBe("GET");
    expect(webActionMethod("send")).toBe("POST");
    expect(webActionMethod("boardMove")).toBe("POST");
    expect(webActionMethod("nope")).toBeUndefined();
    expect(webActionMethod(42)).toBeUndefined();
  });

  it("knows the forwarded host methods", () => {
    expect(isRemoteRpcMethod("providers.refresh")).toBe(true);
    expect(isRemoteRpcMethod("sessions.get")).toBe(false);
    expect(isRemoteRpcMethod("git.arbitrary")).toBe(false);
  });
});

describe("host RPC", () => {
  it("normalizes a request", () => {
    expect(
      readHostRpcRequest({
        version: HOST_PROTOCOL_VERSION,
        environmentId: "env",
        method: "projects.list",
        params: { a: 1 },
      }),
    ).toEqual({
      version: 1,
      environmentId: "env",
      method: "projects.list",
      params: { a: 1 },
    });
    expect(
      readHostRpcRequest({ version: 1, method: 7, params: [1], environmentId: 3 }),
    ).toEqual({ version: 1, method: "", params: {} });
  });

  it("refuses other shapes and versions", () => {
    expect(() => readHostRpcRequest([])).toThrow("Invalid request");
    expect(() => readHostRpcRequest(null)).toThrow("Invalid request");
    expect(() => readHostRpcRequest({ version: 2, method: "x" })).toThrow(
      "Incompatible protocol version",
    );
  });
});

describe("Web Access envelope", () => {
  it("reads success and failure", () => {
    expect(readWebApiEnvelope({ ok: true, result: { a: 1 } })).toEqual({
      ok: true,
      result: { a: 1 },
    });
    expect(readWebApiEnvelope({ ok: false, error: "No" })).toEqual({
      ok: false,
      error: "No",
    });
    expect(readWebApiEnvelope({ error: 5 })).toEqual({ ok: false });
    expect(readWebApiEnvelope(null)).toBeNull();
    expect(readWebApiEnvelope("ok")).toBeNull();
  });

  it("builds envelopes", () => {
    expect(webApiOk(1)).toEqual({ ok: true, result: 1 });
    expect(webApiError(new Error("Boom"))).toEqual({ ok: false, error: "Boom" });
    expect(webApiError("plain")).toEqual({ ok: false, error: "plain" });
  });
});

describe("JSON-RPC", () => {
  it("reads requests and notifications", () => {
    expect(
      readJsonRpcRequest({ jsonrpc: "2.0", id: 1, method: "ping", params: { a: 1 } }),
    ).toEqual({ jsonrpc: "2.0", id: 1, method: "ping", params: { a: 1 } });
    expect(readJsonRpcRequest({ method: "notifications/initialized" })).toEqual({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(readJsonRpcRequest({ id: 1, method: "x", params: [1] })).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "x",
    });
  });

  it("rejects what is not a request", () => {
    expect(readJsonRpcRequest({ id: 1 })).toBeNull();
    expect(readJsonRpcRequest({ id: {}, method: "x" })).toBeNull();
    expect(readJsonRpcRequest([{ method: "x" }])).toBeNull();
    expect(jsonRpcIdOf({ id: "a" })).toBe("a");
    expect(jsonRpcIdOf({ id: {} })).toBeNull();
    expect(jsonRpcIdOf("x")).toBeNull();
  });
});
