import { promptBlocks, type PromptContentBlock } from "../../../../features/sessions/model/attachments";
import type { AgentModel } from "../../../../features/sessions/model/models";
import { autoApproveSends } from "../../core/autoApproveSend";
import { choosePermissionOption } from "../../core/acpPermissionOptions";
import type { Attachment, RuntimeMode } from "../../../../features/sessions/model/session";

export const VIBE_AUTH_HELP =
  "Run `vibe` once in Terminal to sign in, or `vibe --setup` to save your Mistral API key, then retry.";

export type VibeModeId = "ask" | "accept-edits" | "auto-approve";

/**
 * Map Irgatos access levels to Vibe's built-in agents. Vibe enforces these
 * itself, so it only sends a permission request when its mode needs one.
 * Vibe removed its separate plan agent; planning runs as "ask".
 */
export function vibeModeId(
  runtimeMode: RuntimeMode,
  planning = false,
): VibeModeId {
  if (planning || runtimeMode === "supervised") return "ask";
  if (runtimeMode === "auto-accept-edits") return "accept-edits";
  return "auto-approve";
}

/** Vibe accepts the standard ACP text, image, and resource blocks. */
export function vibePromptBlocks(
  text: string,
  attachments: Attachment[] = [],
): PromptContentBlock[] {
  return promptBlocks(text, attachments);
}

export function vibeSessionId(result: unknown): string | undefined {
  const rec = asRecord(result);
  const id = rec?.sessionId ?? rec?.session_id ?? rec?.id;
  return typeof id === "string" && id.trim() ? id.trim() : undefined;
}

type ConfigOption = {
  id: string;
  currentValue: string;
  options: { value: string; name: string; description?: string }[];
};

/** Read Vibe's ACP `configOptions` (mode, model, thinking, …). */
export function vibeConfigOptions(result: unknown): ConfigOption[] {
  const rec = asRecord(result);
  const raw = rec?.configOptions ?? rec?.config_options;
  if (!Array.isArray(raw)) return [];
  const out: ConfigOption[] = [];
  for (const item of raw) {
    const option = asRecord(item);
    const id = typeof option?.id === "string" ? option.id : "";
    if (!option || !id) continue;
    const current = option.currentValue ?? option.current_value;
    const choices = Array.isArray(option.options) ? option.options : [];
    out.push({
      id,
      currentValue: typeof current === "string" ? current : String(current ?? ""),
      options: choices.flatMap((choice) => {
        const rec = asRecord(choice);
        const value = typeof rec?.value === "string" ? rec.value.trim() : "";
        if (!rec || !value) return [];
        const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : value;
        const description =
          typeof rec.description === "string" ? rec.description : undefined;
        return [{ value, name, description }];
      }),
    });
  }
  return out;
}

export function vibeConfigValue(result: unknown, id: string): string | undefined {
  const value = vibeConfigOptions(result).find((option) => option.id === id)?.currentValue;
  return value?.trim() ? value.trim() : undefined;
}

/** Modes Vibe advertises for this session (session/new `modes`). */
export function vibeAvailableModes(result: unknown): string[] {
  const rec = asRecord(result);
  const modes = asRecord(rec?.modes);
  const raw = modes?.availableModes ?? modes?.available_modes;
  const fromModes = Array.isArray(raw)
    ? raw
        .map((mode) => asRecord(mode)?.id)
        .filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  if (fromModes.length > 0) return fromModes;
  return (
    vibeConfigOptions(result)
      .find((option) => option.id === "mode")
      ?.options.map((option) => option.value) ?? []
  );
}

export function vibeCurrentMode(result: unknown): string | undefined {
  const rec = asRecord(result);
  const modes = asRecord(rec?.modes);
  const current = modes?.currentModeId ?? modes?.current_mode_id;
  if (typeof current === "string" && current.trim()) return current.trim();
  return vibeConfigValue(result, "mode");
}

/** The models configured in Vibe, the active one first. */
export function modelsFromVibeSession(result: unknown): AgentModel[] {
  const model = vibeConfigOptions(result).find((option) => option.id === "model");
  if (!model) return [];
  const seen = new Set<string>();
  const models: AgentModel[] = [];
  for (const option of model.options) {
    if (seen.has(option.value)) continue;
    seen.add(option.value);
    models.push({
      id: `vibe:${option.value}`,
      harness: "vibe",
      name: option.name,
      nativeId: option.value,
    });
  }
  const index = models.findIndex((entry) => entry.nativeId === model.currentValue);
  if (index > 0) models.unshift(...models.splice(index, 1));
  return models;
}

/**
 * Vibe's permission request names only the tool call id; its kind and title
 * arrived earlier in a `tool_call` update. Decide what Irgatos does without
 * the user: an option id to answer with, or null to ask. A message to other
 * people is never answered here, in any mode.
 */
export function vibeAutomaticOption(input: {
  runtimeMode: RuntimeMode;
  planning: boolean;
  kind: string | undefined;
  /** The tool call's command or title, when it has one. */
  command?: string;
  optionIds: string[];
  /** Advertised kind per option id (`allow_once`, …). */
  optionKinds?: Record<string, string>;
}): { optionId: string } | null {
  if (autoApproveSends(input.command)) return null;
  const kind = (input.kind ?? "").toLowerCase();
  const answer = (decision: "allow" | "deny") => ({
    optionId: vibeDecisionOption(decision, input.optionIds, input.optionKinds),
  });
  if (input.planning) {
    const readOnly = kind === "read" || kind === "search";
    return answer(readOnly ? "allow" : "deny");
  }
  if (input.runtimeMode === "full-access") return answer("allow");
  if (
    (input.runtimeMode === "auto-accept-edits" || input.runtimeMode === "auto") &&
    SAFE_KINDS.has(kind)
  ) {
    return answer("allow");
  }
  // Supervised, and any edit-mode request whose kind is unknown or not an
  // edit (a shell command, a fetch): the user decides.
  return null;
}

const SAFE_KINDS = new Set(["edit", "delete", "move", "read", "search"]);

/** ACP option ids are opaque: pick by advertised kind, then by name. */
export function vibeDecisionOption(
  decision: "allow" | "deny",
  optionIds: string[],
  optionKinds: Record<string, string> = {},
  preferAlways = false,
): string {
  return (
    choosePermissionOption(
      decision,
      { ids: optionIds, kinds: optionKinds },
      preferAlways,
    ) ?? (decision === "allow" ? "allow_once" : "reject_once")
  );
}

/** Only explicit sign-in failures on stderr reach the chat. */
export function vibeStderrAuthError(line: string): string | null {
  const detail = line.trim();
  if (!detail || /\b(?:debug|info|warning)\b[:\]]/i.test(detail)) return null;
  if (
    !/(?:not authenticated|authentication (?:required|failed)|unauthorized|(?:missing|invalid|expired) (?:mistral )?api key|MISTRAL_API_KEY (?:is )?(?:not set|missing))/i.test(
      detail,
    )
  ) {
    return null;
  }
  return `${detail}\n\n${VIBE_AUTH_HELP}`;
}

export function vibeStartupError(error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  if (/auth|api key|sign in|login|unauthori[sz]ed|401/i.test(detail)) {
    return new Error(`${detail.trim()}\n\n${VIBE_AUTH_HELP}`);
  }
  if (/timed out/i.test(detail)) {
    return new Error(`Mistral Vibe did not start. ${VIBE_AUTH_HELP}`);
  }
  return new Error(`Mistral Vibe did not start. ${detail}`);
}

export function vibeTurnError(detail: string): string {
  return /auth|api key|sign in|login|unauthori[sz]ed|\b401\b/i.test(detail)
    ? `${detail.trim()}\n\n${VIBE_AUTH_HELP}`
    : detail;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
