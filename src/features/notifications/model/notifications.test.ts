import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadNotificationsEnabled,
  NOTIFICATIONS_DEFAULT,
  notificationText,
  pendingInputNotifications,
  saveNotificationsEnabled,
  sessionNotificationProject,
  shouldNotify,
} from "./notifications";
import { createIrgat, saveIrgatSessionId } from "../../irgats/model/irgat";
import { formatClock } from "./decisionUrgency";
import { newSession, type Session } from "../../sessions/model/session";
import { TEXT_QUESTION_ID } from "../../sessions/model/interactiveQuestion";

const KEY = "irgat.notifications";

describe("pendingInputNotifications", () => {
  it("detects a second approval without an intervening idle render", () => {
    const session = chat({
      blocks: [
        { id: "p1", role: "tool", text: "first", approval: { requestId: 1 } },
      ],
    });
    const before = pendingInputNotifications([session]);
    const next = {
      ...session,
      blocks: [
        ...session.blocks,
        {
          id: "p2",
          role: "tool" as const,
          text: "second",
          approval: { requestId: 2 },
        },
      ],
    };
    const after = pendingInputNotifications([next]);
    expect([...after.keys()].filter((key) => !before.has(key))).toHaveLength(1);
    // An ordinary transcript update must not repeat either notification.
    expect([
      ...pendingInputNotifications([{ ...next, title: "changed" }]).keys(),
    ]).toEqual([...after.keys()]);
    const resolved = {
      ...next,
      blocks: next.blocks.map((block) => ({
        ...block,
        approval: { ...block.approval!, decided: "allow" as const },
      })),
    };
    expect(pendingInputNotifications([resolved]).size).toBe(0);
  });

  it("keeps questions and approvals in different sessions distinct", () => {
    const first = chat({
      blocks: [
        { id: "p1", role: "tool", text: "approve", approval: { requestId: 1 } },
      ],
      pendingQuestion: { requestId: 1, questions: [] },
    });
    const second = { ...first, id: "other" };
    expect(pendingInputNotifications([first, second]).size).toBe(4);
    expect(
      [
        ...pendingInputNotifications([
          { ...first, pendingQuestion: { requestId: 2, questions: [] } },
        ]).keys(),
      ].filter((key) => !pendingInputNotifications([first]).has(key)),
    ).toHaveLength(1);
  });
});

function chat(patch: Partial<Session> = {}): Session {
  const session = newSession("claude", "/tmp/a");
  session.title = "claude · Fix the sidebar";
  session.blocks = [{ id: "u1", role: "user", text: "hello" }];
  return { ...session, ...patch, blocks: patch.blocks ?? session.blocks };
}

describe("notifications setting", () => {
  beforeEach(mockLocalStorage);
  afterEach(() => localStorage.removeItem(KEY));

  it("is on until the user switches it off", () => {
    expect(NOTIFICATIONS_DEFAULT).toBe(true);
    expect(loadNotificationsEnabled()).toBe(true);
  });

  it("round-trips", () => {
    saveNotificationsEnabled(true);
    expect(loadNotificationsEnabled()).toBe(true);
    saveNotificationsEnabled(false);
    expect(loadNotificationsEnabled()).toBe(false);
  });
});

describe("sessionNotificationProject", () => {
  beforeEach(() => {
    mockLocalStorage();
    vi.stubGlobal("window", new EventTarget());
  });
  afterEach(() => vi.unstubAllGlobals());

  it("files an Irgat chat in the home folder under its Irgat", () => {
    const irgat = createIrgat();
    const session = newSession("claude", "/Users/me");
    saveIrgatSessionId(irgat.id, session.id);
    expect(sessionNotificationProject(session)?.id).toBe(`irgat:${irgat.id}`);
  });

  it("keeps project sessions on their project", () => {
    expect(sessionNotificationProject(chat())?.id).toBe("local:/tmp/a");
  });

  it("names the folder, not an Inbox owner/repo, in a banner title", () => {
    localStorage.setItem(
      "irgat.notificationProjects.v2",
      JSON.stringify([
        {
          id: "local:/tmp/a",
          name: "hardbeat920/monocode",
          detail: "/tmp/a",
          kind: "repository",
          paths: ["/tmp/a"],
        },
      ]),
    );
    expect(notificationText(chat(), "finished").title).toBe("a");
  });
});

describe("shouldNotify", () => {
  it("stays quiet while the session is on screen in a focused window", () => {
    expect(
      shouldNotify({
        enabled: true,
        permission: "granted",
        windowFocused: true,
        sessionVisible: true,
      }),
    ).toBe(false);
  });

  it("fires for a session that is not on screen even when focused", () => {
    expect(
      shouldNotify({
        enabled: true,
        permission: "granted",
        windowFocused: true,
        sessionVisible: false,
      }),
    ).toBe(true);
  });

  it("respects the toggle and the OS decision", () => {
    expect(
      shouldNotify({
        enabled: false,
        permission: "granted",
        windowFocused: false,
        sessionVisible: true,
      }),
    ).toBe(false);
    expect(
      shouldNotify({
        enabled: true,
        permission: "denied",
        windowFocused: false,
        sessionVisible: true,
      }),
    ).toBe(false);
    expect(
      shouldNotify({
        enabled: true,
        permission: "unsupported",
        windowFocused: false,
        sessionVisible: true,
      }),
    ).toBe(false);
  });

  it("fires when unfocused and allowed, or still undecided", () => {
    expect(
      shouldNotify({
        enabled: true,
        permission: "granted",
        windowFocused: false,
        sessionVisible: true,
      }),
    ).toBe(true);
    expect(
      shouldNotify({
        enabled: true,
        permission: "prompt",
        windowFocused: false,
        sessionVisible: true,
      }),
    ).toBe(true);
  });
});

describe("notificationText", () => {
  it("leads with the project, then the session title, then the reply", () => {
    const session = chat({
      blocks: [
        { id: "u1", role: "user", text: "hello" },
        {
          id: "a1",
          role: "assistant",
          text: "\n\nDone. Sidebar\nfixed.\n\nDetails below.",
        },
      ],
    });
    expect(notificationText(session, "finished")).toEqual({
      title: "a",
      subtitle: "Fix the sidebar",
      body: "Done. Sidebar fixed.",
    });
  });

  it("falls back to a generic body without a reply", () => {
    expect(notificationText(chat(), "finished").body).toBe(
      "Claude Code finished",
    );
  });

  it("clips long bodies", () => {
    const session = chat({
      blocks: [{ id: "a1", role: "assistant", text: "x".repeat(400) }],
    });
    const body = notificationText(session, "finished").body;
    expect(body.length).toBe(200);
    expect(body.endsWith("…")).toBe(true);
  });

  it("names the pending approval", () => {
    const session = chat({
      blocks: [
        {
          id: "p1",
          role: "approval",
          text: "Run npm test",
          tool: { title: "Run npm test" },
          approval: { requestId: 1 },
        },
      ],
    });
    expect(notificationText(session, { kind: "approval", requestId: 1 })).toEqual({
      title: "a › Fix the sidebar",
      subtitle: "Waiting for your answer",
      body: "Approve: Run npm test",
    });
  });

  it("names the worktree a decision runs in", () => {
    const session = chat({
      worktreeCwd: "/tmp/a-worktrees/login",
      branch: "fix/login",
      blocks: [
        { id: "p1", role: "tool", text: "Run it", approval: { requestId: 1 } },
      ],
    });
    expect(
      notificationText(session, { kind: "approval", requestId: 1 }).title,
    ).toBe("a (login) › Fix the sidebar");
  });

  it("keeps a finished turn's title to the project and its body to plain words", () => {
    const session = chat({
      worktreeCwd: "/tmp/a-worktrees/scope",
      branch: "irgat/irgat-isolation-scope-faz2",
      blocks: [
        {
          id: "a1",
          role: "assistant",
          text: "<criteria_check>\n- [met] x\n</criteria_check>\n\n## Summary\n\nCommitted `b30cc884` on **`irgat/scope`**, see [PR](https://x.y/2).",
        },
      ],
    });
    expect(notificationText(session, "finished")).toEqual({
      title: "a",
      subtitle: "Fix the sidebar",
      body: "Committed b30cc884 on irgat/scope, see PR.",
    });
  });

  it("says the turn finished when the reply is only code", () => {
    const session = chat({
      blocks: [{ id: "a1", role: "assistant", text: "```\nnpm test\n```" }],
    });
    expect(notificationText(session, "finished").body).toBe(
      "Finished — open to view details",
    );
  });

  it("marks a timed question optional and gives its deadline", () => {
    const now = new Date(2026, 9, 28, 14, 0).getTime();
    const session = chat({
      pendingQuestion: {
        requestId: 3,
        autoResolveAt: now + 4 * 60_000,
        questions: [
          {
            id: "q",
            prompt: "Keep the old API?",
            multiSelect: false,
            allowCustom: false,
            options: [],
          },
        ],
      },
    });
    const text = notificationText(
      session,
      { kind: "question", requestId: 3 },
      now,
    );
    // The clock is the user's locale, so build the expected text the same way.
    expect(text.subtitle).toBe(
      `Optional — continues without an answer at ${formatClock(now + 4 * 60_000)} (in 4 min)`,
    );
    expect(text.body).toBe("Keep the old API?");
  });

  it("names the requested question", () => {
    const session = chat({
      pendingQuestion: {
        requestId: 2,
        questions: [
          {
            id: "q",
            prompt: "Which database?",
            multiSelect: false,
            allowCustom: false,
            options: [],
          },
        ],
      },
    });
    expect(notificationText(session, { kind: "question", requestId: 2 })).toEqual({
      title: "a › Fix the sidebar",
      subtitle: "Waiting for your answer",
      body: "Which database?",
    });
  });
});

function mockLocalStorage() {
  const data = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        data.set(key, value);
      },
      removeItem: (key: string) => {
        data.delete(key);
      },
    },
  });
}

describe("a numbered question in the last reply", () => {
  const session = chat({
    blocks: [
      { id: "u1", role: "user", text: "hello" },
      { id: "r1", role: "assistant", text: "Which database?\n1. SQLite (Recommended)\n2. Postgres" },
    ],
  });

  it("adds no second banner to the finished one", () => {
    expect(pendingInputNotifications([session]).size).toBe(0);
  });

  it("names it when asked about", () => {
    expect(
      notificationText(session, { kind: "question", requestId: TEXT_QUESTION_ID }).body,
    ).toBe("Which database?");
  });
});
