import { beforeEach, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ remote: vi.fn(), invoke: vi.fn() }));
vi.mock("./connections", () => ({ remoteRequest: calls.remote }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: calls.invoke }));

import { browserInstructions, runRemoteBrowserRequest } from "./remoteBrowser";

beforeEach(() => {
  calls.remote.mockReset();
  calls.invoke.mockReset();
});

it("hands a host's browser request to the native side for this chat", async () => {
  calls.invoke.mockResolvedValue(undefined);
  await runRemoteBrowserRequest("m1", "h1", { id: "r1", action: "browser.read", input: { maxChars: 10 } });
  expect(calls.invoke).toHaveBeenCalledWith("remote_browser_run", {
    machineId: "m1",
    sessionId: "h1",
    requestId: "r1",
    action: "browser.read",
    input: { maxChars: 10 },
  });
});

it("ignores anything that is not a browser request", async () => {
  for (const data of [
    undefined,
    { id: "r1", action: "secrets.list", input: {} },
    { id: "r1", action: "browser.read", input: [] },
    { action: "browser.read", input: {} },
  ])
    await runRemoteBrowserRequest("m1", "h1", data);
  await runRemoteBrowserRequest("m1", undefined, { id: "r1", action: "browser.read", input: {} });
  expect(calls.invoke).not.toHaveBeenCalled();
});

it("keeps the chat running when the native side fails", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  calls.invoke.mockRejectedValue(new Error("Machine is unreachable"));
  await expect(
    runRemoteBrowserRequest("m1", "h1", { id: "r1", action: "browser.state", input: {} }),
  ).resolves.toBeUndefined();
  expect(warn).toHaveBeenCalled();
  warn.mockRestore();
});

it("reads the agent's instructions, and none from an older host", async () => {
  calls.remote.mockResolvedValueOnce({ text: "curl the Mac's Browser" });
  expect(await browserInstructions("m1", "h1")).toBe("curl the Mac's Browser");
  expect(calls.remote).toHaveBeenCalledWith("m1", "browser.instructions", { sessionId: "h1" });
  calls.remote.mockRejectedValueOnce(new Error("Unknown method"));
  expect(await browserInstructions("m1", "h1")).toBeUndefined();
});
