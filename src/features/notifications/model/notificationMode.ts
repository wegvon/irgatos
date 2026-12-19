import { mainIrgatId } from "../../irgats/model/mainIrgat";
import type { NotificationSubject } from "./notificationPreferences";

/**
 * One global policy above the per-project preferences: how much may reach the
 * user at all, and a Focus switch that holds everything back for a while.
 */
const KEY = "irgat.notificationMode.v1";

export const NOTIFICATION_MODE_CHANGE_EVENT = "irgat:notification-mode-change";

export type NotificationMode = "needs_you" | "irgats_only" | "all";

export const NOTIFICATION_MODES: readonly NotificationMode[] = [
  "needs_you",
  "irgats_only",
  "all",
];

/** Quiet by default: finished turns alone should not flood the user. */
export const NOTIFICATION_MODE_DEFAULT: NotificationMode = "needs_you";

export type FocusState = {
  /** null: until turned off; a number: ends on its own at that time. */
  until: number | null;
  startedAt: number;
  allowMainIrgat?: boolean;
};

export type FocusHeldKind = "finished" | "input";

export type FocusHeldItem = {
  sessionId: string;
  title: string;
  kind: FocusHeldKind;
  at: number;
};

export type FocusSummary = {
  finished: number;
  input: number;
  items: FocusHeldItem[];
};

export type NotificationModeState = {
  mode: NotificationMode;
  focus: FocusState | null;
  /** What Focus held back; kept after Focus ends until dismissed. */
  suppressed: FocusSummary | null;
};

export const FOCUS_HELD_MAX = 50;

const DEFAULT_STATE: NotificationModeState = {
  mode: NOTIFICATION_MODE_DEFAULT,
  focus: null,
  suppressed: null,
};

let cached: { raw: string | null; value: NotificationModeState } | undefined;

function read(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

function parseFocus(value: unknown): FocusState | null {
  if (!value || typeof value !== "object") return null;
  const focus = value as Partial<FocusState>;
  if (!finite(focus.startedAt)) return null;
  if (focus.until !== null && !finite(focus.until)) return null;
  return {
    until: focus.until,
    startedAt: focus.startedAt,
    ...(focus.allowMainIrgat ? { allowMainIrgat: true } : {}),
  };
}

function parseSummary(value: unknown): FocusSummary | null {
  if (!value || typeof value !== "object") return null;
  const summary = value as Partial<FocusSummary>;
  const items = Array.isArray(summary.items)
    ? summary.items.filter(
        (item): item is FocusHeldItem =>
          !!item &&
          typeof item.sessionId === "string" &&
          typeof item.title === "string" &&
          (item.kind === "finished" || item.kind === "input") &&
          finite(item.at),
      )
    : [];
  return {
    finished: finite(summary.finished) ? summary.finished : 0,
    input: finite(summary.input) ? summary.input : 0,
    items: items.slice(-FOCUS_HELD_MAX),
  };
}

function parse(raw: string | null): NotificationModeState {
  if (!raw) return DEFAULT_STATE;
  try {
    const stored = JSON.parse(raw) as Partial<NotificationModeState>;
    return {
      mode: NOTIFICATION_MODES.includes(stored.mode as NotificationMode)
        ? (stored.mode as NotificationMode)
        : NOTIFICATION_MODE_DEFAULT,
      focus: parseFocus(stored.focus),
      suppressed: parseSummary(stored.suppressed),
    };
  } catch {
    return DEFAULT_STATE;
  }
}

/** Keys any install that ran before this mode existed has written. */
const EXISTING_INSTALL_KEYS = [
  "irgat.recentProjects",
  "irgat.notifications",
  "irgat.projectNotifications.v1",
  "irgat.sounds",
];

/**
 * Existing users keep every banner they had ("all"); only fresh installs start
 * quiet. Saved once, so the choice holds after this first read.
 */
function adoptExistingInstall(): string | null {
  try {
    if (!EXISTING_INSTALL_KEYS.some((key) => localStorage.getItem(key) != null))
      return null;
    const raw = JSON.stringify({ ...DEFAULT_STATE, mode: "all" });
    localStorage.setItem(KEY, raw);
    return raw;
  } catch {
    return null;
  }
}

/** Stable between changes, so it can back `useSyncExternalStore`. */
export function loadNotificationModeState(): NotificationModeState {
  const raw = read() ?? adoptExistingInstall();
  if (cached?.raw !== raw) cached = { raw, value: parse(raw) };
  return cached.value;
}

function save(next: NotificationModeState) {
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // private mode / quota
  }
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(NOTIFICATION_MODE_CHANGE_EVENT));
}

export function subscribeNotificationMode(onChange: () => void) {
  window.addEventListener(NOTIFICATION_MODE_CHANGE_EVENT, onChange);
  const onStorage = (event: StorageEvent) => {
    if (event.key === KEY) onChange();
  };
  // Floating Irgat chats run in their own window and share this storage.
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(NOTIFICATION_MODE_CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

export function setNotificationMode(mode: NotificationMode) {
  save({ ...loadNotificationModeState(), mode });
}

/** `null` keeps Focus on until it is turned off. A new Focus starts a fresh summary. */
export function startFocusMode(
  durationMs: number | null,
  options: { allowMainIrgat?: boolean } = {},
  now = Date.now(),
) {
  save({
    ...loadNotificationModeState(),
    focus: {
      until: durationMs === null ? null : now + durationMs,
      startedAt: now,
      ...(options.allowMainIrgat ? { allowMainIrgat: true } : {}),
    },
    suppressed: null,
  });
}

export function setFocusAllowMainIrgat(allow: boolean) {
  const state = loadNotificationModeState();
  if (!state.focus) return;
  save({ ...state, focus: { ...state.focus, allowMainIrgat: allow } });
}

/** Ends Focus; the catch-up summary stays until dismissed. */
export function stopFocusMode() {
  save({ ...loadNotificationModeState(), focus: null });
}

export function isFocusActive(
  state: NotificationModeState = loadNotificationModeState(),
  now = Date.now(),
): boolean {
  const { focus } = state;
  return !!focus && (focus.until === null || now < focus.until);
}

function modeAllows(mode: NotificationMode, subject: NotificationSubject) {
  if (mode === "all") return true;
  if (subject.category === "reminders") return true;
  if (mode === "needs_you") return subject.category === "agentInput";
  return subject.projectId.startsWith("irgat:");
}

/** The global gate; per-project preferences still apply on top in "all". */
export function allowsGlobalNotification(
  subject: NotificationSubject,
  now = Date.now(),
  state: NotificationModeState = loadNotificationModeState(),
): boolean {
  if (isFocusActive(state, now)) {
    const main = mainIrgatId();
    return (
      !!state.focus?.allowMainIrgat &&
      !!main &&
      subject.category === "agentInput" &&
      subject.projectId === `irgat:${main}`
    );
  }
  return modeAllows(state.mode, subject);
}

/** True when Focus alone held this back: the mode by itself would let it through. */
export function heldByFocus(
  subject: NotificationSubject,
  now = Date.now(),
  state: NotificationModeState = loadNotificationModeState(),
): boolean {
  return (
    isFocusActive(state, now) &&
    !allowsGlobalNotification(subject, now, state) &&
    modeAllows(state.mode, subject)
  );
}

/** One entry per chat and kind; the newest moves to the end. */
export function recordFocusSuppressed(item: FocusHeldItem) {
  const state = loadNotificationModeState();
  const previous = state.suppressed?.items ?? [];
  const items = [
    ...previous.filter(
      (held) => !(held.sessionId === item.sessionId && held.kind === item.kind),
    ),
    item,
  ].slice(-FOCUS_HELD_MAX);
  save({
    ...state,
    suppressed: {
      items,
      finished: items.filter((held) => held.kind === "finished").length,
      input: items.filter((held) => held.kind === "input").length,
    },
  });
}

export function clearFocusSummary() {
  save({ ...loadNotificationModeState(), suppressed: null });
}

/** "3 finished · 1 waiting on you", or "" when nothing was held. */
export function focusSummaryLine(summary: FocusSummary | null): string {
  if (!summary) return "";
  return [
    summary.finished ? `${summary.finished} finished` : "",
    summary.input ? `${summary.input} waiting on you` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** "54m", "1h 30m"; for the Focus pill and popover. */
export function formatFocusRemaining(until: number, now = Date.now()): string {
  const minutes = Math.max(1, Math.ceil((until - now) / 60_000));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!hours) return `${minutes}m`;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}
