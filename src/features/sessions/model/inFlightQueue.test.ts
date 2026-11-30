import { describe, expect, it } from "vitest";
import { canAutoContinue, markTurnInterrupted } from "./inFlight";
import { newSession, type QueuedMessage, type Session } from "./session";

function busySession(queued: QueuedMessage[]): Session {
  return {
    ...newSession("antigravity", "/p", "m", "full-access"),
    busy: true,
    providerSessionId: "thread",
    blocks: [{ id: "u", role: "user", text: "send the mails" }],
    queuedMessages: queued,
  } as Session;
}

describe("a turn cut by quitting", () => {
  it("resumes on its own when the user said nothing since", () => {
    const after = markTurnInterrupted(busySession([]));
    expect(after.queueStatus).not.toBe("paused");
    expect(canAutoContinue(after)).toBe(true);
  });

  it("waits, paused, when the user's own messages wait", () => {
    const stop = { id: "q", text: "Dur", attachments: [] } as unknown as QueuedMessage;
    const after = markTurnInterrupted(busySession([stop]));
    expect(after.busy).toBe(false);
    expect(after.queueStatus).toBe("paused");
    expect(canAutoContinue(after)).toBe(false);
  });
});
