import type { Session } from "../../sessions/model/session";
import { irgatActiveSessionIds, irgatState, type Irgat } from "./irgat";
import { redactSecrets } from "./irgatMemory";
import { storedIrgatSessionMeta, type StoredIrgatSessionMeta } from "./irgatStoredTitles";

/** At most this many sibling chats are described in one turn. */
export const ACTIVE_THREADS_MAX = 5;
/** The whole `<active_threads>` block stays under this many characters. */
export const ACTIVE_THREADS_MAX_CHARS = 1200;
const SUMMARY_MAX_CHARS = 140;

type ThreadSession = Pick<
  Session,
  "id" | "title" | "blocks" | "busy" | "pendingQuestion" | "worktreeRemoved" | "usageLimit" | "queuedMessages"
>;

/** When the chat last moved: its newest message or the end of its last turn. */
export function lastActivityAt(session: Pick<Session, "blocks" | "busy">, now = 0): number {
  if (session.busy) return now || Number.MAX_SAFE_INTEGER;
  let latest = 0;
  for (const block of session.blocks) {
    const start = block.startedAt ?? 0;
    latest = Math.max(latest, start + (block.durationMs ?? 0), block.sentAt ?? 0);
  }
  return latest;
}

/** Whether anything was ever really said in it, drafts aside. */
function hasConversation(session: Pick<Session, "blocks">): boolean {
  return session.blocks.some(
    (block) => (block.role === "user" && !block.draft) || (block.role === "assistant" && !!block.text.trim()),
  );
}

/** "just now", "4m ago", "3h ago", "2d ago". */
export function relativeAge(at: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/** Its latest assistant reply as one plain, secret-free line. */
function latestReplyLine(session: Pick<Session, "blocks">): string {
  for (let index = session.blocks.length - 1; index >= 0; index--) {
    const block = session.blocks[index];
    if (block.role !== "assistant" || block.tool || !block.text.trim()) continue;
    const line = redactSecrets(block.text)
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/<[^>]*>/g, " ")
      .replace(/[`*_#<>]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    return line.length > SUMMARY_MAX_CHARS ? `${line.slice(0, SUMMARY_MAX_CHARS - 1).trimEnd()}…` : line;
  }
  return "";
}

/** Titles come from mail, cards or the model: no secrets, and no tags that could close the block. */
function oneLine(text: string, max: number): string {
  const line = redactSecrets(text)
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .replace(/"/g, "'")
    .trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

type SiblingThread<T> =
  | { id: string; at: number; session: T; stored?: undefined }
  | { id: string; at: number; session?: undefined; stored: StoredIrgatSessionMeta };

/**
 * The Irgat's other chats with something in them, newest first: loaded ones,
 * plus saved ones not loaded yet (known only by their stored title).
 */
function siblingThreads<T extends ThreadSession>(
  irgat: Pick<Irgat, "sessionId" | "childSessionIds">,
  currentSessionId: string,
  sessions: readonly T[],
  now: number,
): SiblingThread<T>[] {
  const ids = new Set(irgatActiveSessionIds(irgat));
  ids.delete(currentSessionId);
  const threads: SiblingThread<T>[] = [];
  for (const id of ids) {
    const session = sessions.find((entry) => entry.id === id);
    if (session) {
      if (hasConversation(session)) threads.push({ id, at: lastActivityAt(session, now), session });
      continue;
    }
    const stored = storedIrgatSessionMeta(id);
    if (stored?.title) threads.push({ id, at: stored.updatedAt ?? 0, stored });
  }
  return threads.sort((a, b) => b.at - a.at);
}

/**
 * What the Irgat's other chats are doing, so one chat can answer "what did
 * you just do?" about another. Bounded to a few lines; empty when there is
 * nothing to tell.
 */
export function siblingThreadsContext(
  irgat: Pick<Irgat, "sessionId" | "childSessionIds">,
  currentSessionId: string,
  sessions: readonly ThreadSession[],
  now: number,
): string {
  const lines = siblingThreads(irgat, currentSessionId, sessions, now)
    .slice(0, ACTIVE_THREADS_MAX)
    .map(({ id, session, stored }) => {
      const main = id === irgat.sessionId ? " (main chat)" : "";
      // Not loaded yet: no reply to quote; the header says how to read it.
      if (!session)
        return `- "${oneLine(stored.title, 60)}"${main} [${id}] · ${stored.updatedAt ? relativeAge(stored.updatedAt, now) : "saved"}`;
      const state = irgatState(session).status;
      const status =
        state === "needs-you"
          ? "waiting on user"
          : state === "working"
            ? "working"
            : relativeAge(lastActivityAt(session), now);
      const reply = latestReplyLine(session);
      return `- "${oneLine(session.title, 60)}"${main} [${session.id}] · ${status}${reply ? ` · last reply: ${reply}` : ""}`;
    });
  if (!lines.length) return "";
  const head =
    'Your own other recent conversations, running in parallel with this one. Use them when the user asks about work done elsewhere; read one in full with app sessions.read {"sessionId":"<id>"}.';
  const wrap = (body: string[]) => `<active_threads>\n${head}\n${body.join("\n")}\n</active_threads>`;
  while (lines.length > 1 && wrap(lines).length > ACTIVE_THREADS_MAX_CHARS) lines.pop();
  const block = wrap(lines);
  return block.length > ACTIVE_THREADS_MAX_CHARS ? `${block.slice(0, ACTIVE_THREADS_MAX_CHARS - 20)}…\n</active_threads>` : block;
}

/**
 * Whether the Irgat is mid-turn anywhere, and what its child chats hold: for
 * irgats.list, so others see what each one is handling.
 */
export function irgatActivity(
  irgat: Pick<Irgat, "id" | "sessionId" | "childSessionIds">,
  sessions: readonly ThreadSession[],
  runOwner: (sessionId: string) => string | undefined = () => undefined,
  now = Date.now(),
): { busy: boolean; mainBusy: boolean; threads: string[] } {
  const ids = new Set(irgatActiveSessionIds(irgat));
  const busy = sessions.some(
    (session) => session.busy && (ids.has(session.id) || runOwner(session.id) === irgat.id),
  );
  const main = sessions.find((session) => session.id === irgat.sessionId);
  const children = new Set(irgat.childSessionIds ?? []);
  const threads = siblingThreads(irgat, irgat.sessionId ?? "", sessions, now)
    .filter((thread) => children.has(thread.id))
    .slice(0, ACTIVE_THREADS_MAX)
    .map(({ session, stored }) =>
      session ? `${oneLine(session.title, 60)}${session.busy ? " (working)" : ""}` : oneLine(stored.title, 60),
    );
  return {
    busy,
    mainBusy: !!main?.busy || !!main?.queuedMessages?.length,
    threads,
  };
}

/**
 * The chat the floating Irgat should show: one waiting on the user first,
 * then one working, then the most recently active, else its main chat.
 */
export function pressingIrgatSessionId(
  irgat: Pick<Irgat, "sessionId" | "childSessionIds">,
  sessions: readonly ThreadSession[],
): string | undefined {
  const ids = new Set(irgatActiveSessionIds(irgat));
  const own = sessions.filter((session) => ids.has(session.id));
  const waiting = own.find((session) => irgatState(session).status === "needs-you");
  if (waiting) return waiting.id;
  const working = own.find((session) => session.busy);
  if (working) return working.id;
  let best: { id: string; at: number } | undefined;
  for (const session of own) {
    const at = lastActivityAt(session);
    if (at > 0 && (!best || at > best.at)) best = { id: session.id, at };
  }
  return best?.id ?? irgat.sessionId;
}
