import type { Session } from "../../sessions/model/session";
import type { UserQuestionReply } from "../../sessions/model/userQuestion";
import { fleetRequests, snoozedRequests, type FleetRequest } from "../../fleet/model/fleet";
import { snoozeEntry } from "../../fleet/model/fleetSnooze";
import { loadDecisionDeferrals } from "../../notifications/model/decisionDeferrals";
import { decisionKey } from "../../notifications/model/decisionUrgency";

/**
 * "Bekleyen ne var?": in voice mode the user can go through everything the
 * agents wait on them for, across every session, without opening any of them.
 * The app registers where the sessions are and how to answer them; voice mode
 * starts a round, asks each item in turn, and ends when nothing is left.
 */
export type DeskSource = {
  sessions: () => readonly Session[];
  approve: (sessionId: string, requestId: number, decision: "allow" | "deny") => void;
  reply: (sessionId: string, requestId: number, reply: UserQuestionReply) => void;
  /** What to call the session out loud: its Irgat's name, or its title. */
  name: (session: Session) => string;
};

export type DeskItem = {
  key: string;
  session: Session;
  request: FleetRequest;
  name: string;
};

type Round = {
  /** Answered, or put off, in this round: never asked again in it. */
  done: Set<string>;
  /** Items asked so far, for "N things are waiting" on the first one. */
  asked: number;
};

let source: DeskSource | null = null;
let round: Round | null = null;
let version = 0;
const listeners = new Set<() => void>();

function changed() {
  version += 1;
  for (const listener of listeners) listener();
}

/** The app hands over its sessions; returns a function that takes them back. */
export function registerDesk(next: DeskSource): () => void {
  source = next;
  return () => {
    if (source === next) source = null;
  };
}

/** Sessions changed: a round in progress may have something new to ask. */
export function deskSessionsChanged() {
  if (round) changed();
}

export function subscribeDesk(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function deskVersion(): number {
  return version;
}

export function deskActive(): boolean {
  return round !== null;
}

/** Everything still waiting on the user, oldest session first, skipping snoozed ones. */
export function deskItems(now = Date.now()): DeskItem[] {
  if (!source) return [];
  const deferrals = loadDecisionDeferrals();
  const items: DeskItem[] = [];
  for (const session of source.sessions()) {
    if (session.ephemeral || session.inboxAsk) continue;
    const requests = fleetRequests(session);
    if (!requests.length || snoozedRequests(session.id, requests, deferrals, now)) continue;
    for (const request of requests) {
      const key = decisionKey(session.id, request.kind, request.requestId);
      if (round?.done.has(key)) continue;
      items.push({ key, session, request, name: source.name(session) });
    }
  }
  return items;
}

const COMMAND = new RegExp(
  [
    "bekleyen(ler)? (ne(ler)?|bir şey) var( mı)?",
    "(beni|bizi) bekleyen(ler)?( ne(ler)?)?( var( mı)?)?",
    "ne(ler)? bekliyor",
    "bekleyenler(e bakalım| neler)?",
    "bekleyenleri (oku|söyle|sor|göster)",
    "onay bekleyen(ler)?( var( mı)?)?",
    "(what ?s|what is|anything) waiting( for me| on me)?",
    "what needs me",
  ]
    .map((pattern) => `(?:${pattern})`)
    .join("|"),
  "u",
);

function normalize(text: string): string {
  return text
    .toLocaleLowerCase("tr")
    .replace(/[.,!?;:"'’]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** "Bekleyen ne var?", "beni bekleyenler", "what's waiting for me". */
export function isDeskCommand(spoken: string): boolean {
  const text = normalize(spoken);
  return text.length <= 60 && COMMAND.test(text);
}

const END = /^(?:yeter|bu kadar|şimdilik bu kadar|bitir|kapat|tamam bu kadar|that's all|that is all|enough|stop here|done)$/u;
const LATER = /^(?:sonra|sonra bakarım|daha sonra|ertele|sonraki|sonrakine geç|later|snooze|next)$/u;

export type Lang = "tr" | "en";

/**
 * Starts a round. Returns a line to say when there is nothing to ask;
 * otherwise the first item is asked through the session's voice ask.
 */
export function startDeskTriage(lang: Lang): string | null {
  round = { done: new Set(), asked: 0 };
  const count = deskItems().length;
  if (count === 0) {
    round = null;
    changed();
    return lang === "tr" ? "Şu an seni bekleyen bir şey yok." : "Nothing is waiting on you right now.";
  }
  changed();
  return null;
}

export function endDeskTriage() {
  if (!round) return;
  round = null;
  changed();
}

/** Marks an item answered in this round and says what comes next, if anything. */
function settle(key: string, lang: Lang): string | null {
  if (!round) return null;
  round.done.add(key);
  if (deskItems().length === 0) {
    round = null;
    changed();
    return lang === "tr" ? "Tamam. Seni bekleyen başka bir şey kalmadı." : "Done. Nothing else is waiting on you.";
  }
  changed();
  return null;
}

/** How the round introduces an item: the count on the first one. */
export function deskIntro(lang: Lang, total: number): string {
  if (!round || round.asked > 0) return "";
  return lang === "tr"
    ? total === 1
      ? "Seni bekleyen bir şey var."
      : `Seni bekleyen ${total} şey var. İlki:`
    : total === 1
      ? "One thing is waiting on you."
      : `${total} things are waiting on you. First:`;
}

export function noteAsked(key: string) {
  if (round && !round.done.has(key)) round.asked += 1;
}

/**
 * Commands that steer the round from any item: "sonra" puts the item off an
 * hour and moves on, "yeter" ends the round. Null when it was neither.
 */
export function deskCommand(spoken: string, item: DeskItem, lang: Lang): string | null {
  const text = normalize(spoken);
  if (END.test(text)) {
    endDeskTriage();
    return lang === "tr" ? "Tamam, kalanlar seni bekliyor." : "Okay, the rest will wait for you.";
  }
  if (LATER.test(text)) {
    snoozeEntry({ sessionId: item.session.id, requests: [item.request] }, Date.now() + 60 * 60_000);
    return (
      settle(item.key, lang) ??
      (lang === "tr" ? "Bir saat sonraya erteledim." : "Snoozed for an hour.")
    );
  }
  return null;
}

/** Answers the item and settles it in the round. */
export function deskApprove(item: DeskItem, decision: "allow" | "deny", lang: Lang): string | null {
  if (item.request.kind !== "approval") return null;
  source?.approve(item.session.id, item.request.requestId, decision);
  return settle(item.key, lang);
}

export function deskReply(item: DeskItem, reply: UserQuestionReply, lang: Lang): string | null {
  if (item.request.kind !== "question") return null;
  source?.reply(item.session.id, item.request.requestId, reply);
  return settle(item.key, lang);
}

/** Test seam. */
export function resetDeskForTest() {
  source = null;
  round = null;
  version = 0;
  listeners.clear();
}

/** At most this many waiting items are named to an agent. */
const WAITING_CONTEXT_MAX = 6;

/**
 * What other agents already asked the user and still wait on, for an Irgat
 * about to answer them: so it does not ask the same thing again, and can say
 * where the user's answer is needed instead. Empty when nothing waits.
 */
export function waitingOnUserContext(
  exceptSessionId: string,
  now = Date.now(),
  /** A specialist Irgat hears only about its own chats and projects. */
  include?: (session: Session) => boolean,
): string {
  const items = deskItems(now).filter(
    (item) =>
      item.session.id !== exceptSessionId && (!include || include(item.session)),
  );
  if (!items.length) return "";
  const lines = items.slice(0, WAITING_CONTEXT_MAX).map((item) => {
    const what =
      item.request.kind === "approval"
        ? `wants approval to ${item.request.label}`
        : `asked: ${item.request.prompt.title ?? item.request.prompt.questions[0]?.prompt ?? "a question"}`;
    return `- ${item.name} ${what.replace(/\s+/g, " ").slice(0, 200)}`;
  });
  const more = items.length - lines.length;
  return `<already_waiting_on_user>\nOther agents are waiting on the user for these and nobody has answered yet. Do not ask the user the same thing again; if your work needs one of these answers, say which agent is waiting for it.\n${lines.join("\n")}${more > 0 ? `\n- and ${more} more` : ""}\n</already_waiting_on_user>`;
}
