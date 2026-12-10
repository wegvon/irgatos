import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  newSession,
  type Session,
} from "../../../features/sessions/model/session";

const engine = vi.hoisted(() => ({ respondSessionApproval: vi.fn() }));
vi.mock(
  "../../../features/local-engine/model/localEngineRouting",
  async (original) => ({
    ...(await original<object>()),
    respondSessionApproval: engine.respondSessionApproval,
  }),
);

import { answerApproval, type AnswerApprovalContext } from "./answerApproval";

function context(sessions: Session[]) {
  return {
    remoteRunningRef: { current: undefined },
    sessionsRef: { current: sessions },
    decideIrgatBlockRef: { current: vi.fn() },
    appendLiveRef: { current: vi.fn() },
    submitSessionRef: { current: vi.fn() },
  } as unknown as AnswerApprovalContext;
}

beforeEach(() => engine.respondSessionApproval.mockReset());

describe("answerApproval", () => {
  it("passes a plain approval to the session's harness", () => {
    const session = { ...newSession("claude", "/repo"), id: "s" };
    answerApproval(context([session]), "s", 7, "allow");
    expect(engine.respondSessionApproval).toHaveBeenCalledWith(
      "claude",
      "s",
      7,
      "allow",
    );
  });

  it("ignores a session whose worktree was removed, or one not open", () => {
    const gone = {
      ...newSession("claude", "/repo"),
      id: "s",
      worktreeRemoved: true,
    };
    answerApproval(context([gone]), "s", 7, "allow");
    answerApproval(context([]), "x", 7, "deny");
    expect(engine.respondSessionApproval).not.toHaveBeenCalled();
  });
});
