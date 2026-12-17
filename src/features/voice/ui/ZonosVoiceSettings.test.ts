import { describe, expect, it } from "vitest";
import { ZONOS_LANGUAGES, parseSeed } from "./ZonosVoiceSettings";

describe("Zonos voice settings", () => {
  it("reads a blank seed as random and refuses anything but a whole number", () => {
    expect(parseSeed("  ")).toBeNull();
    expect(parseSeed(" 557885487 ")).toBe(557885487);
    expect(parseSeed("-1")).toBeUndefined();
    expect(parseSeed("1.5")).toBeUndefined();
    expect(parseSeed("9".repeat(16))).toBeUndefined();
  });

  it("starts with Turkish and has a sample for every language", () => {
    expect(ZONOS_LANGUAGES[0].value).toBe("tr");
    expect(ZONOS_LANGUAGES.map((l) => l.value)).toEqual([
      "tr", "en_us", "en_gb", "de", "fr_fr", "es", "it", "ar", "ru", "ja", "ko", "cmn",
    ]);
    expect(ZONOS_LANGUAGES.every((l) => l.sample.length > 0)).toBe(true);
  });
});
