import { describe, expect, it } from "vitest";
import { formatBytes } from "./diagnostics";

describe("diagnostics labels", () => {
  it("formats sizes like the report", () => {
    expect(formatBytes(null)).toBe("None");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.0 MB");
  });
});
