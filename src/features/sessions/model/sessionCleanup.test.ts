// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const { releaseSessionState } = await import("./sessionCleanup");
const { claimBrowserToolsHint } = await import("../../browser/model/browserAgent");
const { claimSecretsHint } = await import("../../secrets/model/secrets");
const { claimMacToolsHint } = await import("../../macTools/model/macTools");
const { recordAgentContext, planAgentContext } = await import("../../irgats/model/irgatFiles");
const { saveIrgatRotation, loadIrgatRotation } = await import("../../irgats/model/irgatRotation");

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
  invoke.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

it("forgets every per-session hint, receipt and Rust grant of a deleted session", () => {
  const files = { soulHash: "soul", memoryHash: "memory" };
  for (const claim of [claimBrowserToolsHint, claimSecretsHint, claimMacToolsHint])
    expect(claim("gone")).toBe(true);
  recordAgentContext("gone", "provider", files);
  saveIrgatRotation("gone", { at: 1, reason: "context", earlier: [] });
  releaseSessionState("gone");
  for (const claim of [claimBrowserToolsHint, claimSecretsHint, claimMacToolsHint])
    expect(claim("gone")).toBe(true);
  expect(planAgentContext("gone", "provider", files).soul).toBe(true);
  expect(loadIrgatRotation("gone")).toBeUndefined();
  expect(invoke).toHaveBeenCalledWith("control_release_session", { sessionId: "gone" });
  expect(invoke).toHaveBeenCalledWith("harness_forget_session", { sessionId: "gone" });
});

it("drops a deleted session's stored Irgat scope and mail access", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  releaseSessionState("gone");
  await vi.waitFor(() =>
    expect(invoke).toHaveBeenCalledWith("irgat_scope_remove_session", { sessionId: "gone" }),
  );
  expect(invoke).toHaveBeenCalledWith("mail_remove_session_access", { sessionId: "gone" });
});
