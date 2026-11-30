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

  it("is not a draft, a search or an ordinary command", () => {
    for (const command of [
      "gog gmail drafts create --to a@example.com",
      "gog gmail search test",
      "himalaya envelope list",
      "npm test",
      "ls mail",
      undefined,
    ])
      expect(sendsMessage(command), String(command)).toBe(false);
  });
});
