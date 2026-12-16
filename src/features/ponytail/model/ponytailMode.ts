import { isFreeChatCwd } from "../../freechat/model/freeChatPath";
import { isIrgatSession } from "../../irgats/model/irgat";
import type { BuiltinSkill } from "../../skills/model/skills";
import {
  isPonytailLevel,
  PONYTAIL_RULES_VERSION,
  PONYTAIL_STOP_PHRASES,
  ponytailDisabledContext,
  ponytailRulesContext,
  type PonytailLevel,
} from "./ponytailRules";

const KEY = "irgat.ponytailMode";
const HANDED_KEY = "irgat.ponytailMode.handed";

export const PONYTAIL_MODE_CHANGE_EVENT = "irgat:ponytail-mode-change";

export type PonytailSettings = {
  /** The always-on switch: every eligible chat follows it unless it has its own choice. */
  enabled: boolean;
  level: PonytailLevel;
  showInStatusBar: boolean;
};

export type PonytailChatChoice = PonytailLevel | "off";

export type PonytailState = PonytailSettings & {
  /** Chats switched away from `enabled`/`level` with a command or a stop phrase. */
  chats: Record<string, PonytailChatChoice>;
};

export const PONYTAIL_SETTINGS_DEFAULTS: PonytailSettings = {
  enabled: false,
  level: "lite",
  showInStatusBar: true,
};

const DEFAULT_STATE: PonytailState = {
  ...PONYTAIL_SETTINGS_DEFAULTS,
  chats: {},
};

let cached: { raw: string | null; value: PonytailState } | undefined;

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // private mode / quota
  }
}

function parse(raw: string | null): PonytailState {
  if (!raw) return DEFAULT_STATE;
  try {
    const stored = JSON.parse(raw) as Partial<
      Omit<PonytailState, "chats"> & { chats?: Record<string, unknown> }
    >;
    const enabled =
      typeof stored.enabled === "boolean"
        ? stored.enabled
        : PONYTAIL_SETTINGS_DEFAULTS.enabled;
    const level: PonytailLevel = isPonytailLevel(stored.level)
      ? stored.level
      : PONYTAIL_SETTINGS_DEFAULTS.level;
    const showInStatusBar =
      typeof stored.showInStatusBar === "boolean"
        ? stored.showInStatusBar
        : PONYTAIL_SETTINGS_DEFAULTS.showInStatusBar;
    const chats: Record<string, PonytailChatChoice> = {};
    if (stored.chats && typeof stored.chats === "object") {
      for (const [id, value] of Object.entries(stored.chats)) {
        if (value === "off" || value === false) chats[id] = "off";
        else if (value === true) chats[id] = level;
        else if (isPonytailLevel(value)) chats[id] = value;
      }
    }
    return {
      enabled,
      level,
      showInStatusBar,
      chats,
    };
  } catch {
    return DEFAULT_STATE;
  }
}

/** Stable between changes, so it can back `useSyncExternalStore`. */
export function loadPonytailState(): PonytailState {
  const raw = read(KEY);
  if (cached?.raw !== raw) cached = { raw, value: parse(raw) };
  return cached.value;
}

function saveState(next: PonytailState) {
  write(KEY, next);
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(PONYTAIL_MODE_CHANGE_EVENT));
}

export function subscribePonytailState(onChange: () => void) {
  window.addEventListener(PONYTAIL_MODE_CHANGE_EVENT, onChange);
  const onStorage = (event: StorageEvent) => {
    if (event.key === KEY) onChange();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(PONYTAIL_MODE_CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

/** Flipping the always-on switch also drops every per-chat exception. */
export function savePonytailSettings(patch: Partial<PonytailSettings>) {
  const current = loadPonytailState();
  const next: PonytailState = {
    ...current,
    ...patch,
    level: isPonytailLevel(patch.level) ? patch.level : current.level,
  };
  if (patch.enabled !== undefined && patch.enabled !== current.enabled)
    next.chats = {};
  saveState(next);
}

export function ponytailEnabledFor(
  sessionId: string | undefined,
  state: PonytailState = loadPonytailState(),
): boolean {
  const own = sessionId ? state.chats[sessionId] : undefined;
  if (own === "off") return false;
  if (own !== undefined) return true;
  return state.enabled;
}

export function ponytailLevelFor(
  sessionId: string | undefined,
  state: PonytailState = loadPonytailState(),
): PonytailLevel {
  const own = sessionId ? state.chats[sessionId] : undefined;
  if (own && own !== "off") return own;
  return state.level;
}

/** A chat's own choice, when it differs from the global settings. */
export function ponytailChatOverride(
  sessionId: string | undefined,
  state: PonytailState = loadPonytailState(),
): PonytailChatChoice | undefined {
  return sessionId ? state.chats[sessionId] : undefined;
}

export function setPonytailForChat(
  sessionId: string,
  choice: PonytailChatChoice | boolean,
) {
  const current = loadPonytailState();
  const chats = { ...current.chats };
  const normalized: PonytailChatChoice =
    choice === false
      ? "off"
      : choice === true
        ? current.level
        : choice;
  const matchesGlobal =
    normalized === "off"
      ? !current.enabled
      : current.enabled && normalized === current.level;
  if (matchesGlobal) delete chats[sessionId];
  else chats[sessionId] = normalized;
  saveState({ ...current, chats });
}

/** The status bar chip: turn the mode the other way everywhere, this chat included. */
export function togglePonytailMode(sessionId?: string) {
  const current = loadPonytailState();
  saveState({
    ...current,
    enabled: !ponytailEnabledFor(sessionId, current),
    chats: {},
  });
}

export function clearPonytailChatOverrides() {
  saveState({ ...loadPonytailState(), chats: {} });
}

export type PonytailSessionCandidate = {
  id: string;
  cwd: string;
  ephemeral?: boolean;
  inboxAsk?: unknown;
  irgatTranscript?: unknown;
};

/**
 * Ponytail applies to normal project sessions and project sessions started by
 * an Irgat (`app-<irgatSessionId>-<requestId>`), never to Assistant/Irgat
 * conversations, Mail or Inbox asks, free chats, or ephemeral sessions.
 */
export function ponytailAppliesToSession(
  session: PonytailSessionCandidate | undefined | null,
  options: { isIrgat?: boolean; isMail?: boolean } = {},
): boolean {
  if (!session) return false;
  if (
    options.isIrgat ||
    Boolean(session.irgatTranscript) ||
    isIrgatSession(session.id)
  )
    return false;
  if (session.ephemeral || Boolean(session.inboxAsk) || options.isMail)
    return false;
  if (!session.cwd.trim() || isFreeChatCwd(session.cwd)) return false;
  return true;
}

export type PonytailCommand =
  | { action: "on" | "off" | "toggle" | "usage"; phrase?: false }
  | { action: "level"; level: PonytailLevel; phrase?: false }
  /** A stop phrase only counts while the mode is on; otherwise it is a message. */
  | { action: "off"; phrase: true };

export const PONYTAIL_COMMAND_USAGE = "Usage: /ponytail [lite|full|ultra|off]";

export const PONYTAIL_COMMAND: BuiltinSkill = {
  kind: "builtin",
  name: "ponytail",
  invocation: "ponytail",
  description:
    "Set Ponytail mode for this chat (lite, full, ultra, or off): smallest complete change, skipped/risk summary at the end.",
  scope: "builtin",
  source: "irgat",
};

/** `/ponytail [lite|full|ultra|off]`, or a Ponytail stop phrase typed on its own. */
export function parsePonytailCommand(text: string): PonytailCommand | null {
  const command = text.match(/^\s*\/ponytail(?:\s+(.*?))?\s*$/i);
  if (command) {
    const argument = (command[1] ?? "").trim().toLowerCase();
    if (!argument) return { action: "toggle" };
    if (isPonytailLevel(argument)) return { action: "level", level: argument };
    if (["on", "enable", "aç", "ac"].includes(argument)) return { action: "on" };
    if (["off", "stop", "disable", "kapat"].includes(argument))
      return { action: "off" };
    return { action: "usage" };
  }
  const phrase = text
    .trim()
    .toLocaleLowerCase("en-US")
    .replace(/[.!\s]+$/, "")
    .replace(/\s+/g, " ");
  return (PONYTAIL_STOP_PHRASES as readonly string[]).includes(phrase)
    ? { action: "off", phrase: true }
    : null;
}

/**
 * Apply a composer command to one chat and return the line Irgatos shows for
 * it, or `null` when the text should go to the agent as an ordinary message.
 */
export function applyPonytailCommand(
  sessionId: string,
  command: PonytailCommand,
): string | null {
  const state = loadPonytailState();
  const enabled = ponytailEnabledFor(sessionId, state);
  if (command.phrase && !enabled) return null;
  if (command.action === "usage") return PONYTAIL_COMMAND_USAGE;
  if (command.action === "level") {
    setPonytailForChat(sessionId, command.level);
    return `Ponytail mode (${command.level}) on for this chat. The agent gets the Ponytail rules with your next message.`;
  }
  const next =
    command.action === "toggle" ? !enabled : command.action === "on";
  if (next) {
    const level = ponytailLevelFor(sessionId, state);
    setPonytailForChat(sessionId, level);
    return `Ponytail mode (${level}) on for this chat. The agent gets the Ponytail rules with your next message.`;
  }
  setPonytailForChat(sessionId, "off");
  return "Ponytail mode disabled.";
}

type Handed = {
  provider?: string;
  state: "on" | "off";
  level?: PonytailLevel;
  version?: string;
};

function readHanded(): Record<string, Handed> {
  try {
    const parsed = JSON.parse(read(HANDED_KEY) ?? "{}") as unknown;
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, Handed>)
      : {};
  } catch {
    return {};
  }
}

export type PonytailContextPlan = {
  /** Text the app adds to this turn, if the provider needs to hear anything. */
  context?: string;
  state?: Handed["state"];
  level?: PonytailLevel;
};

/**
 * Hand the rules over once per provider conversation, again when the ruleset,
 * level, or enabled state changes, and a short "Ponytail OFF" notice once they
 * are turned off. A turn without a known provider id starts a new conversation.
 */
export function planPonytailContext(
  sessionId: string,
  providerSessionId: string | undefined,
  enabled: boolean = ponytailEnabledFor(sessionId),
  level: PonytailLevel = ponytailLevelFor(sessionId),
  options: { force?: boolean } = {},
): PonytailContextPlan {
  const handed = readHanded()[sessionId];
  const sameSession =
    !options.force &&
    !!handed &&
    !!providerSessionId &&
    (handed.provider == null || handed.provider === providerSessionId);
  if (enabled) {
    if (
      sameSession &&
      handed.state === "on" &&
      handed.version === PONYTAIL_RULES_VERSION &&
      handed.level === level
    )
      return {};
    return { context: ponytailRulesContext(level), state: "on", level };
  }
  if (sameSession && handed.state === "on")
    return { context: ponytailDisabledContext(), state: "off" };
  return {};
}

/** Record what a turn the provider accepted carried. */
export function recordPonytailContext(
  sessionId: string,
  providerSessionId: string | undefined,
  state: Handed["state"],
  level?: PonytailLevel,
) {
  write(HANDED_KEY, {
    ...readHanded(),
    [sessionId]: {
      ...(providerSessionId ? { provider: providerSessionId } : {}),
      state,
      ...(state === "on"
        ? {
            level: level ?? ponytailLevelFor(sessionId),
            version: PONYTAIL_RULES_VERSION,
          }
        : {}),
    },
  });
}

/** Drop a deleted conversation's choice and receipt. */
export function forgetPonytailChat(sessionId: string) {
  const handed = readHanded();
  if (sessionId in handed) {
    delete handed[sessionId];
    write(HANDED_KEY, handed);
  }
  const current = loadPonytailState();
  if (sessionId in current.chats) {
    const chats = { ...current.chats };
    delete chats[sessionId];
    saveState({ ...current, chats });
  }
}

/** Drop only the receipt, so the next turn hands the rules again. */
export function forgetPonytailHanded(sessionId: string) {
  const handed = readHanded();
  if (!(sessionId in handed)) return;
  delete handed[sessionId];
  write(HANDED_KEY, handed);
}
