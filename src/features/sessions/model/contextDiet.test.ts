import { afterEach, describe, expect, it } from "vitest";
import {
  dismissContextNudge,
  freshChatPrompt,
  highContextMessage,
  isContextNudgeDismissed,
  isHighContext,
  resetContextNudgeDismissals,
  shouldShowContextNudge,
} from "./contextDiet";

afterEach(() => resetContextNudgeDismissals());

describe("isHighContext", () => {
  it("trips at 100K tokens even without a known window", () => {
    expect(isHighContext({ used: 99_999 })).toBe(false);
    expect(isHighContext({ used: 100_000 })).toBe(true);
  });

  it("trips at 60% of the window for small-window models", () => {
    expect(isHighContext({ used: 59_000, window: 100_000 })).toBe(false);
    expect(isHighContext({ used: 60_000, window: 100_000 })).toBe(true);
  });

  it("ignores missing or nonsense readings", () => {
    expect(isHighContext(undefined)).toBe(false);
    expect(isHighContext({ used: Number.NaN, window: 10 })).toBe(false);
    expect(isHighContext({ used: 0, window: 0 })).toBe(false);
  });
});

it("formats a plain-language warning", () => {
  expect(highContextMessage({ used: 124_300 })).toBe(
    "Long chat (~124K tokens) — continuing here uses more quota",
  );
});

it("wraps the recap for pasting into a new chat", () => {
  expect(freshChatPrompt("  - fixed login  ")).toBe(
    "Continue the work from an earlier chat. Here is a short summary of it:\n\n- fixed login",
  );
});

describe("shouldShowContextNudge", () => {
  const big = { used: 150_000, window: 200_000 };

  it("waits until the agent is idle", () => {
    expect(shouldShowContextNudge({ sessionId: "a", usage: big, busy: true })).toBe(false);
    expect(shouldShowContextNudge({ sessionId: "a", usage: big, busy: false })).toBe(true);
  });

  it("stays hidden for a dismissed chat only", () => {
    dismissContextNudge("a");
    expect(isContextNudgeDismissed("a")).toBe(true);
    expect(shouldShowContextNudge({ sessionId: "a", usage: big, busy: false })).toBe(false);
    expect(shouldShowContextNudge({ sessionId: "b", usage: big, busy: false })).toBe(true);
  });
});
