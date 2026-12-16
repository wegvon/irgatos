import { beforeEach, describe, expect, it } from "vitest";
import { planProjectOpenRun } from "../../projects/model/projectOpenRun";
import { newSession, type Session } from "../../sessions/model/session";
import { newTab, type WorkspaceTab } from "./layout";
import {
  loadTabAutoClose,
  saveTabAutoClose,
  TAB_AUTO_CLOSE_DEFAULT,
  tabAutoCloseIdleMs,
  tabsToAutoClose,
  type TabAutoCloseInput,
} from "./tabAutoClose";

const HOUR = 60 * 60 * 1000;
const NOW = 1_000 * HOUR;
const DAY = 24 * HOUR;

/** A saved chat whose last turn ended `ageMs` ago. */
function chat(id: string, ageMs: number, cwd = "/alpha"): Session {
  return {
    ...newSession("cursor", cwd),
    id,
    blocks: [
      { id: `${id}-u`, role: "user", text: id, startedAt: NOW - ageMs },
    ],
  };
}

function tabOf(session: Session): WorkspaceTab {
  return { ...newTab(session.id), id: `tab-${session.id}` };
}

/** One tab per session; the last one is active and fresh. */
function setup(
  sessions: Session[],
  extra: Partial<TabAutoCloseInput> = {},
): TabAutoCloseInput {
  const active = chat("active", 0);
  const all = [...sessions, active];
  return {
    tabs: all.map(tabOf),
    sessions: all,
    activeTabId: "tab-active",
    visitedAt: new Map(),
    runStartedAt: NOW,
    now: NOW,
    idleMs: DAY,
    protectedSessionIds: new Set(),
    hasUnsentInput: () => false,
    ...extra,
  };
}

describe("the auto-close setting", () => {
  beforeEach(() => localStorage.clear());

  it("defaults to 24 hours and round-trips every choice", () => {
    expect(loadTabAutoClose()).toBe(TAB_AUTO_CLOSE_DEFAULT);
    expect(tabAutoCloseIdleMs(TAB_AUTO_CLOSE_DEFAULT)).toBe(DAY);
    saveTabAutoClose("7d");
    expect(loadTabAutoClose()).toBe("7d");
    saveTabAutoClose("off");
    expect(tabAutoCloseIdleMs(loadTabAutoClose())).toBeNull();
  });

  it("falls back to the default for an unknown stored value", () => {
    localStorage.setItem("irgat.tabAutoClose", "forever");
    expect(loadTabAutoClose()).toBe("24h");
  });
});

describe("tabsToAutoClose", () => {
  it("closes tabs idle past the threshold and keeps recent ones", () => {
    const input = setup([chat("old", 2 * DAY), chat("recent", HOUR)]);
    expect(tabsToAutoClose(input)).toEqual(["tab-old"]);
  });

  it("does nothing when the setting is Off, cap included", () => {
    const many = Array.from({ length: 40 }, (_, i) => chat(`c${i}`, 3 * DAY));
    expect(tabsToAutoClose(setup(many, { idleMs: null }))).toEqual([]);
  });

  it("never closes the active tab, however old", () => {
    const input = setup([]);
    const stale = { ...input.sessions[0], blocks: [] };
    expect(
      tabsToAutoClose({ ...input, sessions: [stale], now: NOW + 30 * DAY }),
    ).toEqual([]);
  });

  it("keeps an old chat the user visited recently this run", () => {
    const input = setup([chat("old", 5 * DAY)], {
      visitedAt: new Map([["tab-old", NOW - HOUR]]),
    });
    expect(tabsToAutoClose(input)).toEqual([]);
  });

  it("closes the oldest closable tabs above the cap, oldest first", () => {
    const sessions = Array.from({ length: 34 }, (_, i) =>
      chat(`c${i}`, (i + 1) * 60_000),
    );
    // 35 open with the active one: the five oldest go, though none is idle.
    expect(tabsToAutoClose(setup(sessions, { cap: 30 }))).toEqual([
      "tab-c33",
      "tab-c32",
      "tab-c31",
      "tab-c30",
      "tab-c29",
    ]);
  });

  it("stops at the cap's closable supply when the rest is protected", () => {
    const sessions = Array.from({ length: 34 }, (_, i) =>
      chat(`c${i}`, (i + 1) * 60_000),
    );
    const protectedSessionIds = new Set(
      sessions.slice(1).map((session) => session.id),
    );
    expect(
      tabsToAutoClose(setup(sessions, { cap: 30, protectedSessionIds })),
    ).toEqual(["tab-c0"]);
  });

  it("keeps a tab with files or terminals open", () => {
    const input = setup([chat("files", 3 * DAY), chat("term", 3 * DAY)]);
    const file = { id: "f", path: "/alpha/a.ts", cwd: "/alpha" };
    input.tabs[0] = {
      ...input.tabs[0],
      editorPanes: [{ id: "e", files: [file], activeFileId: "f" }],
    };
    input.tabs[1] = {
      ...input.tabs[1],
      terminalPanes: [{ id: "t", files: [file], activeFileId: "f" }],
    };
    expect(tabsToAutoClose(input)).toEqual([]);
  });

  const old = () => chat("s", 3 * DAY);
  const protections: [string, (session: Session) => Session][] = [
    ["busy", (s) => ({ ...s, busy: true })],
    [
      "waiting on an approval",
      (s) => ({
        ...s,
        blocks: [
          ...s.blocks,
          { id: "a", role: "tool", text: "", approval: { requestId: 1 } },
        ],
      }),
    ],
    [
      "asking a question",
      (s) => ({ ...s, pendingQuestion: { requestId: 1, questions: [] } }),
    ],
    [
      "holding queued messages",
      (s) => ({
        ...s,
        queuedMessages: [{ id: "q", text: "next" } as never],
      }),
    ],
    ["holding a paused queue", (s) => ({ ...s, queueStatus: "paused" })],
    ["held at a usage limit", (s) => ({ ...s, usageLimit: {} as never })],
    [
      "holding a saved draft turn",
      (s) => ({
        ...s,
        blocks: [
          ...s.blocks,
          { id: "d", role: "user", text: "later", draft: true },
        ],
      }),
    ],
    ["not saved anywhere", (s) => ({ ...s, ephemeral: true })],
    [
      "waiting on a deploy approval",
      (s) => ({
        ...s,
        deployRequests: [{ status: "pending_approval" } as never],
      }),
    ],
    [
      "showing a linked work item update",
      (s) => ({ ...s, linkedWorkItemUpdateCard: {} as never }),
    ],
    [
      "waiting on background tasks",
      (s) => ({ ...s, backgroundTasks: ["build"] }),
    ],
  ];
  for (const [name, mark] of protections) {
    it(`keeps a tab whose chat is ${name}`, () => {
      const input = setup([mark(old())]);
      expect(tabsToAutoClose(input)).toEqual([]);
    });
  }

  it("keeps a tab with unsent composer input", () => {
    const input = setup([old()], { hasUnsentInput: (id) => id === "s" });
    expect(tabsToAutoClose(input)).toEqual([]);
  });

  it("keeps tabs for protected sessions: unread, opening, orchestration leads", () => {
    const input = setup([old()], { protectedSessionIds: new Set(["s"]) });
    expect(tabsToAutoClose(input)).toEqual([]);
  });

  it("still closes a tab whose deploy request is already answered", () => {
    const input = setup([
      { ...old(), deployRequests: [{ status: "succeeded" } as never] },
    ]);
    expect(tabsToAutoClose(input)).not.toEqual([]);
  });

  it("keeps a tab whose pane has no session loaded yet", () => {
    const input = setup([old()]);
    expect(
      tabsToAutoClose({ ...input, sessions: input.sessions.slice(1) }),
    ).toEqual([]);
  });

  it("keeps a split tab when only one of its chats is protected", () => {
    const a = chat("a", 3 * DAY);
    const b = { ...chat("b", 3 * DAY), busy: true };
    const input = setup([a, b]);
    const split: WorkspaceTab = {
      ...input.tabs[0],
      layout: {
        type: "split",
        id: "split",
        dir: "right",
        sizes: [0.5, 0.5],
        children: [
          { type: "leaf", id: "a" },
          { type: "leaf", id: "b" },
        ],
      },
    };
    expect(
      tabsToAutoClose({ ...input, tabs: [split, input.tabs[2]] }),
    ).toEqual([]);
  });

  describe("a restored remote chat whose transcript has not arrived", () => {
    const REMOTE = "remote://env/home/me/repo";
    const remote = (id: string): Session => ({
      ...newSession("claude", REMOTE),
      id,
    });

    it("is kept at launch", () => {
      expect(tabsToAutoClose(setup([remote("r")]))).toEqual([]);
    });

    it("closes once the idle time has passed since launch without a visit", () => {
      const input = setup([remote("r")]);
      expect(
        tabsToAutoClose({ ...input, now: NOW + DAY - HOUR }),
      ).toEqual([]);
      expect(tabsToAutoClose({ ...input, now: NOW + DAY + HOUR })).toEqual([
        "tab-r",
      ]);
    });

    it("is closed by the cap when it is among the oldest", () => {
      // 31 open: 29 chats active after launch, one remote, one active.
      const fresh = Array.from({ length: 29 }, (_, i) =>
        chat(`c${i}`, -(i + 1) * 60_000),
      );
      const input = setup([remote("r"), ...fresh], {
        now: NOW + 2 * HOUR,
        cap: 30,
      });
      expect(tabsToAutoClose(input)).toEqual(["tab-r"]);
    });

    it("uses its real activity once the transcript loads", () => {
      const loaded = { ...chat("r", 3 * DAY, REMOTE) };
      expect(tabsToAutoClose(setup([loaded]))).toEqual(["tab-r"]);
    });
  });

  it("still closes a restored blank local tab at launch", () => {
    const blank = { ...newSession("cursor", "/alpha"), id: "blank" };
    expect(tabsToAutoClose(setup([blank]))).toEqual(["tab-blank"]);
  });

  it("leaves a project with no tabs openable as a fresh tab", () => {
    const beta = chat("beta", 3 * DAY, "/beta");
    const input = setup([beta]);
    const closing = new Set(tabsToAutoClose(input));
    expect(closing).toEqual(new Set(["tab-beta"]));
    const tabs = input.tabs.filter((tab) => !closing.has(tab.id));
    const [step] = planProjectOpenRun({
      memory: new Map([["/beta", "beta"]]),
      tabs,
      sessions: input.sessions.filter((s) => s.id !== "beta"),
      activeTabId: input.activeTabId,
      paths: ["/beta"],
    });
    expect(step.action).toBe("create");
  });
});
