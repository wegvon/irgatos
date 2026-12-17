import { describe, expect, it } from "vitest";
import type { Block } from "../../sessions/model/session";
import { FOLLOW_THROUGH_PROMPT, followThroughNudge } from "./irgatFollowThrough";

let n = 0;
const user = (text: string, internal = false): Block =>
  ({ id: `u${++n}`, role: "user", text, ...(internal ? { internal } : {}) }) as Block;
const say = (text: string): Block => ({ id: `a${++n}`, role: "assistant", text }) as Block;
const tool = (title: string): Block =>
  ({ id: `t${++n}`, role: "assistant", text: "", tool: { title } }) as Block;

describe("following through", () => {
  it("nudges a turn that ends on a promise", () => {
    expect(followThroughNudge([user("loglar?"), say("Tamam, şimdi loglara bakıyorum.")])).toBe(
      FOLLOW_THROUGH_PROMPT,
    );
    expect(followThroughNudge([user("x"), say("Sunucuyu kontrol edeceğim.")])).toBe(FOLLOW_THROUGH_PROMPT);
    expect(followThroughNudge([user("x"), say("Got it. I'll check the CI run next.")])).toBe(
      FOLLOW_THROUGH_PROMPT,
    );
  });

  it("lets a question, a hand-off or a wait rest", () => {
    expect(followThroughNudge([user("x"), say("Bakayım mı, yoksa sen mi bakarsın?")])).toBeUndefined();
    expect(
      followThroughNudge([user("x"), tool("app sessions.start"), say("Oturumu başlattım, bakacağım.")]),
    ).toBeUndefined();
    expect(
      followThroughNudge([user("x"), say("Penduses'e sordum, cevap gelince haber vereceğim.")]),
    ).toBeUndefined();
    expect(
      followThroughNudge([
        user("x"),
        tool('/Applications/Irgatos.app/Contents/MacOS/irgat app tasks.add --json \'{"wakeAt":"45m"}\''),
        say("45 dakika sonra AS0'ın yayılıp yayılmadığını kontrol edip sana yazacağım."),
      ]),
    ).toBeUndefined();
    expect(
      followThroughNudge([
        user("x"),
        say("45 dakika sonra blokların internetten düşüp düşmediğini kontrol edip sana yazacağım."),
      ]),
    ).toBeUndefined();
    expect(
      followThroughNudge([
        user("x"),
        say("Müşteri imzaladıktan sonra kirayı ben açacağım. Yarın kendim kontrol edeceğim. İmza gelmişse bloğu açıp sana haber veririm."),
      ]),
    ).toBeUndefined();
    expect(
      followThroughNudge([user("x"), say("I'll check again in 30 minutes.")]),
    ).toBeUndefined();
    expect(
      followThroughNudge([user("x"), say("I'll check tomorrow.")]),
    ).toBeUndefined();
    expect(followThroughNudge([user("x"), say("Done: the tests pass.")])).toBeUndefined();
  });

  it("only looks at the end of the reply", () => {
    expect(
      followThroughNudge([user("x"), say("I'll check the logs.\n\nChecked: nothing unusual since Monday.")]),
    ).toBeUndefined();
  });

  it("nudges once per user message", () => {
    const blocks = [user("x"), say("I'll check."), user(FOLLOW_THROUGH_PROMPT, true), say("I'll check.")];
    expect(followThroughNudge(blocks)).toBeUndefined();
    expect(followThroughNudge([...blocks, user("again"), say("I'll check.")])).toBe(FOLLOW_THROUGH_PROMPT);
  });
});
