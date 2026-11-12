import { describe, expect, it } from "vitest";
import type { Block } from "../../sessions/model/session";
import { LONG_TURN_MS, LONG_TURN_NOTE, longTurnToNudge } from "./longTurn";

const now = 10_000_000;
const user = (id: string, startedAt: number, internal = false, text = "do it"): Block =>
  ({ id, role: "user", text, startedAt, ...(internal ? { internal } : {}) }) as Block;

describe("a long Irgat turn", () => {
  it("gets one note after four minutes of work, once per turn", () => {
    const session = { busy: true, turnReady: true, blocks: [user("u1", now - LONG_TURN_MS - 1)] };
    expect(longTurnToNudge(session, new Set(), now)).toBe("u1");
    expect(longTurnToNudge(session, new Set(["u1"]), now)).toBeUndefined();
    expect(longTurnToNudge({ ...session, busy: false }, new Set(), now)).toBeUndefined();
    expect(longTurnToNudge({ ...session, blocks: [user("u2", now - 60_000)] }, new Set(), now)).toBeUndefined();
    expect(
      longTurnToNudge({ ...session, blocks: [...session.blocks, user("n", now, true, LONG_TURN_NOTE)] }, new Set(), now),
    ).toBeUndefined();
  });
});
