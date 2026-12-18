import { beforeEach, describe, expect, it } from "vitest";
import type { Block } from "../../sessions/model/session";
import { createIrgat, irgatLook } from "./irgat";
import { irgatContext } from "./irgatFiles";
import { ruleDecision } from "./irgatRules";
import {
  addTeamRule,
  loadTeamRules,
  removeTeamRule,
  saveNewIrgatDefaults,
  saveSharedPreapproved,
  saveTeamRules,
  teamRulesForTurn,
  teamRulesHash,
  updateTeamRule,
} from "./teamRules";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    clear: () => map.clear(),
  };
}

describe("teamRules", () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, "window", {
      value: {
        dispatchEvent: () => true,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      },
      configurable: true,
    });
    Object.defineProperty(globalThis, "localStorage", {
      value: memoryStorage(),
      configurable: true,
    });
    saveTeamRules({ rules: [], preapproved: [], newIrgatDefaults: {} });
  });

  it("adds, toggles, edits, and deletes shared rules and injects <team_rules> into every Irgat", () => {
    const afterAdd = addTeamRule("Always share files via irgat-share.");
    expect(afterAdd.rules).toHaveLength(1);
    const id = afterAdd.rules[0].id;
    expect(teamRulesForTurn()).toBe("- Always share files via irgat-share.");
    const hashBefore = teamRulesHash();
    expect(hashBefore).not.toBe("");

    const irgat = createIrgat();
    const prompt = irgatContext(
      irgatLook(irgat),
      { soul: "Be helpful.", memory: "", topics: [] },
      { soul: true, memory: true, state: false },
    );
    expect(prompt).toContain("<team_rules>");
    expect(prompt).toContain("- Always share files via irgat-share.");

    updateTeamRule(id, { text: "Always upload files via irgat-share." });
    expect(teamRulesHash()).not.toBe(hashBefore);
    expect(teamRulesForTurn()).toBe("- Always upload files via irgat-share.");

    updateTeamRule(id, { enabled: false });
    expect(teamRulesForTurn()).toBe("");

    removeTeamRule(id);
    expect(loadTeamRules().rules).toHaveLength(0);
  });

  it("pre-approves shared commands across every Irgat without bypassing safety guards", () => {
    saveSharedPreapproved(["irgat-share"]);
    const shareStep = {
      id: "b1",
      role: "assistant",
      text: "",
      tool: { kind: "execute", title: "irgat-share /tmp/LOA.pdf" },
    } as Block;
    // Even an Irgat with no per-Irgat rules auto-approves shared commands.
    expect(ruleDecision(undefined, shareStep)).toBe("allow");
    // Explicit handoff still wins.
    expect(ruleDecision({ execute: "handoff" }, shareStep)).toBe("handoff");
    // Unlisted commands still ask.
    const otherStep = {
      id: "b2",
      role: "assistant",
      text: "",
      tool: { kind: "execute", title: "rm -rf /tmp/foo" },
    } as Block;
    expect(ruleDecision(undefined, otherStep)).toBe("ask");
  });

  it("applies newIrgatDefaults automatically when creating a new Irgat", () => {
    saveNewIrgatDefaults({
      defaultPermission: "allow",
      allowTools: true,
      allowFeed: true,
      allowReminders: true,
    });
    const created = createIrgat();
    expect(created.rules).toEqual({
      execute: "allow",
      edit: "allow",
      read: "allow",
      other: "allow",
    });
    expect(created.allowTools).toBe(true);
    expect(created.allowFeed).toBe(true);
    expect(created.allowReminders).toBe(true);
  });
});
