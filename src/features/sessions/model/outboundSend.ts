/**
 * Commands that send e-mail or a chat message to other people. An agent once
 * mailed 45 people on its own; a send cannot be taken back, so no access mode
 * and no Irgat rule answers it for the user.
 *
 * This reads the command's text, including a script written inline in it. A
 * script saved first and run by name is not seen. Turning gog's own send guard
 * off counts as a send, as does driving Mail.app through `osascript`.
 */
export const SENDS_MESSAGE =
  /\bgog\b.*\b(?:send|reply|forward)\b|\bhimalaya\b.*\b(?:send|reply|forward|write)\b|(?:^|[\s/])(?:msmtp|sendmail|swaks|mutt|mailx)\b|^\s*mail\s|\bapp\s+mail\.send\b|\bsmtplib\b|chat\.postmessage|hooks\.slack\.com|api\.telegram\.org\/bot\S*\/send|discord(?:app)?\.com\/api\/webhooks|\bGOG_GMAIL_NO_SEND\s*=\s*(?:0|false|""|'')|\benv\b[^\n;&|]*-u\s+GOG_GMAIL_NO_SEND|\bosascript\b.*\btell\s+application\s+["']Mail["'].*\bsend\b/i;

/**
 * The same Mail.app script, read across the lines it was written on: a
 * `tell` on one line and the `send` several lines later is still one call.
 */
const OSASCRIPT_MAIL_SEND =
  /\bosascript\b[\s\S]*\btell\s+application\s+["']Mail["'][\s\S]*\bsend\b/i;

export function sendsMessage(command: string | undefined): boolean {
  const text = command ?? "";
  if (OSASCRIPT_MAIL_SEND.test(text)) return true;
  return text
    .split(/&&|\|\||;|\||\n/)
    .some((part) => SENDS_MESSAGE.test(part.trim()));
}
