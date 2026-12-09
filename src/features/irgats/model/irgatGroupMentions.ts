import type { IrgatGroupMode } from "./irgatGroups";
import { foldWords } from "./irgatGroupRouting";

/** A member as mentions see it. */
export type MentionMember = { id: string; name: string };

/** What the user writes after @ to address a member: its name without spaces. */
export function mentionHandle(name: string): string {
  return name.replace(/\s+/g, "");
}

/** An @ that starts a mention: not inside a word or an email like a@b.c. */
const MENTION_AT = /(^|[^\p{L}\p{N}_@])@/gu;
const WORD = /^[\p{L}\p{N}_.'’-]+/u;
const GAP = /^[ \t]+/u;
/** Words a member's name may have; a mention is read this far at most. */
const NAME_WORDS = 4;

/** Folded for comparison: Turkish İ/I/ş/ğ/ü/ö/ç, case and edge dots. */
function mentionKey(text: string): string {
  return foldWords(text)
    .replace(/\s+/gu, " ")
    .replace(/[.\-_]+$/u, "")
    .trim();
}

/** The words after an @, each as written. */
function wordsAfter(text: string, start: number): string[] {
  const words: string[] = [];
  let rest = text.slice(start);
  while (words.length < NAME_WORDS) {
    const word = WORD.exec(rest)?.[0];
    if (!word) break;
    words.push(word);
    rest = rest.slice(word.length);
    const gap = GAP.exec(rest)?.[0];
    if (!gap) break;
    rest = rest.slice(gap.length);
  }
  return words;
}

/** "Hop'a" → "Hop": a Turkish suffix after an apostrophe is not the name. */
function withoutSuffix(word: string): string {
  return word.split(/['’]/u)[0];
}

/**
 * The members a text addresses with @Name, in the order it first names them.
 * A name may be written whole ("@Server Hop'a") or without its spaces
 * ("@ServerHop"); Turkish letters and case do not matter. Unknown handles,
 * and emails like a@b.c, are not mentions.
 */
export function mentionedMembers(
  text: string,
  members: readonly MentionMember[],
): string[] {
  const byKey = new Map<string, string>();
  for (const member of members) {
    byKey.set(mentionKey(member.name), member.id);
    byKey.set(mentionKey(mentionHandle(member.name)), member.id);
  }
  const found: string[] = [];
  for (const match of text.matchAll(MENTION_AT)) {
    const words = wordsAfter(text, match.index + match[0].length);
    // The longest name wins: "@Server Hop" over a member named "Server".
    for (let count = words.length; count > 0; count--) {
      const head = words.slice(0, count - 1);
      // Only the last word may carry a suffix.
      if (head.some((word) => /['’]/u.test(word))) continue;
      const id = byKey.get(
        mentionKey([...head, withoutSuffix(words[count - 1])].join(" ")),
      );
      if (!id) continue;
      if (!found.includes(id)) found.push(id);
      break;
    }
  }
  return found;
}

/**
 * Who replies to the user's message, in order. Mentions decide when there are
 * any; otherwise the members picked above the composer do, which in round
 * mode starts as everyone.
 */
export function resolveGroupSpeakers({
  text,
  members,
  picked,
}: {
  text: string;
  members: readonly MentionMember[];
  /** Members toggled on above the composer. */
  picked: readonly string[];
}): string[] {
  const mentioned = mentionedMembers(text, members);
  if (mentioned.length) return mentioned;
  const on = new Set(picked);
  return members.filter((member) => on.has(member.id)).map((member) => member.id);
}

/** The members picked by default for the next message. */
export function defaultPicked(
  mode: IrgatGroupMode,
  members: readonly MentionMember[],
): string[] {
  return mode === "round" ? members.map((member) => member.id) : [];
}

/** Members a reply hands the floor to: mentioned, other than the speaker. */
export function handoffTargets(
  reply: string,
  speakerId: string,
  members: readonly MentionMember[],
): string[] {
  return mentionedMembers(reply, members).filter((id) => id !== speakerId);
}

/** Candidates for the @ picker, best match first. */
export function mentionSuggestions<T extends MentionMember>(
  query: string,
  members: readonly T[],
): T[] {
  const needle = foldWords(query);
  if (!needle) return [...members];
  const scored = members.flatMap((member) => {
    const handle = foldWords(mentionHandle(member.name));
    const name = foldWords(member.name);
    const score = handle.startsWith(needle)
      ? 0
      : name.split(/\s+/).some((word) => word.startsWith(needle))
        ? 1
        : handle.includes(needle)
          ? 2
          : -1;
    return score < 0 ? [] : [{ member, score }];
  });
  return scored
    .sort((a, b) => a.score - b.score)
    .map((entry) => entry.member);
}
