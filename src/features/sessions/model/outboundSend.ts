/**
 * Commands that send e-mail or a chat message to other people. An agent once
 * mailed 45 people on its own; a send cannot be taken back, so no access mode
 * and no Irgat rule answers it for the user.
 *
 * This reads the command's text, including a script written inline in it. A
 * script saved first and run by name is not seen.
 */
export const SENDS_MESSAGE =
  /\bgog\b.*\b(?:send|reply|forward)\b|\bhimalaya\b.*\b(?:send|reply|forward|write)\b|(?:^|[\s/])(?:msmtp|sendmail|swaks|mutt|mailx)\b|^\s*mail\s|\bapp\s+mail\.send\b|\bsmtplib\b|chat\.postmessage|hooks\.slack\.com|api\.telegram\.org\/bot\S*\/send|discord(?:app)?\.com\/api\/webhooks/i;

export function sendsMessage(command: string | undefined): boolean {
  return (command ?? "")
    .split(/&&|\|\||;|\||\n/)
    .some((part) => SENDS_MESSAGE.test(part.trim()));
}
