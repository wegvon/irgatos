import type { Fleet, FleetEntry, FleetRequest } from "../../fleet/model/fleet";
import type { UserQuestionReply } from "../../sessions/model/userQuestion";
import { readFlag, writeFlag } from "../../settings/model/storageFlags";

/** To the island's page: what it shows changed. */
export const ISLAND_CHANGED = "island_changed";
/** To a workspace window: the user answered one of its chats on the island. */
export const ISLAND_ACTION = "island_action";

export type IslandRequest =
  | { kind: "approval"; requestId: number; label: string; detail?: string }
  | {
      kind: "question";
      requestId: number;
      prompt: string;
      /**
       * Set when one click can answer: a single question with one choice to
       * make. Anything longer is answered in the chat itself.
       */
      quick?: { questionId: string; options: { id: string; label: string }[] };
    };

export type IslandItem = {
  sessionId: string;
  bucket: "needsYou" | "working" | "finished";
  title: string;
  project: string;
  /** When it started waiting, or finished, or last did something. */
  at: number;
  /** Working: what the agent is doing now. */
  activity?: string;
  /** Needs you: the oldest thing it asks, and how many more wait behind it. */
  request?: IslandRequest;
  moreRequests?: number;
};

/** What every window's chats add up to. */
export type IslandView = {
  needsYou: number;
  working: number;
  finished: number;
  items: IslandItem[];
};

/** One workspace window's chats, as it reports them. */
export type IslandSnapshot = IslandView & {
  /** The user is looking at this window, so the island steps away. */
  focused: boolean;
};

export type IslandAction =
  | { kind: "open"; sessionId: string }
  | {
      kind: "approval";
      sessionId: string;
      requestId: number;
      decision: "allow" | "deny";
    }
  | {
      kind: "question";
      sessionId: string;
      requestId: number;
      reply: UserQuestionReply;
    }
  /** Bring Irgatos forward without choosing a chat. */
  | { kind: "app" };

/** How many chats of each kind travel to the island; the counts stay whole. */
const MAX_NEEDS_YOU = 6;
const MAX_FINISHED = 4;
const MAX_WORKING = 4;
const MAX_OPTIONS = 4;

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function request(source: FleetRequest): IslandRequest {
  if (source.kind === "approval") {
    const detail = source.detail ?? source.brief?.technical;
    return {
      kind: "approval",
      requestId: source.requestId,
      label: clip(source.label, 120),
      ...(detail ? { detail: clip(detail, 200) } : {}),
    };
  }
  const [first, ...rest] = source.prompt.questions;
  const quick =
    first &&
    rest.length === 0 &&
    !first.multiSelect &&
    first.options.length > 0 &&
    first.options.length <= MAX_OPTIONS;
  return {
    kind: "question",
    requestId: source.requestId,
    prompt: clip(first?.prompt ?? source.prompt.title ?? "Asks a question", 200),
    ...(quick
      ? {
          quick: {
            questionId: first.id,
            options: first.options.map((option) => ({
              id: option.id,
              label: clip(option.label, 40),
            })),
          },
        }
      : {}),
  };
}

function item(entry: FleetEntry, bucket: IslandItem["bucket"]): IslandItem {
  const [first, ...rest] = entry.requests;
  const base = {
    sessionId: entry.sessionId,
    bucket,
    title: clip(entry.title, 80),
    project: clip(entry.irgat ?? entry.projectLabel, 40),
  };
  if (bucket === "needsYou" && first)
    return {
      ...base,
      at: first.at ?? entry.at,
      request: request(first),
      ...(rest.length ? { moreRequests: rest.length } : {}),
    };
  if (bucket === "working")
    return {
      ...base,
      at: entry.at,
      ...(entry.activity ? { activity: clip(entry.activity, 80) } : {}),
    };
  return { ...base, at: entry.turnAt || entry.at };
}

/**
 * What one window tells the island: chats waiting on the user (snoozed ones
 * stay out, as in the dock badge), chats at work, and finished ones the user
 * has not looked at yet.
 */
export function islandSnapshot(fleet: Fleet, focused: boolean): IslandSnapshot {
  const needsYou = fleet.needsYou.filter((entry) => !entry.snoozed);
  const finished = [...fleet.review, ...fleet.interrupted, ...fleet.idle]
    .filter((entry) => entry.unseen)
    .sort((a, b) => (b.turnAt || b.at) - (a.turnAt || a.at));
  return {
    focused,
    needsYou: needsYou.length,
    working: fleet.running.length,
    finished: finished.length,
    items: [
      ...needsYou.slice(0, MAX_NEEDS_YOU).map((entry) => item(entry, "needsYou")),
      ...finished.slice(0, MAX_FINISHED).map((entry) => item(entry, "finished")),
      ...fleet.running.slice(0, MAX_WORKING).map((entry) => item(entry, "working")),
    ],
  };
}

/** "now", "6 min", "3 h", "2 d": how long ago, in the island's small type. */
export function islandAge(at: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} h` : `${Math.floor(hours / 24)} d`;
}

const ISLAND_ENABLED_KEY = "irgat.islandEnabled";
const ISLAND_ENABLED_EVENT = "irgat:island-enabled-change";

export function loadIslandEnabled(): boolean {
  return readFlag(ISLAND_ENABLED_KEY) ?? true;
}

export function saveIslandEnabled(value: boolean) {
  writeFlag(ISLAND_ENABLED_KEY, value);
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(ISLAND_ENABLED_EVENT));
}

/** Also hears the island's own page turning it off, through storage. */
export function subscribeIslandEnabled(onStoreChange: () => void) {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === ISLAND_ENABLED_KEY) onStoreChange();
  };
  window.addEventListener(ISLAND_ENABLED_EVENT, onStoreChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(ISLAND_ENABLED_EVENT, onStoreChange);
    window.removeEventListener("storage", onStorage);
  };
}
