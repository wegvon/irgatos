import upstreamSkill from "../../../../vendor/ponytail/SKILL.md?raw";
import { stripSkillFrontmatter } from "../../adhd/model/adhdRules";

export type PonytailLevel = "lite" | "full" | "ultra";

export const PONYTAIL_LEVELS: readonly PonytailLevel[] = [
  "lite",
  "full",
  "ultra",
] as const;

export const PONYTAIL_LEVEL_DESCRIPTIONS: Record<PonytailLevel, string> = {
  lite: "Build what was asked. Name the smaller option in one line and let the user pick.",
  full: "Solve the whole problem with the least new code.",
  ultra:
    "Also question the request: before building, push back on any part the need does not justify.",
};

export const PONYTAIL_UPSTREAM = {
  name: "ponytail",
  version: "5.3.3",
  author: "DietrichGebert",
  license: "MIT",
  url: "https://github.com/DietrichGebert/ponytail",
} as const;

export const PONYTAIL_RULES = stripSkillFrontmatter(upstreamSkill);

export const PONYTAIL_STOP_PHRASES = [
  "stop ponytail",
  "ponytail modunu kapat",
] as const;

export const PONYTAIL_PRIORITY_NOTE =
  "Bu kuralın istediği son satır ('neyi atladım / risk') başka bir mod 'kapanış yazma' dese bile zorunludur.";

export const PONYTAIL_DISABLED_NOTICE = "Ponytail OFF";

export function isPonytailLevel(value: unknown): value is PonytailLevel {
  return (
    value === "lite" ||
    value === "full" ||
    value === "ultra"
  );
}

export function ponytailRulesContext(level: PonytailLevel = "lite"): string {
  return `<ponytail_mode>\n${PONYTAIL_RULES}\n\nEtkin seviye: ${level}\n${PONYTAIL_PRIORITY_NOTE}\n</ponytail_mode>`;
}

export function ponytailDisabledContext(): string {
  return `<ponytail_mode>\n${PONYTAIL_DISABLED_NOTICE}\n</ponytail_mode>`;
}

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Derived from the ruleset file contents so open chats get updated rules. */
export const PONYTAIL_RULES_VERSION = fnv1a(PONYTAIL_RULES);
