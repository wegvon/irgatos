/** Thinking effort for Auto Review patch turns; "inherit" keeps the chat's own. */
export type PatchRoundEffort = "low" | "medium" | "inherit";

export const DEFAULT_PATCH_ROUND_EFFORT: PatchRoundEffort = "medium";

// Known effort levels, cheapest first. Unknown values are never touched.
const EFFORT_RANK: Record<string, number> = {
  low: 0,
  medium: 1,
  high: 2,
  xhigh: 3,
  max: 4,
  ultracode: 4,
  ultrathink: 4,
};

export function parsePatchRoundEffort(value: unknown): PatchRoundEffort {
  return value === "low" || value === "medium" || value === "inherit"
    ? value
    : DEFAULT_PATCH_ROUND_EFFORT;
}

/** Steps a higher effort down to the cap; never raises a lower one. */
export function capPatchRoundEffort(
  effort: string | undefined,
  cap: PatchRoundEffort,
): string | undefined {
  if (cap === "inherit" || !effort) return effort;
  const rank = EFFORT_RANK[effort];
  return rank !== undefined && rank > EFFORT_RANK[cap] ? cap : effort;
}

/** The chat's model settings for one patch turn, effort capped. */
export function patchRoundModelSettings(
  modelSettings: Record<string, string> | undefined,
  cap: PatchRoundEffort | undefined,
): Record<string, string> | undefined {
  const effort = modelSettings?.effort;
  const capped = capPatchRoundEffort(effort, cap ?? DEFAULT_PATCH_ROUND_EFFORT);
  if (!capped || capped === effort) return modelSettings;
  return { ...modelSettings, effort: capped };
}
