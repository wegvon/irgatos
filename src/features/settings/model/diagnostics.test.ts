import { describe, expect, it } from "vitest";
import { formatBytes, relayLabel } from "./diagnostics";

describe("diagnostics labels", () => {
  it("formats sizes like the report", () => {
    expect(formatBytes(null)).toBe("None");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.0 MB");
  });

  it("names the relay state", () => {
    expect(relayLabel(null)).toBe("Not set");
    expect(relayLabel({ registered: true, connected: true })).toBe("Connected");
    expect(relayLabel({ registered: true, connected: false })).toBe(
      "Registered, not connected",
    );
    expect(relayLabel({ registered: false, connected: false })).toBe(
      "Not registered",
    );
  });
});
