import { beforeEach, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  respondHarnessApproval: vi.fn(),
  respondHarnessQuestion: vi.fn(),
  steerHarnessTurn: vi.fn(async () => {}),
}));
const engine = vi.hoisted(() => ({
  owns: vi.fn(() => false),
  approve: vi.fn(() => false),
  answer: vi.fn(() => false),
  steer: vi.fn(async () => true),
}));

vi.mock("../../../integrations/harness", async () => {
  const { TurnNotReadyError } =
    await import("../../../integrations/harness/core/types");
  return { ...harness, TurnNotReadyError };
});
vi.mock("./localEngineTransport", () => ({
  localEngineTransport: () => engine,
}));

import {
  respondSessionApproval,
  respondSessionQuestion,
  steerSessionTurn,
} from "./localEngineRouting";
import { TurnNotReadyError } from "../../../integrations/harness/core/types";

beforeEach(() => vi.clearAllMocks());

const steer = {
  harness: "claude" as const,
  sessionId: "chat",
  cwd: "/repo",
  text: "also this",
};

it("keeps in-window chats on their adapters", async () => {
  respondSessionApproval("claude", "chat", 1, "allow", true);
  respondSessionQuestion("antigravity", "chat", 2, { answers: {} } as never);
  await steerSessionTurn(steer);
  expect(harness.respondHarnessApproval).toHaveBeenCalledWith(
    "claude",
    "chat",
    1,
    "allow",
    true,
  );
  expect(harness.respondHarnessQuestion).toHaveBeenCalledOnce();
  expect(harness.steerHarnessTurn).toHaveBeenCalledWith(steer);
});

it("sends answers and steering of an engine turn to the engine", async () => {
  engine.owns.mockReturnValue(true);
  engine.approve.mockReturnValue(true);
  engine.answer.mockReturnValue(true);
  respondSessionApproval("claude", "chat", 1, "deny");
  respondSessionQuestion("antigravity", "chat", 2, { answers: {} } as never);
  await steerSessionTurn(steer);
  expect(engine.approve).toHaveBeenCalledWith("chat", 1, "deny");
  expect(engine.steer).toHaveBeenCalledWith("chat", "also this", []);
  expect(harness.respondHarnessApproval).not.toHaveBeenCalled();
  expect(harness.respondHarnessQuestion).not.toHaveBeenCalled();
  expect(harness.steerHarnessTurn).not.toHaveBeenCalled();
  // Before the engine has started the run, the follow-up waits.
  engine.steer.mockResolvedValueOnce(false);
  await expect(steerSessionTurn(steer)).rejects.toBeInstanceOf(
    TurnNotReadyError,
  );
});
