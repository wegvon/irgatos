import { sendsMessage } from "../../../features/sessions/model/outboundSend";

/** Shell pieces split on `&&`, `||`, `;`, `|` and new lines outside quotes. */
export function shellSegments(command: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (quote) {
      if (char === "\\" && quote === '"' && i + 1 < command.length) {
        current += char + command[++i];
        continue;
      }
      if (char === quote) quote = null;
      current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    const two = command.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      parts.push(current);
      current = "";
      i++;
      continue;
    }
    if (char === ";" || char === "|" || char === "\n") {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

const SEARCH = /^(?:\S*\/)?(?:rg|grep|egrep|fgrep|ag|ack)\s|^git\s+grep\s/;
/** App tools that only keep the user's own local records; they reach nobody. */
const LOCAL_APP =
  /^(?:\S*\/)?irgat\s+app\s+(?:notes|ideas|kanban|tasks|memory|reminders)\.[\w.-]+(?:\s|$)/;
/** Command substitution runs whatever is inside, whatever command holds it. */
const SUBSTITUTION = /\$\(|`|<\(|>\(/;
/** Search flags that run a program: rg --pre, git grep -O, ag/ack --pager. */
const RUNS_PROGRAM = /(?:^|\s)(?:--pre(?:-glob)?|-O\S*|--open-files-in-pager|--pager)(?:[=\s]|$)/;

/** A piece that cannot send, however its arguments read. */
function quiet(part: string): boolean {
  if (SUBSTITUTION.test(part)) return false;
  if (LOCAL_APP.test(part)) return true;
  return SEARCH.test(part) && !RUNS_PROGRAM.test(part);
}

/**
 * Whether an access mode must still put this command to the user because it
 * sends a message. A search for a mail word, or a note whose text mentions a
 * webhook, sends nothing; anything else keeps sendsMessage's verdict.
 */
export function autoApproveSends(command: string | undefined): boolean {
  const text = command ?? "";
  if (!sendsMessage(text)) return false;
  const parts = shellSegments(text);
  // Nothing here is quiet: keep the verdict on the whole text, which also
  // reads a script across its lines.
  if (!parts.some(quiet)) return true;
  return sendsMessage(parts.filter((part) => !quiet(part)).join("\n"));
}
