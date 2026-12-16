// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setAdhdForChat } from "../../adhd/model/adhdMode";
import { adhdDisabledContext, adhdRulesContext } from "../../adhd/model/adhdRules";
import { setPonytailForChat } from "../../ponytail/model/ponytailMode";
import { ponytailDisabledContext } from "../../ponytail/model/ponytailRules";
import { forgetRemoteModes } from "../../sessions/model/standingPrompt";
import { remoteTurnCommand } from "./remoteTurnCommand";

const context = (chatId: string) => {
  const command = remoteTurnCommand(chatId, "host-1", "Hi", "c1");
  return command.type === "send" ? command.context : undefined;
};

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe("remoteTurnCommand", () => {
  it("builds the turn context from the app's chat id, not the host's", () => {
    setAdhdForChat("chat-1", true);
    const command = remoteTurnCommand("chat-1", "host-1", "Hi", "c1");
    expect(command).toMatchObject({ type: "send", sessionId: "host-1" });
    expect(context("chat-1")).toContain(adhdRulesContext());
    expect(context("host-1") ?? "").not.toContain("<adhd_mode>");
  });

  it("tells the remote agent once when a mode is turned off", () => {
    setAdhdForChat("chat-1", true);
    setPonytailForChat("chat-1", true);
    context("chat-1");
    setAdhdForChat("chat-1", false);
    setPonytailForChat("chat-1", false);
    expect(context("chat-1")).toBe(`${adhdDisabledContext()}\n\n${ponytailDisabledContext()}`);
    expect(context("chat-1")).toBeUndefined();
    forgetRemoteModes("chat-1");
    expect(localStorage.getItem("irgat.standingPrompt.remoteModes")).toBe("{}");
  });

  it("sends /compact as a compaction with no context", () => {
    expect(remoteTurnCommand("chat-1", "host-1", " /compact ", "c1")).toEqual({
      type: "compact",
      commandId: "c1",
      sessionId: "host-1",
    });
  });
});
