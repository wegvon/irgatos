import { redactSecrets } from "./irgatMemory";

const SHARED_PREAPPROVED_MAX = 50;
const SHARED_PREAPPROVED_ENTRY_MAX = 200;

function normalizeSharedPreapproved(values: readonly unknown[]): string[] {
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string") continue;
    const entry = value.trim().toLowerCase().slice(0, SHARED_PREAPPROVED_ENTRY_MAX);
    if (entry) seen.add(entry);
  }
  return [...seen].slice(0, SHARED_PREAPPROVED_MAX);
}

/**
 * Standing rules, shared pre-approved commands, and new-Irgat defaults that
 * apply across the whole team. Maintained in Settings → Irgats so the user
 * sets company-wide standards once instead of repeating them per Irgat.
 */
const KEY = "irgat:team-rules";
const CHANGED = "irgat:team-rules-changed";

export const TEAM_RULES_MAX_ITEMS = 50;
const TEAM_RULE_TEXT_MAX = 600;

export type TeamRuleItem = {
  id: string;
  text: string;
  enabled: boolean;
};

export type NewIrgatDefaults = {
  /** Default step approval stance for newly created Irgats ("ask" or "allow"). */
  defaultPermission?: "ask" | "allow";
  /** Grant server & account tools (tools.*, servers.*) to new Irgats. */
  allowTools?: boolean;
  /** Grant Feed access (feed.*) to new Irgats. */
  allowFeed?: boolean;
  /** Grant Apple Reminders access (reminders.*) to new Irgats. */
  allowReminders?: boolean;
};

export type TeamRulesConfig = {
  rules: TeamRuleItem[];
  preapproved: string[];
  newIrgatDefaults: NewIrgatDefaults;
};

const EMPTY_CONFIG: TeamRulesConfig = {
  rules: [],
  preapproved: [],
  newIrgatDefaults: {},
};

let cachedRaw: string | null | undefined;
let cachedConfig: TeamRulesConfig = EMPTY_CONFIG;

function parseRuleItem(value: unknown): TeamRuleItem | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entry = value as Record<string, unknown>;
  const id = typeof entry.id === "string" ? entry.id.trim() : "";
  const text =
    typeof entry.text === "string"
      ? redactSecrets(entry.text.trim()).slice(0, TEAM_RULE_TEXT_MAX)
      : "";
  if (!id || !text) return undefined;
  return {
    id,
    text,
    enabled: entry.enabled !== false,
  };
}

function parseNewIrgatDefaults(value: unknown): NewIrgatDefaults {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const entry = value as Record<string, unknown>;
  const out: NewIrgatDefaults = {};
  if (entry.defaultPermission === "allow" || entry.defaultPermission === "ask") {
    out.defaultPermission = entry.defaultPermission;
  }
  if (typeof entry.allowTools === "boolean") out.allowTools = entry.allowTools;
  if (typeof entry.allowFeed === "boolean") out.allowFeed = entry.allowFeed;
  if (typeof entry.allowReminders === "boolean") out.allowReminders = entry.allowReminders;
  return out;
}

export function parseTeamRulesConfig(value: unknown): TeamRulesConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return EMPTY_CONFIG;
  const entry = value as Record<string, unknown>;
  const seen = new Set<string>();
  const rules: TeamRuleItem[] = [];
  if (Array.isArray(entry.rules)) {
    for (const raw of entry.rules) {
      const item = parseRuleItem(raw);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      rules.push(item);
      if (rules.length >= TEAM_RULES_MAX_ITEMS) break;
    }
  }
  const preapproved = normalizeSharedPreapproved(
    Array.isArray(entry.preapproved) ? entry.preapproved : [],
  );
  const newIrgatDefaults = parseNewIrgatDefaults(entry.newIrgatDefaults);
  if (
    !rules.length &&
    !preapproved.length &&
    !Object.keys(newIrgatDefaults).length
  ) {
    return EMPTY_CONFIG;
  }
  return { rules, preapproved, newIrgatDefaults };
}

export function loadTeamRules(): TeamRulesConfig {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === cachedRaw) return cachedConfig;
    cachedRaw = raw;
    cachedConfig = raw ? parseTeamRulesConfig(JSON.parse(raw)) : EMPTY_CONFIG;
    return cachedConfig;
  } catch {
    return EMPTY_CONFIG;
  }
}

export function saveTeamRules(config: TeamRulesConfig): TeamRulesConfig {
  const parsed = parseTeamRulesConfig(config);
  const empty =
    !parsed.rules.length &&
    !parsed.preapproved.length &&
    !Object.keys(parsed.newIrgatDefaults).length;
  try {
    if (empty) {
      localStorage.removeItem(KEY);
      cachedRaw = null;
      cachedConfig = EMPTY_CONFIG;
    } else {
      const raw = JSON.stringify(parsed);
      localStorage.setItem(KEY, raw);
      cachedRaw = raw;
      cachedConfig = parsed;
    }
  } catch {
    return parsed;
  }
  try {
    window.dispatchEvent(new Event(CHANGED));
  } catch {
    // No window in tests or workers.
  }
  return cachedConfig;
}

export function subscribeTeamRules(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === KEY) {
      cachedRaw = undefined;
      listener();
    }
  };
  window.addEventListener(CHANGED, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CHANGED, listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function addTeamRule(text: string): TeamRulesConfig {
  const cleaned = redactSecrets(text.trim()).slice(0, TEAM_RULE_TEXT_MAX);
  const current = loadTeamRules();
  if (!cleaned || current.rules.length >= TEAM_RULES_MAX_ITEMS) return current;
  const id =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `rule-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return saveTeamRules({
    ...current,
    rules: [...current.rules, { id, text: cleaned, enabled: true }],
  });
}

export function updateTeamRule(
  id: string,
  patch: Partial<Pick<TeamRuleItem, "text" | "enabled">>,
): TeamRulesConfig {
  const current = loadTeamRules();
  return saveTeamRules({
    ...current,
    rules: current.rules.map((item) =>
      item.id === id
        ? {
            ...item,
            ...(patch.text !== undefined
              ? { text: redactSecrets(patch.text.trim()).slice(0, TEAM_RULE_TEXT_MAX) }
              : {}),
            ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          }
        : item,
    ),
  });
}

export function removeTeamRule(id: string): TeamRulesConfig {
  const current = loadTeamRules();
  return saveTeamRules({
    ...current,
    rules: current.rules.filter((item) => item.id !== id),
  });
}

export function saveSharedPreapproved(entries: readonly string[]): TeamRulesConfig {
  const current = loadTeamRules();
  return saveTeamRules({
    ...current,
    preapproved: normalizeSharedPreapproved(entries),
  });
}

export function saveNewIrgatDefaults(defaults: NewIrgatDefaults): TeamRulesConfig {
  const current = loadTeamRules();
  return saveTeamRules({
    ...current,
    newIrgatDefaults: parseNewIrgatDefaults(defaults),
  });
}

/** Active team rules formatted for every Irgat's system context. */
export function teamRulesForTurn(config = loadTeamRules()): string {
  return config.rules
    .filter((item) => item.enabled && item.text.trim())
    .map((item) => `- ${item.text.trim()}`)
    .join("\n");
}

/** Short fingerprint so open sessions receive updated rules on the next turn. */
export function teamRulesHash(text = teamRulesForTurn()): string {
  if (!text) return "";
  let hash = 5381;
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  }
  return (hash >>> 0).toString(36);
}
