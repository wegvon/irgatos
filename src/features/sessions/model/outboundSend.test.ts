import { describe, expect, it } from "vitest";
import { sendsMessage } from "./outboundSend";

describe("a command that sends a message", () => {
  it("is recognised by its tool, also in a pipe or an inline script", () => {
    for (const command of [
      "gog gmail send --to a@example.com --subject test",
      "himalaya message send < mail.eml",
      "cat body.txt | mail -s hello a@example.com",
      "/usr/sbin/sendmail -t < mail.txt",
      "cat << 'EOF' > s.py\nimport smtplib\nEOF\npython3 s.py",
      "curl -X POST https://hooks.slack.com/services/T/B/x -d '{}'",
      "curl https://slack.com/api/chat.postMessage -d text=hi",
    ])
      expect(sendsMessage(command), command).toBe(true);
  });

  it("counts turning gog's own send guard off as a send", () => {
    for (const command of [
      "GOG_GMAIL_NO_SEND=0 gog gmail send --to a@example.com",
      "GOG_GMAIL_NO_SEND=false gog gmail send --to a@example.com",
      'GOG_GMAIL_NO_SEND="" gog gmail send --to a@example.com',
      "GOG_GMAIL_NO_SEND='' gog gmail send --to a@example.com",
      "env -u GOG_GMAIL_NO_SEND gog gmail send --to a@example.com",
      "env FOO=1 -u GOG_GMAIL_NO_SEND gog gmail send --to a@example.com",
    ])
      expect(sendsMessage(command), command).toBe(true);
  });

  it("counts driving Mail.app through osascript, also across lines", () => {
    for (const command of [
      `osascript -e 'tell application "Mail" to send message 1'`,
      `osascript -e 'tell application "Mail" to make new outgoing message with properties {subject:"hi"}' -e 'tell application "Mail" to send'`,
      `osascript -e 'tell application "Mail"\nset m to make new outgoing message\nsend m\nend tell'`,
    ])
      expect(sendsMessage(command), command).toBe(true);
  });

  it("is not a draft, a search or an ordinary command", () => {
    for (const command of [
      "gog gmail drafts create --to a@example.com",
      "gog gmail search test",
      "GOG_GMAIL_NO_SEND=1 gog gmail search test",
      "env FOO=1 gog gmail drafts create --to a@example.com",
      `osascript -e 'tell application "Mail" to check for new mail'`,
      `osascript -e 'tell application "Finder" to open POSIX file "/tmp"'`,
      "himalaya envelope list",
      "npm test",
      "ls mail",
      undefined,
    ])
      expect(sendsMessage(command), String(command)).toBe(false);
  });
});
