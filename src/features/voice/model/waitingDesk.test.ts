// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../notifications/model/notifications", () => ({
  retireDecisionNotification: vi.fn(),
}));

import { newSession, type Block, type Session } from "../../sessions/model/session";
import {
  deskActive,
  deskApprove,
  deskCommand,
  deskIntro,
  deskItems,
  isDeskCommand,
  noteAsked,
  registerDesk,
  resetDeskForTest,
  startDeskTriage,
  waitingOnUserContext,
} from "./waitingDesk";

function waiting(id: string, requestId: number): Session {
  const ask: Block = {
    id: `ask-${requestId}`,
    role: "tool",
    text: "Run a command",
    tool: { kind: "execute", status: "pending", title: "npm test" },
    approval: { requestId },
  };
  return { ...newSession("claude", "/p/app"), id, title: id, blocks: [ask] };
}

afterEach(() => {
  resetDeskForTest();
  localStorage.clear();
});

describe("isDeskCommand", () => {
  it("hears the ways the user asks what is waiting", () => {
    for (const text of [
      "Bekleyen ne var?",
      "bekleyenler neler",
      "Beni bekleyen bir şey var mı",
      "neler bekliyor",
      "What's waiting for me?",
    ])
      expect(isDeskCommand(text), text).toBe(true);
    for (const text of ["Bekleyen işleri bitir ve raporu yaz lütfen, sonra testleri de çalıştır ve bana söyle", "evet", "testleri çalıştır"])
      expect(isDeskCommand(text), text).toBe(false);
  });
});

describe("a round", () => {
  it("asks each waiting request once, then says nothing is left", () => {
    const approve = vi.fn();
    const sessions = [waiting("a", 1), waiting("b", 2)];
    registerDesk({ sessions: () => sessions, approve, reply: vi.fn(), name: (s) => s.title });

    expect(startDeskTriage("tr")).toBeNull();
    expect(deskActive()).toBe(true);
    const [first, second] = deskItems();
    expect(deskIntro("tr", 2)).toBe("Seni bekleyen 2 şey var. İlki:");
    noteAsked(first!.key);
    expect(deskIntro("tr", 1)).toBe("");

    expect(deskApprove(first!, "allow", "tr")).toBeNull();
    expect(approve).toHaveBeenCalledWith("a", 1, "allow");
    expect(deskItems().map((item) => item.key)).toEqual([second!.key]);
    expect(deskApprove(second!, "deny", "tr")).toMatch(/kalmadı/);
    expect(deskActive()).toBe(false);
  });

  it("says so when nothing waits, and 'sonra' snoozes and moves on", () => {
    registerDesk({ sessions: () => [], approve: vi.fn(), reply: vi.fn(), name: () => "" });
    expect(startDeskTriage("tr")).toMatch(/bekleyen bir şey yok/);
    expect(deskActive()).toBe(false);

    const sessions = [waiting("a", 1), waiting("b", 2)];
    registerDesk({ sessions: () => sessions, approve: vi.fn(), reply: vi.fn(), name: (s) => s.title });
    startDeskTriage("tr");
    const [first] = deskItems();
    expect(deskCommand("sonra bakarım", first!, "tr")).toMatch(/erteledim/);
    expect(deskItems().map((item) => item.session.id)).toEqual(["b"]);
    expect(deskCommand("yeter", deskItems()[0]!, "tr")).toMatch(/kalanlar/);
    expect(deskActive()).toBe(false);
    // The snoozed one stays out of the next round.
    startDeskTriage("tr");
    expect(deskItems().map((item) => item.session.id)).toEqual(["b"]);
  });
});

describe("what already waits on the user", () => {
  it("names other agents' open asks, never the asking chat's own", () => {
    const sessions = [waiting("Penduses", 1), waiting("Nöbetçi", 2)];
    registerDesk({ sessions: () => sessions, approve: vi.fn(), reply: vi.fn(), name: (s) => s.title });
    const note = waitingOnUserContext("Nöbetçi");
    expect(note).toContain("<already_waiting_on_user>");
    expect(note).toContain("- Penduses wants approval to");
    expect(note).not.toContain("- Nöbetçi");
    expect(waitingOnUserContext("x", Date.now())).toContain("Nöbetçi");
    registerDesk({ sessions: () => [], approve: vi.fn(), reply: vi.fn(), name: () => "" });
    expect(waitingOnUserContext("x")).toBe("");
  });

  it("names only what a specialist's filter lets through", () => {
    const sessions = [waiting("Penduses", 1), waiting("Ripefy", 2)];
    registerDesk({ sessions: () => sessions, approve: vi.fn(), reply: vi.fn(), name: (s) => s.title });
    const note = waitingOnUserContext("x", Date.now(), (s) => s.id === "Penduses");
    expect(note).toContain("- Penduses");
    expect(note).not.toContain("Ripefy");
    expect(waitingOnUserContext("x", Date.now(), () => false)).toBe("");
  });
});
