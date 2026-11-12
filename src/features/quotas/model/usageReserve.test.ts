import { describe, expect, it } from "vitest";
import { idleRateLimits, type ProviderRateLimits } from "../../providers/model/rateLimits";
import { nearLimitResetAt } from "./usageReserve";

const now = 1_000_000;
const limits = (session: number, weekly: number, resets = now + 3_600_000): ProviderRateLimits => ({
  ...idleRateLimits("claude"),
  status: "ok",
  session: { usedPercent: session, windowMinutes: 300, resetsAt: resets },
  weekly: { usedPercent: weekly, windowMinutes: 10_080, resetsAt: resets + 86_400_000 },
});

describe("the habit reserve", () => {
  it("stops habits at 95% of any window, until the fullest one resets", () => {
    expect(nearLimitResetAt(limits(50, 60), 95, now)).toBeNull();
    expect(nearLimitResetAt(limits(96, 60), 95, now)).toBe(now + 3_600_000);
    expect(nearLimitResetAt(limits(96, 97), 95, now)).toBe(now + 3_600_000 + 86_400_000);
  });

  it("ignores readings past their reset and unknown usage", () => {
    expect(nearLimitResetAt(limits(99, 10, now - 1), 95, now)).toBeNull();
    expect(nearLimitResetAt(idleRateLimits("claude"), 95, now)).toBeNull();
    expect(nearLimitResetAt(undefined, 95, now)).toBeNull();
  });
});
