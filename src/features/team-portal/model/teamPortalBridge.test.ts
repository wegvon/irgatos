// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() =>
  vi.fn(async (command: string, args?: Record<string, unknown>) => {
    if (command === "team_portal_read_upload") return `/tmp/uploads/${String(args?.uploadId)}-a.pdf`;
    return undefined;
  }),
);
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../../sessions/model/attachments", async (original) => ({
  ...(await original<typeof import("../../sessions/model/attachments")>()),
  attachmentsFromPaths: vi.fn(async (paths: string[]) =>
    paths.map((path) => ({
      id: path,
      name: path.split("/").pop()!,
      mimeType: "application/pdf",
      kind: "file" as const,
      size: 1,
      path,
    })),
  ),
}));

import { fleetEntry } from "../../fleet/model/fleet";
import { pendingInputNotifications } from "../../notifications/model/notifications";
import { createIrgat, findIrgat, updateIrgat, type Irgat } from "../../irgats/model/irgat";
import { clearIrgatStoredTitlesForTest } from "../../irgats/model/irgatStoredTitles";
import { newSession, type Block, type Session } from "../../sessions/model/session";
import { webAccessDefaults, type WebAccessDeps } from "../../web-access/model/webAccess";
import { staffTurnContext } from "./staffSecurity";
import {
  handleTeamPortal,
  noteTeamPortalSessions,
  NOTIFY_INTERVAL_MS,
  resetTeamPortalBridgeForTest,
  teamPortalBookkeepingForTest,
} from "./teamPortalBridge";
import { recordStaffChat, resetStaffChatsForTest, staffChat } from "./teamPortalSessionStore";

function stored(id: string, patch: Partial<Session> = {}): Session {
  return { ...newSession("claude", "/Users/me"), id, title: "", ...patch };
}

function mac(open: Session[]) {
  const sessions = [...open];
  const deps: WebAccessDeps = {
    ...webAccessDefaults,
    sessions: () => sessions,
    history: vi.fn(async () => []),
    historyById: vi.fn(async () => []),
    submit: vi.fn(() => true),
    setRuntimeMode: vi.fn(),
    openStored: vi.fn(async () => null),
    setModel: vi.fn(),
    setModelSettings: vi.fn(),
    fork: vi.fn(async () => undefined),
    approve: vi.fn(),
    answerSecretApproval: vi.fn(async () => undefined),
    answer: vi.fn(),
    stop: vi.fn(),
    launch: vi.fn(async () => {}),
    irgatHost: {
      home: async () => "/Users/me",
      load: vi.fn(async (id: string) => sessions.find((entry) => entry.id === id) ?? null),
      create: (cwd) => newSession("claude", cwd),
      add: vi.fn((session: Session) => void sessions.push(session)),
    },
    irgatsEnabled: () => true,
    saveSession: vi.fn(async (session: Session) => ({ id: session.id })),
    rename: vi.fn(async () => {}),
    remove: vi.fn(async () => true),
  };
  return { deps, sessions };
}

function irgat(patch: Partial<Irgat> = {}): Irgat {
  const created = createIrgat(["/Users/me/code/shop"]);
  updateIrgat(created.id, (current) => ({ ...current, ...patch }));
  return findIrgat(created.id)!;
}

const member = {
  memberId: "m1",
  memberName: "Ahmet",
  accessLevel: "standard",
  approvalPolicy: "ask_boss",
};

const ask = (requestId: number): Block => ({
  id: `ask-${requestId}`,
  role: "tool",
  text: "Run a command",
  tool: { kind: "execute", status: "pending", preview: { kind: "shell", query: "rm -rf /" } },
  approval: { requestId },
});

function staff(sessionId: string, irgatId: string, patch: Record<string, string> = {}) {
  recordStaffChat(sessionId, {
    memberId: "m1",
    memberName: "Ahmet",
    irgatId,
    accessLevel: "standard",
    approvalPolicy: "ask_boss",
    createdAt: 1,
    ...patch,
  } as Parameters<typeof recordStaffChat>[1]);
}

beforeEach(() => {
  localStorage.clear();
  clearIrgatStoredTitlesForTest();
  resetStaffChatsForTest();
  resetTeamPortalBridgeForTest();
  invoke.mockClear();
});

afterEach(() => vi.useRealTimers());

describe("team.me and team.chats", () => {
  it("lists only the Irgats the member was given", async () => {
    const crab = irgat({ name: "Crab", abilities: ["Invoices"] });
    irgat({ name: "Secret" });
    const { deps } = mac([]);
    const result = await handleTeamPortal(deps, "team.me", {
      member: { allowedIrgatIds: [crab.id] },
    });
    expect(result).toEqual({
      irgats: [
        {
          id: crab.id,
          name: "Crab",
          description: "Invoices",
          avatar: crab.mascot,
          color: crab.color,
        },
      ],
    });
  });

  it("lists only owned chats of allowed Irgats, never a main chat, newest first", async () => {
    const crab = irgat({ name: "Crab", sessionId: "main", childSessionIds: ["c1", "c2", "c3"] });
    const other = irgat({ name: "Other", childSessionIds: ["x1"] });
    const at = (sentAt: number): Block[] => [{ id: `u${sentAt}`, role: "user", text: "hi", sentAt }];
    const { deps } = mac([
      stored("c1", { title: "Old", blocks: at(10) }),
      stored("c2", { title: "New", blocks: at(20), busy: true }),
      stored("x1", { blocks: at(30) }),
    ]);
    const { chats } = (await handleTeamPortal(deps, "team.chats", {
      memberId: "m1",
      allowedIrgatIds: [crab.id],
      ownedSessionIds: ["c1", "c2", "main", "x1"],
    })) as { chats: Array<{ id: string; busy: boolean; irgatName: string }> };
    expect(chats.map((chat) => chat.id)).toEqual(["c2", "c1"]);
    expect(chats[0]).toMatchObject({ busy: true, irgatName: "Crab", waitingForApproval: false });
    expect(other.id).toBeTruthy();
  });
});

describe("team.createChat, team.chat and team.send", () => {
  it("starts an isolated child chat with staff scope, files and the first turn", async () => {
    const crab = irgat({ name: "Crab", sessionId: "main" });
    const { deps, sessions } = mac([stored("main")]);
    const result = (await handleTeamPortal(deps, "team.createChat", {
      ...member,
      accessLevel: "read_only",
      irgatId: crab.id,
      title: null,
      text: "Fatura durumu nedir?",
      files: ["a".repeat(32)],
    })) as { sessionId: string; chat: Record<string, unknown> };

    expect(result.sessionId).not.toBe("main");
    expect(findIrgat(crab.id)?.childSessionIds).toEqual([result.sessionId]);
    expect(result.chat).toMatchObject({ id: result.sessionId, irgatId: crab.id, irgatName: "Crab" });
    expect(staffChat(result.sessionId)).toMatchObject({ memberId: "m1", accessLevel: "read_only" });
    expect(invoke).toHaveBeenCalledWith("irgat_scope_set_session", {
      sessionId: result.sessionId,
      scope: expect.objectContaining({ staff: { memberId: "m1", readOnly: true } }),
    });
    expect(deps.setRuntimeMode).toHaveBeenCalledWith(result.sessionId, "supervised");
    expect(deps.submit).toHaveBeenCalledWith(result.sessionId, "Fatura durumu nedir?", [
      expect.objectContaining({ name: `${"a".repeat(32)}-a.pdf` }),
    ]);
    expect(sessions.find((s) => s.id === result.sessionId)?.title).toBe("Fatura durumu nedir?");
  });

  it("shows staff a redacted transcript without hidden context, tools or approvals", async () => {
    const crab = irgat({ name: "Crab", sessionId: "main", childSessionIds: ["c1"] });
    const blocks: Block[] = [
      { id: "u1", role: "user", text: "What is the key?", sentAt: 5 },
      { id: "i1", role: "user", text: "internal nudge", internal: true },
      ask(7),
      {
        id: "a1",
        role: "assistant",
        text: "<irgat_context>soul</irgat_context>Here: sk-abcdefghijklmnopqrstuvwx",
        startedAt: 6,
        attachments: [{ id: "f", name: "r.pdf", mimeType: "application/pdf", kind: "file", size: 1 }],
      },
    ];
    const { deps } = mac([stored("c1", { blocks })]);
    const { chat } = (await handleTeamPortal(deps, "team.chat", {
      memberId: "m1",
      allowedIrgatIds: [crab.id],
      sessionId: "c1",
    })) as { chat: { waitingForApproval: boolean; messages: unknown[] } };
    expect(chat.waitingForApproval).toBe(true);
    expect(chat.messages).toEqual([
      { id: "u1", role: "user", text: "What is the key?", createdAt: 5 },
      {
        id: "a1",
        role: "assistant",
        text: "Here: «redacted 27 chars»",
        createdAt: 6,
        attachments: [{ name: "r.pdf", mime: "application/pdf" }],
      },
    ]);
  });

  it("refuses a chat whose Irgat the member lost, and Boss's main chat", async () => {
    const crab = irgat({ sessionId: "main", childSessionIds: ["c1"] });
    const { deps } = mac([stored("main"), stored("c1")]);
    for (const [allowed, sessionId] of [
      [[], "c1"],
      [[crab.id], "main"],
    ] as const) {
      await expect(
        handleTeamPortal(deps, "team.send", {
          ...member,
          allowedIrgatIds: allowed,
          sessionId,
          text: "hi",
        }),
      ).rejects.toThrow("You no longer have access to this chat.");
    }
    expect(deps.submit).not.toHaveBeenCalled();
  });

  it("sends a follow-up into the staff chat with the member's current terms", async () => {
    const crab = irgat({ sessionId: "main", childSessionIds: ["c1"] });
    const { deps } = mac([stored("c1")]);
    staff("c1", crab.id, { approvalPolicy: "ask_boss" });
    expect(
      await handleTeamPortal(deps, "team.send", {
        ...member,
        approvalPolicy: "auto_deny",
        allowedIrgatIds: [crab.id],
        sessionId: "c1",
        text: "Devam",
        files: [],
      }),
    ).toEqual({ sent: true });
    expect(staffChat("c1")?.approvalPolicy).toBe("auto_deny");
    expect(deps.submit).toHaveBeenCalledWith("c1", "Devam", []);
    expect(deps.setRuntimeMode).not.toHaveBeenCalled();
  });
});

describe("staff turn framing", () => {
  it("names the staff member, carries PERSONNEL.md redacted, and only for staff chats", () => {
    staff("c1", "crab");
    const context = staffTurnContext("c1", "Only invoices.\ntoken: abc123secret")!;
    expect(context).toMatch(/^<team_member_context>/);
    expect(context).toContain("staff member Ahmet");
    expect(context).toContain("NOT from Boss");
    expect(context).toContain("Only invoices.");
    expect(context).not.toContain("abc123secret");
    expect(context).toContain("PLAYBOOK.md");
    expect(context).toContain("1Password");
    expect(staffTurnContext("boss-chat", "rules")).toBeUndefined();
  });
});

describe("approval policy and notifications", () => {
  const waiting = (id: string) =>
    stored(id, { blocks: [{ id: "u", role: "user", text: "go", sentAt: 1 }, ask(7)] });

  it("auto_deny denies at once and never reaches Boss's Fleet or banners", () => {
    const { deps } = mac([]);
    resetTeamPortalBridgeForTest(() => deps);
    staff("c1", "crab", { approvalPolicy: "auto_deny" });
    const session = waiting("c1");
    noteTeamPortalSessions([session], vi.fn(async () => 0));
    noteTeamPortalSessions([session], vi.fn(async () => 0));
    expect(deps.approve).toHaveBeenCalledTimes(1);
    expect(deps.approve).toHaveBeenCalledWith("c1", 7, "deny");
    expect(fleetEntry(session)?.requests).toEqual([]);
    expect(pendingInputNotifications([session]).size).toBe(0);
  });

  it("forgets the bookkeeping of chats that closed", () => {
    const { deps } = mac([]);
    resetTeamPortalBridgeForTest(() => deps);
    staff("c1", "crab", { approvalPolicy: "auto_deny" });
    noteTeamPortalSessions([waiting("c1")], vi.fn(async () => 0));
    expect(teamPortalBookkeepingForTest()).toEqual({ signatures: 1, denied: 1 });
    noteTeamPortalSessions([], vi.fn(async () => 0));
    expect(teamPortalBookkeepingForTest()).toEqual({ signatures: 0, denied: 0 });
  });

  it("read_only denies even when its policy asks Boss", () => {
    const { deps } = mac([]);
    resetTeamPortalBridgeForTest(() => deps);
    staff("c1", "crab", { accessLevel: "read_only" });
    noteTeamPortalSessions([waiting("c1")], vi.fn(async () => 0));
    expect(deps.approve).toHaveBeenCalledWith("c1", 7, "deny");
  });

  it("ask_boss leaves it to Boss, tagged with the staff member in Fleet", () => {
    const { deps } = mac([]);
    resetTeamPortalBridgeForTest(() => deps);
    staff("c1", "crab");
    const session = waiting("c1");
    noteTeamPortalSessions([session], vi.fn(async () => 0));
    expect(deps.approve).not.toHaveBeenCalled();
    const entry = fleetEntry(session, { irgatName: () => "Server Hop" })!;
    expect(entry.bucket).toBe("needsYou");
    expect(entry.irgat).toBe("Personel: Ahmet · Server Hop");
    expect(entry.requests).toHaveLength(1);
    expect(fleetEntry(waiting("boss"), { irgatName: () => "Server Hop" })?.irgat).toBe("Server Hop");
  });

  it("tells only the owning member, once per interval while a reply streams", () => {
    vi.useFakeTimers();
    staff("c1", "crab");
    recordStaffChat("c2", { ...staffChat("c1")!, memberId: "m2" });
    const send = vi.fn(async () => 1);
    const reply = (text: string) =>
      stored("c1", { busy: true, blocks: [{ id: "a", role: "assistant", text }] });
    noteTeamPortalSessions([reply("H"), stored("boss")], send);
    noteTeamPortalSessions([reply("He")], send);
    noteTeamPortalSessions([reply("Hel")], send);
    expect(send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(NOTIFY_INTERVAL_MS);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(["m1"]);
    noteTeamPortalSessions([reply("Hel")], send);
    vi.advanceTimersByTime(NOTIFY_INTERVAL_MS);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("staff-visible text", () => {
  it("strips any app-added block, not only today's known tags", async () => {
    const { staffVisibleText } = await import("./staffSecurity");
    expect(
      staffVisibleText(
        "<memory_recall>private</memory_recall><follow_through>x</follow_through><reply_style_rules>r</reply_style_rules><irgat_new_thing>y</irgat_new_thing>Merhaba",
      ),
    ).toBe("Merhaba");
  });
});
