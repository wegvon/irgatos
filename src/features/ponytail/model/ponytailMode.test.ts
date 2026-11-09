// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FREE_CHAT_DIR_SUFFIX } from "../../freechat/model/freeChatPath";
import { createIrgat, updateIrgat } from "../../irgats/model/irgat";
import {
  saveStandingPrompt,
  withStandingPrompt,
} from "../../sessions/model/standingPrompt";
import {
  applyPonytailCommand,
  clearPonytailChatOverrides,
  forgetPonytailChat,
  loadPonytailState,
  parsePonytailCommand,
  planPonytailContext,
  PONYTAIL_COMMAND,
  PONYTAIL_COMMAND_USAGE,
  PONYTAIL_SETTINGS_DEFAULTS,
  ponytailAppliesToSession,
  ponytailChatOverride,
  ponytailEnabledFor,
  ponytailLevelFor,
  recordPonytailContext,
  savePonytailSettings,
  setPonytailForChat,
  subscribePonytailState,
  togglePonytailMode,
} from "./ponytailMode";
import {
  PONYTAIL_DISABLED_NOTICE,
  PONYTAIL_PRIORITY_NOTE,
  PONYTAIL_RULES,
  ponytailDisabledContext,
  ponytailRulesContext,
} from "./ponytailRules";

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe("Ponytail mode settings", () => {
  it("starts off with lite level and status bar switch shown", () => {
    expect(loadPonytailState()).toEqual({
      ...PONYTAIL_SETTINGS_DEFAULTS,
      chats: {},
    });
    expect(PONYTAIL_SETTINGS_DEFAULTS).toEqual({
      enabled: false,
      level: "lite",
      showInStatusBar: true,
    });
  });

  it("persists across reloads and returns a stable snapshot between changes", () => {
    savePonytailSettings({
      enabled: true,
      level: "full",
      showInStatusBar: false,
    });
    const first = loadPonytailState();
    expect(loadPonytailState()).toBe(first);
    expect(JSON.parse(localStorage.getItem("irgat.ponytailMode")!)).toEqual({
      enabled: true,
      level: "full",
      showInStatusBar: false,
      chats: {},
    });
    expect(first.enabled).toBe(true);
    expect(first.level).toBe("full");
  });

  it("ignores damaged or mistyped storage", () => {
    localStorage.setItem("irgat.ponytailMode", "{not json");
    expect(loadPonytailState()).toEqual({
      ...PONYTAIL_SETTINGS_DEFAULTS,
      chats: {},
    });
    localStorage.setItem(
      "irgat.ponytailMode",
      JSON.stringify({
        enabled: "yes",
        level: "extreme",
        chats: { a: "ultra", b: false, c: "invalid" },
      }),
    );
    expect(loadPonytailState()).toEqual({
      ...PONYTAIL_SETTINGS_DEFAULTS,
      chats: { a: "ultra", b: "off" },
    });
  });

  it("notifies subscribers in this window and from other windows", () => {
    const listener = vi.fn();
    const stop = subscribePonytailState(listener);
    savePonytailSettings({ enabled: true });
    expect(listener).toHaveBeenCalledTimes(1);
    window.dispatchEvent(
      new StorageEvent("storage", { key: "irgat.ponytailMode" }),
    );
    window.dispatchEvent(new StorageEvent("storage", { key: "other" }));
    expect(listener).toHaveBeenCalledTimes(2);
    stop();
    savePonytailSettings({ enabled: false });
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("lets a chat override enabled or level until the global switch flips", () => {
    savePonytailSettings({ enabled: true, level: "lite" });
    setPonytailForChat("a", "off");
    setPonytailForChat("b", "ultra");
    expect(ponytailEnabledFor("a")).toBe(false);
    expect(ponytailEnabledFor("b")).toBe(true);
    expect(ponytailLevelFor("b")).toBe("ultra");
    expect(ponytailEnabledFor("c")).toBe(true);
    expect(ponytailLevelFor("c")).toBe("lite");
    expect(ponytailChatOverride("a")).toBe("off");
    expect(ponytailChatOverride("b")).toBe("ultra");

    // Matching the global setting removes the exception.
    setPonytailForChat("a", "lite");
    expect(ponytailChatOverride("a")).toBeUndefined();

    setPonytailForChat("a", false);
    savePonytailSettings({ showInStatusBar: false });
    expect(ponytailChatOverride("a")).toBe("off");
    savePonytailSettings({ enabled: false });
    expect(loadPonytailState().chats).toEqual({});
  });

  it("toggles from the status bar relative to what the open chat shows", () => {
    savePonytailSettings({ enabled: true });
    setPonytailForChat("paused", "off");
    togglePonytailMode("paused");
    expect(loadPonytailState()).toMatchObject({ enabled: true, chats: {} });
    togglePonytailMode("paused");
    expect(loadPonytailState().enabled).toBe(false);
    togglePonytailMode();
    expect(loadPonytailState().enabled).toBe(true);
  });

  it("clears every per-chat exception", () => {
    setPonytailForChat("a", "full");
    setPonytailForChat("b", "ultra");
    clearPonytailChatOverrides();
    expect(loadPonytailState().chats).toEqual({});
  });
});

describe("Ponytail mode commands", () => {
  it("parses /ponytail with levels, on/off, and toggle", () => {
    expect(parsePonytailCommand("/ponytail")).toEqual({ action: "toggle" });
    expect(parsePonytailCommand("  /PONYTAIL  ")).toEqual({ action: "toggle" });
    expect(parsePonytailCommand("/ponytail lite")).toEqual({
      action: "level",
      level: "lite",
    });
    expect(parsePonytailCommand("/ponytail FULL")).toEqual({
      action: "level",
      level: "full",
    });
    expect(parsePonytailCommand("/ponytail ultra")).toEqual({
      action: "level",
      level: "ultra",
    });
    expect(parsePonytailCommand("/ponytail off")).toEqual({ action: "off" });
    expect(parsePonytailCommand("/ponytail kapat")).toEqual({ action: "off" });
    expect(parsePonytailCommand("/ponytail on")).toEqual({ action: "on" });
    expect(parsePonytailCommand("/ponytail maybe")).toEqual({
      action: "usage",
    });
  });

  it("recognizes stop phrases and leaves 'normal mode' to ADHD mode", () => {
    for (const text of [
      "stop ponytail",
      "Stop Ponytail.",
      "ponytail modunu kapat!",
      "  Ponytail   modunu kapat ",
    ]) {
      expect(parsePonytailCommand(text), text).toEqual({
        action: "off",
        phrase: true,
      });
    }
    expect(parsePonytailCommand("normal mode")).toBeNull();
    expect(parsePonytailCommand("normal mod")).toBeNull();
    expect(parsePonytailCommand("please stop ponytail later")).toBeNull();
    expect(parsePonytailCommand("/ponytail-review")).toBeNull();
  });

  it("applies commands per chat and lets stop phrases pass through when off", () => {
    expect(applyPonytailCommand("a", { action: "off", phrase: true })).toBeNull();
    expect(
      applyPonytailCommand("a", { action: "level", level: "ultra" }),
    ).toContain("Ponytail mode (ultra) on for this chat");
    expect(ponytailEnabledFor("a")).toBe(true);
    expect(ponytailLevelFor("a")).toBe("ultra");
    expect(ponytailEnabledFor("b")).toBe(false);

    expect(applyPonytailCommand("a", { action: "off", phrase: true })).toBe(
      "Ponytail mode disabled.",
    );
    expect(ponytailEnabledFor("a")).toBe(false);
    expect(applyPonytailCommand("a", { action: "usage" })).toBe(
      PONYTAIL_COMMAND_USAGE,
    );
  });

  it("lists the command under its upstream name", () => {
    expect(PONYTAIL_COMMAND).toMatchObject({
      kind: "builtin",
      name: "ponytail",
      invocation: "ponytail",
      source: "irgat",
    });
  });
});

describe("Ponytail mode context", () => {
  it("includes stripped rules, active level, and closing-line priority note", () => {
    const ctx = ponytailRulesContext("full");
    expect(ctx).toContain("<ponytail_mode>");
    expect(ctx).toContain("# Ponytail");
    expect(ctx).not.toContain("argument-hint:");
    expect(ctx).toContain(PONYTAIL_RULES);
    expect(ctx).toContain("Etkin seviye: full");
    expect(ctx).toContain(PONYTAIL_PRIORITY_NOTE);
    expect(ponytailDisabledContext()).toBe(
      `<ponytail_mode>\n${PONYTAIL_DISABLED_NOTICE}\n</ponytail_mode>`,
    );
  });

  it("hands the rules to a new conversation once", () => {
    const first = planPonytailContext("s", undefined, true, "lite");
    expect(first).toEqual({
      context: ponytailRulesContext("lite"),
      state: "on",
      level: "lite",
    });
    recordPonytailContext("s", "p1", "on", "lite");
    expect(planPonytailContext("s", "p1", true, "lite")).toEqual({});
  });

  it("resends when the level changes in an active conversation", () => {
    recordPonytailContext("s", "p1", "on", "lite");
    expect(planPonytailContext("s", "p1", true, "lite")).toEqual({});
    const changed = planPonytailContext("s", "p1", true, "ultra");
    expect(changed).toEqual({
      context: ponytailRulesContext("ultra"),
      state: "on",
      level: "ultra",
    });
    recordPonytailContext("s", "p1", "on", "ultra");
    expect(planPonytailContext("s", "p1", true, "ultra")).toEqual({});
  });

  it("resends when the ruleset version changes or a turn is force-resent", () => {
    localStorage.setItem(
      "irgat.ponytailMode.handed",
      JSON.stringify({
        s: { provider: "p1", state: "on", level: "lite", version: "old" },
      }),
    );
    expect(planPonytailContext("s", "p1", true, "lite").state).toBe("on");
    recordPonytailContext("s", "p1", "on", "lite");
    expect(
      planPonytailContext("s", "p1", true, "lite", { force: true }).state,
    ).toBe("on");
  });

  it("sends a one-line Ponytail OFF notice once when turned off", () => {
    recordPonytailContext("s", "p1", "on", "lite");
    expect(planPonytailContext("s", "p1", false, "lite")).toEqual({
      context: ponytailDisabledContext(),
      state: "off",
    });
    recordPonytailContext("s", "p1", "off");
    expect(planPonytailContext("s", "p1", false, "lite")).toEqual({});
    expect(planPonytailContext("s", "p1", true, "lite").state).toBe("on");
  });

  it("forgets a deleted chat's choice and receipt", () => {
    savePonytailSettings({ enabled: true });
    setPonytailForChat("s", "off");
    recordPonytailContext("s", "p1", "on", "lite");
    forgetPonytailChat("s");
    expect(ponytailChatOverride("s")).toBeUndefined();
    expect(planPonytailContext("s", "p1", true, "lite").state).toBe("on");
  });

  it("includes Ponytail context in remote host standing prompt when enabled", () => {
    expect(withStandingPrompt("remote-1")).toEqual({});
    savePonytailSettings({ enabled: true, level: "full" });
    expect(withStandingPrompt("remote-1")).toEqual({
      context: ponytailRulesContext("full"),
    });
    saveStandingPrompt("Use TypeScript.");
    expect(withStandingPrompt("remote-1").context).toContain(
      "<standing_prompt>",
    );
    expect(withStandingPrompt("remote-1").context).toContain(
      ponytailRulesContext("full"),
    );
  });
});

describe("Ponytail session eligibility", () => {
  it("applies to normal project sessions and sessions started by an Irgat", () => {
    const irgat = createIrgat([]);
    updateIrgat(irgat.id, (cur) => ({ ...cur, sessionId: "irgat-main" }));
    expect(
      ponytailAppliesToSession({
        id: "proj-session-1",
        cwd: "/Users/turel/Documents/GitHub/irgatos",
      }),
    ).toBe(true);
    // Session launched by an Irgat in a project (`app-<irgatSessionId>-<req>`)
    expect(
      ponytailAppliesToSession({
        id: "app-irgat-main-req1",
        cwd: "/Users/turel/Documents/GitHub/irgatos",
      }),
    ).toBe(true);
  });

  it("skips Assistant/Irgat chats, Mail/Inbox asks, free chats, and ephemeral sessions", () => {
    const irgat = createIrgat([]);
    updateIrgat(irgat.id, (cur) => ({ ...cur, sessionId: "irgat-assistant" }));
    // Assistant / Irgat own session
    expect(
      ponytailAppliesToSession({
        id: "irgat-assistant",
        cwd: "/Users/turel/Documents/GitHub/irgatos",
      }),
    ).toBe(false);
    expect(
      ponytailAppliesToSession(
        { id: "irgat-child", cwd: "/Users/turel/Documents/GitHub/irgatos" },
        { isIrgat: true },
      ),
    ).toBe(false);
    expect(
      ponytailAppliesToSession({
        id: "irgat-transcript-session",
        cwd: "/Users/turel/Documents/GitHub/irgatos",
        irgatTranscript: { before: null, firstBlockId: null },
      }),
    ).toBe(false);
    // Inbox ask
    expect(
      ponytailAppliesToSession({
        id: "inbox-1",
        cwd: "/Users/turel/Documents/GitHub/irgatos",
        inboxAsk: { key: "pr-1" },
      }),
    ).toBe(false);
    // Mail ask
    expect(
      ponytailAppliesToSession(
        {
          id: "mail-1",
          cwd: `/Users/turel${FREE_CHAT_DIR_SUFFIX}`,
        },
        { isMail: true },
      ),
    ).toBe(false);
    // Free chat
    expect(
      ponytailAppliesToSession({
        id: "free-1",
        cwd: `/Users/turel${FREE_CHAT_DIR_SUFFIX}`,
      }),
    ).toBe(false);
    // Ephemeral session
    expect(
      ponytailAppliesToSession({
        id: "ephemeral-1",
        cwd: "/Users/turel/Documents/GitHub/irgatos",
        ephemeral: true,
      }),
    ).toBe(false);
  });
});
