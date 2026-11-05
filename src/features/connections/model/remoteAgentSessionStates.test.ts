import { expect, it } from "vitest";
import type { HostSessionSummary } from "./protocol";
import { remoteBoardStatus, remoteLaunchedState } from "./remoteAgentSessionStates";

const summary = (extra: Partial<HostSessionSummary>): HostSessionSummary => ({
  id: "s", title: "t", harness: "claude", projectId: "p", revision: 1,
  status: "idle", updatedAt: 1, ...extra,
});

it("reads a remote session's state for cards and boards", () => {
  expect(remoteLaunchedState(summary({ status: "running", needsInput: true }))).toBe("input");
  expect(remoteLaunchedState(summary({ status: "running" }))).toBe("working");
  expect(remoteLaunchedState(summary({ draft: true }))).toBe("draft");
  expect(remoteLaunchedState(summary({ status: "interrupted" }))).toBe("stopped");
  expect(remoteLaunchedState(summary({}))).toBe("done");
  expect(remoteBoardStatus(summary({ needsInput: true }))).toBe("needs-input");
  expect(remoteBoardStatus(summary({ status: "running" }))).toBe("running");
  expect(remoteBoardStatus(summary({}))).toBe("finished");
});
