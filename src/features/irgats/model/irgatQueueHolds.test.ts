import { describe, expect, it } from "vitest";
import { ensureAntigravityRegistered } from "../../../integrations/harness/providers/antigravity/antigravityAdapter";
import type { QueuedMessage } from "../../sessions/model/session";
import { queueStatusAfterStop, typedMessageWaits } from "./irgatMessaging";

const waiting = [{ id: "m1", text: "wait" }] as QueuedMessage[];

describe("a message typed to an Irgat", () => {
  it("waits behind a working Irgat or messages on their way", () => {
    expect(typedMessageWaits({ busy: true })).toBe(true);
    expect(typedMessageWaits({ queuedMessages: waiting, queueStatus: "active" })).toBe(true);
    expect(typedMessageWaits({ queuedMessages: waiting, queueStatus: "resuming" })).toBe(true);
  });

  it("goes now when the only messages ahead are held for Resume", () => {
    expect(typedMessageWaits({ queuedMessages: waiting, queueStatus: "paused" })).toBe(false);
    expect(typedMessageWaits({})).toBe(false);
  });
});

describe("Stop with messages waiting", () => {
  ensureAntigravityRegistered();
  const antigravity = { harness: "antigravity" as const, queuedMessages: waiting };

  it("sends them for an Irgat whose agent takes no message mid-turn", () => {
    expect(queueStatusAfterStop({ ...antigravity, queueStatus: "active" }, true)).toBe("active");
  });

  it("holds them in a plain chat, when already held, or after a failed send", () => {
    expect(queueStatusAfterStop({ ...antigravity, queueStatus: "active" }, false)).toBe("paused");
    expect(queueStatusAfterStop({ ...antigravity, queueStatus: "paused" }, true)).toBe("paused");
    expect(
      queueStatusAfterStop(
        { ...antigravity, queuedMessages: [{ ...waiting[0], error: "no" }], queueStatus: "active" },
        true,
      ),
    ).toBe("paused");
    expect(
      queueStatusAfterStop({ harness: "claude", queuedMessages: waiting, queueStatus: "active" }, true),
    ).toBe("paused");
  });
});
