// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  describeDriverUpdate,
  latestDriverUpdate,
  loadDriverAutoUpdate,
  runDriverUpdate,
  saveDriverAutoUpdate,
} from "./computerUse";

describe("Cua Driver updates", () => {
  beforeEach(() => localStorage.clear());

  it("is on unless turned off", () => {
    expect(loadDriverAutoUpdate()).toBe(true);
    saveDriverAutoUpdate(false);
    expect(loadDriverAutoUpdate()).toBe(false);
  });

  it("describes outcomes and keeps the last real check", async () => {
    expect(
      describeDriverUpdate({ outcome: "updated", from: "0.23.2", to: "0.27.1", detail: null }),
    ).toBe("Updated from 0.23.2 to 0.27.1.");
    expect(
      describeDriverUpdate({ outcome: "upToDate", from: "0.27.1", to: null, detail: null }),
    ).toBe("Up to date (0.27.1).");
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({ outcome: "upToDate", from: "0.27.1", to: null, detail: null })
      .mockResolvedValueOnce({ outcome: "throttled", from: null, to: null, detail: null });
    await runDriverUpdate(invoke, true);
    await runDriverUpdate(invoke, false);
    expect(invoke).toHaveBeenCalledWith("computer_use_update", { forced: true });
    expect(latestDriverUpdate()?.update.outcome).toBe("upToDate");
  });
});
