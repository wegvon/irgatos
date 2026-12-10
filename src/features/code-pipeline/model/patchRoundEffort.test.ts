import { beforeEach, describe, expect, it } from "vitest";
import {
  capPatchRoundEffort,
  parsePatchRoundEffort,
  patchRoundModelSettings,
} from "./patchRoundEffort";
import {
  CODE_PIPELINE_SETTINGS_KEY,
  defaultCodePipelineSettings,
  loadCodePipelineSettings,
  resetCodePipelineSettingsCache,
  saveCodePipelineSettings,
} from "./pipelineSettings";

describe("capPatchRoundEffort", () => {
  it.each([
    ["high", "medium"],
    ["xhigh", "medium"],
    ["max", "medium"],
    ["ultracode", "medium"],
    ["ultrathink", "medium"],
    ["medium", "medium"],
    ["low", "low"],
  ])("medium cap: %s -> %s", (effort, expected) => {
    expect(capPatchRoundEffort(effort, "medium")).toBe(expected);
  });

  it.each([
    ["max", "low"],
    ["high", "low"],
    ["medium", "low"],
    ["low", "low"],
  ])("low cap: %s -> %s", (effort, expected) => {
    expect(capPatchRoundEffort(effort, "low")).toBe(expected);
  });

  it("inherit leaves every effort unchanged", () => {
    for (const effort of ["low", "high", "max", "ultrathink", undefined]) {
      expect(capPatchRoundEffort(effort, "inherit")).toBe(effort);
    }
  });

  it("never invents an effort or touches unknown provider values", () => {
    expect(capPatchRoundEffort(undefined, "medium")).toBeUndefined();
    expect(capPatchRoundEffort("", "low")).toBe("");
    expect(capPatchRoundEffort("minimal", "medium")).toBe("minimal");
  });
});

describe("patchRoundModelSettings", () => {
  it("caps effort and keeps the other settings", () => {
    const settings = { effort: "max", context: "1m" };
    expect(patchRoundModelSettings(settings, "medium")).toEqual({
      effort: "medium",
      context: "1m",
    });
    expect(settings.effort).toBe("max");
  });

  it("returns the same object when nothing changes", () => {
    const low = { effort: "low" };
    expect(patchRoundModelSettings(low, "medium")).toBe(low);
    const max = { effort: "max" };
    expect(patchRoundModelSettings(max, "inherit")).toBe(max);
    expect(patchRoundModelSettings(undefined, "medium")).toBeUndefined();
  });

  it("defaults a missing cap to medium", () => {
    expect(patchRoundModelSettings({ effort: "high" }, undefined)).toEqual({
      effort: "medium",
    });
  });
});

describe("patchRoundEffort setting", () => {
  beforeEach(() => {
    localStorage.clear();
    resetCodePipelineSettingsCache();
  });

  it("defaults to medium, also for settings saved before it existed", () => {
    expect(defaultCodePipelineSettings().patchRoundEffort).toBe("medium");
    const legacy = { ...defaultCodePipelineSettings() } as Record<string, unknown>;
    delete legacy.patchRoundEffort;
    localStorage.setItem(CODE_PIPELINE_SETTINGS_KEY, JSON.stringify(legacy));
    expect(loadCodePipelineSettings().patchRoundEffort).toBe("medium");
  });

  it("persists each choice across a reload", () => {
    for (const choice of ["low", "medium", "inherit"] as const) {
      saveCodePipelineSettings({
        ...defaultCodePipelineSettings(),
        patchRoundEffort: choice,
      });
      resetCodePipelineSettingsCache();
      expect(loadCodePipelineSettings().patchRoundEffort).toBe(choice);
    }
  });

  it("falls back to medium for a corrupt stored value", () => {
    expect(parsePatchRoundEffort("max")).toBe("medium");
    expect(parsePatchRoundEffort(42)).toBe("medium");
  });
});
