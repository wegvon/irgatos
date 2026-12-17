import type { Block } from "../../sessions/model/session";

/**
 * When an Irgat's turn ends on a promise ("I'll check the logs") instead of
 * doing it, Irgatos sends one hidden nudge to carry on, at most once per
 * user message. A turn that ends on a question waits for the user, and one
 * that handed work to a session or another Irgat waits for its report.
 * Words decide this because no model is asked; the patterns are kept to the
 * plain future and "let me" forms in Turkish and English.
 */

/** The nudge's opening, which also marks it so it is sent only once. */
export const FOLLOW_THROUGH_TAG = "<follow_through>";

export const FOLLOW_THROUGH_PROMPT = `${FOLLOW_THROUGH_TAG}
Your last reply said you would do something, and then the turn ended. If you can do it now, do it now and report what you found or did. If it needs something only the user can give, ask it as one question and stop. Do not repeat your previous reply or apologise.
</follow_through>`;

const PROMISE = [
  /(?<!\p{L})(bakaca[gğ][ıi]m|kontrol edece[gğ]im|inceleyece[gğ]im|ara[sş]t[ıi]raca[gğ][ıi]m|ba[sş]layaca[gğ][ıi]m|yapaca[gğ][ıi]m|haz[ıi]rlayaca[gğ][ıi]m|d[uü]zeltece[gğ]im|ekleyece[gğ]im|deneyece[gğ]im|[cç]al[ıi][sş]t[ıi]raca[gğ][ıi]m|g[uü]ncelleyece[gğ]im|yazaca[gğ][ıi]m)(?!\p{L})/iu,
  /(?<!\p{L})[sş]imdi(?!\p{L}).{0,60}(?<!\p{L})(bak[ıi]yorum|ba[sş]l[ıi]yorum|kontrol ediyorum|inceliyorum|yap[ıi]yorum|d[uü]zeltiyorum)(?!\p{L})/iu,
  /\b(i'?ll|i will)\s+(now\s+|go\s+(and\s+)?)?(check|look|start|fix|do|run|update|add|investigate|dig|open|try|write|prepare|review)\b/i,
  /\blet me\s+(now\s+)?(check|look|start|fix|run|dig|open|try|see|review|investigate)\b/i,
  /\b(i'?m going to|next,?\s+i'?ll)\b/i,
];

/** Waiting on purpose: a report, a session, another Irgat, a future time, or the user. */
const WAITING = [
  /(?<!\p{L})(haber (verece[gğ]im|veririm)|rapor|bitince|tamamlan[ıi]nca|sonu[cç]lar gelince|bekliyorum|yar[ıi]n|haftaya|imzalad[ıi]ktan sonra|geldi[gğ]inde|d[oö]n[uü]nce|d[oö]nd[uü][gğ][uü]nde|onaylan[ıi]nca)(?!\p{L})/iu,
  /\b\d+\s*(dakika|dk|saat|g[uü]n|hafta)\s*sonra\b/iu,
  /\b(report back|let you know|when (it|they|the session) finish|once (it|they) (finish|report)|i'?ll wait|tomorrow|next\s+(week|month))\b/i,
  /\bin\s+\d+\s*(min(ute)?s?|hours?|days?|weeks?)\b/i,
];

/** Tools that hand the work on or schedule it for later: the turn rightly ends. */
const HANDS_ON = /\b(sessions\.(start|send)|irgats\.send|habits\.(add|run)|tasks\.(add|snooze|update)|claude\.send)\b/;

function endsAsking(text: string): boolean {
  const lines = text
    .replace(/```[\s\S]*?```/g, "")
    .split("\n")
    .map((line) => line.replace(/[\s*_`)\]"'”’.!…\p{Extended_Pictographic}]+$/u, ""))
    .filter((line) => line.trim());
  const last = lines[lines.length - 1] ?? "";
  return /[?？؟]$/.test(last);
}

/** The blocks since the user's own last message (internal nudges included). */
function currentTurn(blocks: readonly Block[]): {
  turn: Block[];
  nudged: boolean;
} {
  let nudged = false;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block.role !== "user") continue;
    if (block.internal) {
      if (block.text.startsWith(FOLLOW_THROUGH_TAG)) nudged = true;
      continue;
    }
    return { turn: blocks.slice(i + 1), nudged };
  }
  return { turn: [...blocks], nudged };
}

/** The nudge to send after this turn, or undefined to let it rest. */
export function followThroughNudge(blocks: readonly Block[]): string | undefined {
  const { turn, nudged } = currentTurn(blocks);
  if (nudged) return undefined;
  let reply = "";
  for (let i = turn.length - 1; i >= 0; i--) {
    const block = turn[i];
    if (block.role === "assistant" && !block.tool && block.text.trim()) {
      reply = block.text;
      break;
    }
  }
  if (!reply || endsAsking(reply)) return undefined;
  if (turn.some((block) => block.approval && !block.approval.decided)) return undefined;
  if (
    turn.some(
      (block) =>
        block.tool &&
        (block.tool.background ||
          HANDS_ON.test(`${block.tool.title ?? ""} ${block.tool.detail ?? ""} ${block.text}`)),
    )
  )
    return undefined;
  // Only the end of the reply counts: a promise mid-way was usually kept.
  const paragraphs = reply.trim().split(/\n+/);
  const tail = (paragraphs[paragraphs.length - 1] ?? "").slice(-400);
  if (WAITING.some((pattern) => pattern.test(tail))) return undefined;
  return PROMISE.some((pattern) => pattern.test(tail)) ? FOLLOW_THROUGH_PROMPT : undefined;
}
