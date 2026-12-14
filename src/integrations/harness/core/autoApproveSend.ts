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
const APP_CLI = /^(?:\S*\/)?irgat\s+app\s+(\S+)/;

/**
 * Whether an access mode must still put this command to the user because it
 * sends a message. A search for a mail word, or an app call whose JSON only
 * mentions a webhook, reads or writes locally and sends nothing.
 */
export function autoApproveSends(command: string | undefined): boolean {
  const text = command ?? "";
  if (!sendsMessage(text)) return false;
  const parts = shellSegments(text);
  const quiet = (part: string) => SEARCH.test(part) || APP_CLI.test(part);
  // Nothing here is a search or an app call: keep sendsMessage's verdict,
  // which also reads a script across its lines.
  if (!parts.some(quiet)) return true;
  const appSends = parts.some((part) => {
    const app = APP_CLI.exec(part);
    return !!app && sendsMessage(`app ${app[1]}`);
  });
  return appSends || sendsMessage(parts.filter((part) => !quiet(part)).join("\n"));
}
