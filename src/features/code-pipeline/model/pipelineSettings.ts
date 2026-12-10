import {
  defaultSessionChoice,
  preferredModelId,
} from "../../sessions/model/models";
import { HARNESSES, type HarnessId } from "../../sessions/model/session";
import {
  DEFAULT_PATCH_ROUND_EFFORT,
  parsePatchRoundEffort,
  type PatchRoundEffort,
} from "./patchRoundEffort";

export type PipelineModelChoice = {
  harness: HarnessId;
  model: string;
  modelSettings: Record<string, string>;
};

export type PipelineMergeMethod = "squash" | "merge" | "rebase";

export type PipelinePatcherMode = "builder" | "custom";

export type PipelineGithubTriggerSettings = {
  enabled: boolean;
  commandPrefix: string;
  /** Empty means only the authenticated `gh` viewer login is allowed. */
  allowedAuthors: string[];
  pollIntervalSeconds: number;
  postComments: boolean;
  /** Empty watches every local recent project with a GitHub remote. */
  repos: string[];
};

export type CodePipelineSettings = {
  enabled: boolean;
  builder: PipelineModelChoice;
  reviewer: PipelineModelChoice;
  patcherMode: PipelinePatcherMode;
  patcher: PipelineModelChoice;
  maxPatchRounds: number;
  /** Caps thinking effort on Auto Review patch turns to save quota. */
  patchRoundEffort: PatchRoundEffort;
  /** Minimum 0-10 review score required to approve (Kaggle-Lite). */
  targetScore: number;
  /** Start a fresh Patcher session on round 2+ to avoid context bloat. */
  freshPatchOnRetry: boolean;
  /** Empty uses the project's Completion Gate command if enabled. */
  verificationCommand: string;
  autoCreatePr: boolean;
  mergeMethod: PipelineMergeMethod;
  cleanupWorktreeAfterMerge: boolean;
  notifyOnReady: boolean;
  githubTrigger: PipelineGithubTriggerSettings;
};

export const CODE_PIPELINE_SETTINGS_KEY = "irgat.codePipeline.settings.v1";
export const CODE_PIPELINE_SETTINGS_EVENT = "irgat:code-pipeline-settings";

export const MIN_PATCH_ROUNDS = 1;
export const MAX_PATCH_ROUNDS = 5;
export const DEFAULT_PATCH_ROUNDS = 2;
export const MIN_TARGET_SCORE = 7.0;
export const MAX_TARGET_SCORE = 9.5;
export const DEFAULT_TARGET_SCORE = 8.5;
export const TARGET_SCORE_PRESETS = [8.0, 8.5, 9.0] as const;
export const MIN_POLL_INTERVAL_SECONDS = 30;
export const MAX_POLL_INTERVAL_SECONDS = 600;
export const DEFAULT_POLL_INTERVAL_SECONDS = 60;
export const DEFAULT_COMMAND_PREFIX = "/irgat";

function isHarnessId(value: unknown): value is HarnessId {
  return typeof value === "string" && (HARNESSES as readonly string[]).includes(value);
}

function cleanModelSettings(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string" && k.trim()) out[k] = v;
  }
  return out;
}

function defaultChoice(preferAlternateFrom?: HarnessId): PipelineModelChoice {
  const base = defaultSessionChoice();
  const activeOrder: HarnessId[] = ["claude", "antigravity", "vibe"];
  if (preferAlternateFrom) {
    const alt = activeOrder.find((id) => id !== preferAlternateFrom);
    if (alt) {
      return {
        harness: alt,
        model: preferredModelId(alt),
        modelSettings: {},
      };
    }
  }
  return {
    harness: base.harness,
    model: base.model || preferredModelId(base.harness),
    modelSettings: {},
  };
}

function normalizeChoice(
  raw: unknown,
  fallback: PipelineModelChoice,
): PipelineModelChoice {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fallback;
  const obj = raw as Record<string, unknown>;
  const harness = isHarnessId(obj.harness) ? obj.harness : fallback.harness;
  const model =
    typeof obj.model === "string" && obj.model.trim()
      ? obj.model.trim()
      : harness === fallback.harness
        ? fallback.model
        : preferredModelId(harness);
  return {
    harness,
    model,
    modelSettings: cleanModelSettings(obj.modelSettings),
  };
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function clampScore(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(MAX_TARGET_SCORE, Math.max(MIN_TARGET_SCORE, n));
  return Math.round(clamped * 10) / 10;
}

function cleanStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim().replace(/^@/, "");
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export function cleanCommandPrefix(value: unknown): string {
  if (typeof value !== "string") return DEFAULT_COMMAND_PREFIX;
  const trimmed = value.trim().split(/\s+/)[0] ?? "";
  if (!trimmed || trimmed.length > 32) return DEFAULT_COMMAND_PREFIX;
  return trimmed;
}

export function defaultCodePipelineSettings(): CodePipelineSettings {
  const builder = defaultChoice();
  const reviewer = defaultChoice(builder.harness);
  return {
    enabled: true,
    builder,
    reviewer,
    patcherMode: "builder",
    patcher: { ...builder },
    maxPatchRounds: DEFAULT_PATCH_ROUNDS,
    patchRoundEffort: DEFAULT_PATCH_ROUND_EFFORT,
    targetScore: DEFAULT_TARGET_SCORE,
    freshPatchOnRetry: true,
    verificationCommand: "",
    autoCreatePr: true,
    mergeMethod: "squash",
    cleanupWorktreeAfterMerge: true,
    notifyOnReady: true,
    githubTrigger: {
      enabled: false,
      commandPrefix: DEFAULT_COMMAND_PREFIX,
      allowedAuthors: [],
      pollIntervalSeconds: DEFAULT_POLL_INTERVAL_SECONDS,
      postComments: true,
      repos: [],
    },
  };
}

export function parseCodePipelineSettings(raw: unknown): CodePipelineSettings {
  const defaults = defaultCodePipelineSettings();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaults;
  const obj = raw as Record<string, unknown>;
  const builder = normalizeChoice(obj.builder, defaults.builder);
  const reviewer = normalizeChoice(obj.reviewer, defaults.reviewer);
  const patcher = normalizeChoice(obj.patcher, builder);
  const mergeMethod: PipelineMergeMethod =
    obj.mergeMethod === "merge" ||
    obj.mergeMethod === "rebase" ||
    obj.mergeMethod === "squash"
      ? obj.mergeMethod
      : defaults.mergeMethod;
  const patcherMode: PipelinePatcherMode =
    obj.patcherMode === "custom" ? "custom" : "builder";
  const rawGh =
    obj.githubTrigger && typeof obj.githubTrigger === "object"
      ? (obj.githubTrigger as Record<string, unknown>)
      : {};
  return {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : defaults.enabled,
    builder,
    reviewer,
    patcherMode,
    patcher,
    maxPatchRounds: clampInt(
      obj.maxPatchRounds,
      MIN_PATCH_ROUNDS,
      MAX_PATCH_ROUNDS,
      defaults.maxPatchRounds,
    ),
    patchRoundEffort: parsePatchRoundEffort(obj.patchRoundEffort),
    targetScore: clampScore(obj.targetScore, defaults.targetScore),
    freshPatchOnRetry:
      typeof obj.freshPatchOnRetry === "boolean"
        ? obj.freshPatchOnRetry
        : defaults.freshPatchOnRetry,
    verificationCommand:
      typeof obj.verificationCommand === "string"
        ? obj.verificationCommand.replace(/\r?\n/g, " ").trim().slice(0, 4_000)
        : defaults.verificationCommand,
    autoCreatePr:
      typeof obj.autoCreatePr === "boolean"
        ? obj.autoCreatePr
        : defaults.autoCreatePr,
    mergeMethod,
    cleanupWorktreeAfterMerge:
      typeof obj.cleanupWorktreeAfterMerge === "boolean"
        ? obj.cleanupWorktreeAfterMerge
        : defaults.cleanupWorktreeAfterMerge,
    notifyOnReady:
      typeof obj.notifyOnReady === "boolean"
        ? obj.notifyOnReady
        : defaults.notifyOnReady,
    githubTrigger: {
      enabled: rawGh.enabled === true,
      commandPrefix: cleanCommandPrefix(rawGh.commandPrefix),
      allowedAuthors: cleanStringList(rawGh.allowedAuthors),
      pollIntervalSeconds: clampInt(
        rawGh.pollIntervalSeconds,
        MIN_POLL_INTERVAL_SECONDS,
        MAX_POLL_INTERVAL_SECONDS,
        DEFAULT_POLL_INTERVAL_SECONDS,
      ),
      postComments:
        typeof rawGh.postComments === "boolean"
          ? rawGh.postComments
          : defaults.githubTrigger.postComments,
      repos: cleanStringList(rawGh.repos),
    },
  };
}

let cachedRaw: string | null | undefined;
let cachedSettings: CodePipelineSettings | undefined;

export function loadCodePipelineSettings(): CodePipelineSettings {
  try {
    const raw = localStorage.getItem(CODE_PIPELINE_SETTINGS_KEY);
    if (cachedSettings && raw === cachedRaw) return cachedSettings;
    cachedRaw = raw;
    cachedSettings = raw
      ? parseCodePipelineSettings(JSON.parse(raw))
      : defaultCodePipelineSettings();
    return cachedSettings;
  } catch {
    return defaultCodePipelineSettings();
  }
}

export function saveCodePipelineSettings(next: CodePipelineSettings): boolean {
  const normalized = parseCodePipelineSettings(next);
  const serialized = JSON.stringify(normalized);
  try {
    localStorage.setItem(CODE_PIPELINE_SETTINGS_KEY, serialized);
  } catch {
    return false;
  }
  cachedRaw = serialized;
  cachedSettings = normalized;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(CODE_PIPELINE_SETTINGS_EVENT));
  }
  return true;
}

export function subscribeCodePipelineSettings(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === CODE_PIPELINE_SETTINGS_KEY || event.key === null) {
      cachedRaw = undefined;
      cachedSettings = undefined;
      onChange();
    }
  };
  window.addEventListener(CODE_PIPELINE_SETTINGS_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CODE_PIPELINE_SETTINGS_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

export function resolvePatcherChoice(
  settings: CodePipelineSettings,
): PipelineModelChoice {
  return settings.patcherMode === "custom" ? settings.patcher : settings.builder;
}

export function resetCodePipelineSettingsCache() {
  cachedRaw = undefined;
  cachedSettings = undefined;
}
