import type { Block, Session } from "../../sessions/model/session";
import { redactSecrets } from "./irgatMemory";
import {
  HABIT_EVENT_MATCH_MAX,
  habitSchedule,
  isHabitScheduleKind,
  normalizeHabitEvents,
  type HabitSchedule,
} from "./irgatHabits";

/**
 * Cards a Irgat puts in its chat beside its words, with the app CLI's
 * `chat.card`. A card names what it is about and the app shows its current
 * state when it is drawn, so a PR card posted while the PR was open says
 * "Merged" the next day.
 */
export type IrgatCard =
  | {
      type: "pr";
      /** owner/name; the project's own repository when left out. */
      repo?: string;
      number: number;
      /** One line from the Irgat on why it matters. */
      note?: string;
    }
  | { type: "session"; sessionId: string; note?: string }
  | {
      /** Replies the user can send with a tap, after a question. */
      type: "choices";
      options: string[];
    }
  | {
      /** A habit the Irgat suggests; nothing runs until the user starts it. */
      type: "habit";
      name: string;
      instructions: string;
      schedule: HabitSchedule;
    }
  | {
      /** A recurring rule or SOP the Irgat proposes adding to PLAYBOOK.md; nothing is saved until the user clicks Save. */
      type: "playbook_rule";
      title: string;
      /** The `## ` heading in PLAYBOOK.md it goes under. */
      section: string;
      /** One Markdown bullet or short procedure, redacted. */
      rule: string;
      /** One line on why. */
      reason?: string;
    };

export const CARD_FIELDS = [
  "type",
  "repo",
  "number",
  "note",
  "sessionId",
  "options",
  "name",
  "instructions",
  "schedule",
  "title",
  "section",
  "rule",
  "reason",
] as const;

const MAX_CHOICES = 4;
const RULE_MAX = 1_200;

/** A rule's text with its line breaks kept, trimmed and redacted. */
function ruleText(value: string): string {
  return redactSecrets(value)
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const sectionText = (value: string) => value.replace(/^\s*#+\s*/, "");

function text(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new Error(`${name} must be text under ${max} characters`);
  return value.replace(/\s+/g, " ").trim();
}

function optionalNote(value: unknown) {
  return value === undefined ? {} : { note: text(value, "note", 280) };
}

function only(input: Record<string, unknown>, allowed: string[]) {
  const extra = Object.keys(input).filter(
    (key) => key !== "type" && !allowed.includes(key),
  );
  if (extra.length)
    throw new Error(
      `A ${String(input.type)} card does not take ${extra.join(", ")}`,
    );
}

/** A card from the CLI's input, checked field by field. */
export function parseCard(input: Record<string, unknown>): IrgatCard {
  switch (input.type) {
    case "pr": {
      only(input, ["repo", "number", "note"]);
      const number = input.number;
      if (!Number.isInteger(number) || (number as number) < 1)
        throw new Error("number must be the PR's number, like 704");
      const repo =
        input.repo === undefined ? undefined : text(input.repo, "repo", 140);
      if (repo && !/^[\w.-]+\/[\w.-]+$/.test(repo))
        throw new Error('repo must look like "owner/name"');
      return {
        type: "pr",
        number: number as number,
        ...(repo ? { repo } : {}),
        ...optionalNote(input.note),
      };
    }
    case "session": {
      only(input, ["sessionId", "note"]);
      return {
        type: "session",
        sessionId: text(input.sessionId, "sessionId", 256),
        ...optionalNote(input.note),
      };
    }
    case "choices": {
      only(input, ["options"]);
      const options = input.options;
      if (
        !Array.isArray(options) ||
        options.length < 1 ||
        options.length > MAX_CHOICES
      )
        throw new Error(`options must be 1 to ${MAX_CHOICES} short replies`);
      return {
        type: "choices",
        options: options.map((option) => text(option, "each option", 80)),
      };
    }
    case "habit": {
      only(input, ["name", "instructions", "schedule"]);
      return {
        type: "habit",
        name: text(input.name, "name", 80),
        instructions: text(input.instructions, "instructions", 4_000),
        schedule: habitSchedule(input.schedule),
      };
    }
    case "playbook_rule": {
      only(input, ["title", "section", "rule", "reason"]);
      if (typeof input.rule !== "string" || !input.rule.trim() || input.rule.length > RULE_MAX)
        throw new Error(`rule must be text under ${RULE_MAX} characters`);
      const section = sectionText(text(input.section, "section", 80));
      if (!section) throw new Error("section must be the heading text, like Safety Rules");
      return {
        type: "playbook_rule",
        title: redactSecrets(text(input.title, "title", 100)),
        section,
        rule: ruleText(input.rule),
        ...(input.reason === undefined
          ? {}
          : { reason: redactSecrets(text(input.reason, "reason", 280)) }),
      };
    }
    default:
      throw new Error("type must be pr, session, choices, habit or playbook_rule");
  }
}

/** Cards per turn; more than this is noise, not help. */
export const IRGAT_CARDS_PER_TURN = 6;

function cardKey(card: IrgatCard): string {
  return JSON.stringify(card);
}

/**
 * Puts the card on the turn it was made in, after any already there; the
 * same card posted again (a CLI retry) is kept once.
 */
export function recordIrgatCard(
  session: Session,
  turnId: string,
  card: IrgatCard,
): Session {
  return {
    ...session,
    blocks: session.blocks.map((block) => {
      if (block.id !== turnId) return block;
      const cards = (block.irgatCards ?? []).filter(
        (entry) => cardKey(entry) !== cardKey(card),
      );
      if (cards.length >= IRGAT_CARDS_PER_TURN)
        throw new Error(`At most ${IRGAT_CARDS_PER_TURN} cards go with one reply`);
      return { ...block, irgatCards: [...cards, card] };
    }),
  };
}

/** Every card a turn's blocks carry, in order, each once. */
export function irgatCardsOf(blocks: readonly Block[]): IrgatCard[] {
  const cards = new Map<string, IrgatCard>();
  for (const block of blocks)
    for (const card of block.irgatCards ?? []) cards.set(cardKey(card), card);
  return [...cards.values()];
}

const isText = (value: unknown, max: number): value is string =>
  typeof value === "string" && !!value.trim() && value.length <= max;
const isInt = (value: unknown, min: number, max: number): value is number =>
  Number.isInteger(value) && (value as number) >= min && (value as number) <= max;

function storedSchedule(value: unknown): HabitSchedule | undefined {
  if (!value || typeof value !== "object") return undefined;
  const entry = value as Record<string, unknown>;
  const kind = entry.scheduleKind;
  if (typeof kind !== "string" || !isHabitScheduleKind(kind)) return undefined;
  if (typeof entry.time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(entry.time))
    return undefined;
  if (!isInt(entry.minute, 0, 59) || !isInt(entry.dayOfWeek, 0, 6)) return undefined;
  if (kind === "once" && !(typeof entry.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(entry.date)))
    return undefined;
  const events = kind === "event" ? normalizeHabitEvents(entry.events) : [];
  if (kind === "event" && !events.length) return undefined;
  const match =
    kind === "event" && typeof entry.match === "string"
      ? entry.match.trim().slice(0, HABIT_EVENT_MATCH_MAX)
      : "";
  return {
    scheduleKind: kind,
    time: entry.time,
    minute: entry.minute,
    dayOfWeek: entry.dayOfWeek,
    ...(kind === "once" ? { date: entry.date as string } : {}),
    ...(kind === "event" ? { events, ...(match ? { match } : {}) } : {}),
  };
}

/** Cards as saved with a chat: each checked, anything malformed dropped. */
export function sanitizeIrgatCards(value: unknown): IrgatCard[] {
  if (!Array.isArray(value)) return [];
  const cards: IrgatCard[] = [];
  for (const raw of value.slice(0, IRGAT_CARDS_PER_TURN)) {
    if (!raw || typeof raw !== "object") continue;
    const card = raw as Record<string, unknown>;
    const note = isText(card.note, 280) ? { note: card.note } : {};
    if (card.type === "pr" && isInt(card.number, 1, Number.MAX_SAFE_INTEGER))
      cards.push({
        type: "pr",
        number: card.number,
        ...(isText(card.repo, 140) && /^[\w.-]+\/[\w.-]+$/.test(card.repo)
          ? { repo: card.repo }
          : {}),
        ...note,
      });
    else if (card.type === "session" && isText(card.sessionId, 256))
      cards.push({ type: "session", sessionId: card.sessionId, ...note });
    else if (card.type === "choices" && Array.isArray(card.options)) {
      const options = card.options.filter((option) => isText(option, 80)).slice(0, MAX_CHOICES);
      if (options.length) cards.push({ type: "choices", options });
    } else if (card.type === "habit" && isText(card.name, 80) && isText(card.instructions, 4_000)) {
      const schedule = storedSchedule(card.schedule);
      if (schedule)
        cards.push({ type: "habit", name: card.name, instructions: card.instructions, schedule });
    } else if (
      card.type === "playbook_rule" &&
      isText(card.title, 100) &&
      isText(card.section, 80) &&
      isText(card.rule, RULE_MAX)
    ) {
      const section = sectionText(card.section).trim();
      const rule = ruleText(card.rule);
      if (section && rule)
        cards.push({
          type: "playbook_rule",
          title: redactSecrets(card.title),
          section,
          rule,
          ...(isText(card.reason, 280) ? { reason: redactSecrets(card.reason) } : {}),
        });
    }
  }
  return cards;
}

/* Cards a habit's hidden run makes go out with its report, or not at all. */
const runCards = new Map<string, IrgatCard[]>();

export function holdRunCard(runId: string, card: IrgatCard): void {
  runCards.set(runId, [...(runCards.get(runId) ?? []), card]);
}

export function takeRunCards(runId: string): IrgatCard[] {
  const cards = runCards.get(runId) ?? [];
  runCards.delete(runId);
  return cards;
}

/** What a session card shows about the session it points at. */
export type CardSession = {
  id: string;
  title: string;
  harness: string;
  busy: boolean;
  needsInput: boolean;
  /** The last thing its agent said, on one line. */
  lastLine?: string;
};

type SessionIndex = {
  sessions: Map<string, CardSession>;
  /** Sessions on other machines, read from there. */
  remote?: Map<string, CardSession>;
  open?: (sessionId: string) => void;
};

const index: SessionIndex = { sessions: new Map() };
const INDEX_CHANGED = "irgat:irgat-card-sessions";

/** The app keeps session cards current by publishing what they point at. */
export function publishCardSessions(
  sessions: CardSession[],
  open: (sessionId: string) => void,
): void {
  index.sessions = new Map(sessions.map((session) => [session.id, session]));
  index.open = open;
  window.dispatchEvent(new CustomEvent(INDEX_CHANGED));
}

export function cardSession(sessionId: string): CardSession | undefined {
  return index.sessions.get(sessionId) ?? index.remote?.get(sessionId);
}

/** Session cards for sessions on other machines; local ones take priority. */
export function publishRemoteCardSessions(sessions: CardSession[]): void {
  index.remote = new Map(sessions.map((session) => [session.id, session]));
  window.dispatchEvent(new CustomEvent(INDEX_CHANGED));
}

export function openCardSession(sessionId: string): void {
  index.open?.(sessionId);
}

export function subscribeCardSessions(onChange: () => void): () => void {
  window.addEventListener(INDEX_CHANGED, onChange);
  return () => window.removeEventListener(INDEX_CHANGED, onChange);
}

const DECLINED_KEY = "irgat:irgat-declined-habits";
const DISMISSED_RULES_KEY = "irgat:irgat-dismissed-playbook-rules";

function storedSet(key: string): Set<string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) ?? "[]");
    return new Set(Array.isArray(parsed) ? parsed : []);
  } catch {
    return new Set();
  }
}

function addToStoredSet(key: string, value: string): void {
  const set = storedSet(key);
  set.add(value);
  try {
    localStorage.setItem(key, JSON.stringify([...set]));
  } catch {
    // It shows as undecided again after a restart; nothing else breaks.
  }
  window.dispatchEvent(new CustomEvent(INDEX_CHANGED));
}

/** Habit suggestions the user said no to, by the card's block id. */
export function declinedHabitCards(): Set<string> {
  return storedSet(DECLINED_KEY);
}

export function declineHabitCard(blockId: string): void {
  addToStoredSet(DECLINED_KEY, blockId);
}

/** Playbook rules the user dismissed, by the card's block id. */
export function dismissedPlaybookCards(): Set<string> {
  return storedSet(DISMISSED_RULES_KEY);
}

export function dismissPlaybookCard(blockId: string): void {
  addToStoredSet(DISMISSED_RULES_KEY, blockId);
}
