import { describe, expect, it } from "vitest";
import {
  REVIEW_WINDOW_MS,
  buildFleet,
  countNeedsYou,
  fleetActivity,
  fleetEntry,
  fleetRequests,
  fleetSecretRequests,
  filterFleet,
  hiddenFromFleet,
  waitsInGroupRoom,
} from "./fleet";
import { newSession, type Block, type Session } from "../../sessions/model/session";
import type { UserQuestionPrompt } from "../../sessions/model/userQuestion";
import { TEXT_QUESTION_ID } from "../../sessions/model/interactiveQuestion";

const NOW = 10 * REVIEW_WINDOW_MS;

function chat(cwd: string, patch: Partial<Session> = {}): Session {
  return { ...newSession("claude", cwd), title: "Fix the login form", ...patch };
}

function sent(at: number, text = "Do the thing"): Block {
  return { id: `u-${at}`, role: "user", text, startedAt: at, durationMs: 1_000 };
}

function edit(path: string): Block {
  return {
    id: `edit-${path}`,
    role: "tool",
    text: `Edit ${path}`,
    tool: { kind: "edit", status: "completed", preview: { kind: "write", path } },
  };
}

function shellApproval(
  requestId: number,
  command: string,
  askedAt?: number,
): Block {
  return {
    id: `ask-${requestId}`,
    role: "tool",
    text: "Run a command",
    tool: {
      kind: "execute",
      status: "pending",
      preview: { kind: "shell", query: command },
    },
    approval: { requestId, ...(askedAt ? { askedAt } : {}) },
  };
}

const question: UserQuestionPrompt = {
  requestId: 9,
  title: "Pick a database",
  questions: [
    {
      id: "db",
      prompt: "Which database should the cache use?",
      multiSelect: false,
      allowCustom: true,
      options: [
        { id: "redis", label: "Redis" },
        { id: "sqlite", label: "SQLite" },
      ],
    },
  ],
};

describe("fleetRequests with a question in the last reply", () => {
  it("lists it until the user replies", () => {
    const asked: Block = { id: "r1", role: "assistant", text: "Which database?\n1. SQLite (Recommended)\n2. Postgres" };
    const session = chat("/repo", { blocks: [sent(1_000), asked] });
    expect(fleetRequests(session)).toEqual([
      expect.objectContaining({ kind: "question", requestId: TEXT_QUESTION_ID }),
    ]);
    expect(fleetRequests({ ...session, blocks: [...session.blocks, sent(2_000)] })).toEqual([]);
    expect(fleetRequests({ ...session, busy: true })).toEqual([]);
  });
});

describe("fleetRequests", () => {
  it("lists undecided approvals with their exact command, then the open question", () => {
    const session = chat("/repo/a", {
      blocks: [
        sent(NOW),
        { ...shellApproval(1, "rm -rf build"), approval: { requestId: 1, decided: "allow" } },
        shellApproval(2, "npm publish --tag next"),
      ],
      pendingQuestion: question,
    });
    const requests = fleetRequests(session);
    expect(requests.map((request) => [request.kind, request.requestId])).toEqual([
      ["approval", 2],
      ["question", 9],
    ]);
    expect(requests[0]).toMatchObject({ detail: "npm publish --tag next" });
  });

  it("asks nothing of a session whose worktree was deleted", () => {
    const session = chat("/repo/a", {
      worktreeRemoved: true,
      blocks: [sent(NOW), shellApproval(1, "ls")],
    });
    expect(fleetRequests(session)).toEqual([]);
  });

  it("truncates a very long command", () => {
    const session = chat("/repo/a", {
      blocks: [sent(NOW), shellApproval(1, "x".repeat(1_000))],
    });
    const [request] = fleetRequests(session);
    expect(request.kind === "approval" && request.detail?.length).toBe(400);
  });
});

describe("fleetEntry", () => {
  it("puts a waiting session in Needs you even while its turn is busy", () => {
    const entry = fleetEntry(
      chat("/repo/a", { busy: true, blocks: [sent(NOW), shellApproval(1, "ls")] }),
      { now: NOW },
    );
    expect(entry?.bucket).toBe("needsYou");
  });

  it("reports what a running session is doing", () => {
    const session = chat("/repo/a", {
      busy: true,
      blocks: [
        sent(NOW),
        {
          id: "t",
          role: "tool",
          text: "Run tests",
          tool: { kind: "execute", status: "in_progress", preview: { kind: "shell", query: "npm test" } },
        },
      ],
    });
    const entry = fleetEntry(session, { now: NOW });
    expect(entry?.bucket).toBe("running");
    expect(entry?.activity).toBe(fleetActivity(session));
    expect(entry?.activity).not.toBe("Working");
  });

  it("offers a recently finished turn with edits for review, and lets it go idle later", () => {
    const session = chat("/repo/a", {
      blocks: [sent(NOW - 60_000), edit("/repo/a/src/login.ts")],
    });
    const recent = fleetEntry(session, { now: NOW });
    expect(recent?.bucket).toBe("review");
    expect(recent?.editedPaths).toEqual(["/repo/a/src/login.ts"]);
    expect(fleetEntry(session, { now: NOW + REVIEW_WINDOW_MS })?.bucket).toBe("idle");
    expect(
      fleetEntry(session, {
        now: NOW + REVIEW_WINDOW_MS,
        unseenFinishedIds: new Set([session.id]),
      }),
    ).toMatchObject({ bucket: "review", unseen: true });
  });

  it("counts saved artifacts as something to review", () => {
    const session = chat("/repo/a", {
      blocks: [
        sent(NOW - 1_000),
        {
          id: "reply",
          role: "assistant",
          text: "Saved the report.",
          artifactCards: [{ id: "a1" } as never],
        },
      ],
    });
    expect(fleetEntry(session, { now: NOW })).toMatchObject({
      bucket: "review",
      artifacts: 1,
    });
  });

  it("keeps a finished turn without changes idle", () => {
    const session = chat("/repo/a", {
      blocks: [sent(NOW - 1_000), { id: "r", role: "assistant", text: "Done." }],
    });
    expect(fleetEntry(session, { now: NOW })?.bucket).toBe("idle");
  });

  it("offers an unread reply without changes for review, chats included", () => {
    const reply = { id: "r", role: "assistant", text: "Hello!" } as const;
    const project = chat("/repo/a", { id: "p", blocks: [sent(1, "hello"), reply] });
    const freeChat = chat("/Users/me/.irgatos/scratch", {
      id: "c",
      blocks: [sent(1, "hello"), reply],
    });
    const fleet = buildFleet([project, freeChat], {
      now: NOW,
      unseenFinishedIds: new Set(["p", "c"]),
    });
    expect(fleet.review.map((entry) => entry.sessionId).sort()).toEqual(["c", "p"]);
    expect(fleet.review.find((entry) => entry.sessionId === "c")).toMatchObject({ chat: true, projectLabel: "Chat" });
    expect(fleet.idle).toEqual([]);
    expect(fleetEntry(project, { now: NOW })?.bucket).toBe("idle");
  });

  it("lists a session that stopped mid-turn as Interrupted, not Idle", () => {
    const session = chat("/repo/a", {
      blocks: [sent(NOW - 1_000), { id: "r", role: "assistant", text: "Half" }],
    });
    expect(
      fleetEntry(session, { now: NOW, interruptedIds: new Set([session.id]) })
        ?.bucket,
    ).toBe("interrupted");
    expect(
      fleetEntry(
        { ...session, busy: true },
        { now: NOW, interruptedIds: new Set([session.id]) },
      )?.bucket,
    ).toBe("running");
  });

  it("skips blank tabs, Inbox asks, hidden habit runs, and quiet workers", () => {
    expect(fleetEntry(chat("/repo/a"))).toBeNull();
    expect(fleetEntry(chat("/repo/a", { ephemeral: true, busy: true }))).toBeNull();
    expect(
      fleetEntry(chat("/repo/a", { inboxAsk: {} as never, blocks: [sent(NOW)] })),
    ).toBeNull();
    const worker = chat("/repo/a", { orchestrationLeadId: "lead", busy: true, blocks: [sent(NOW)] });
    expect(fleetEntry(worker)).toBeNull();
    expect(
      fleetEntry({ ...worker, blocks: [sent(NOW), shellApproval(3, "ls")] }),
    ).toMatchObject({ bucket: "needsYou", leadId: "lead" });
  });

  it("labels worktree sessions and Irgat chats", () => {
    const entry = fleetEntry(
      chat("/repo/a", {
        worktreeCwd: "/repo/a-wt/feature",
        branch: "feature",
        blocks: [sent(NOW)],
      }),
      { now: NOW, irgatName: () => "Ada" },
    );
    expect(entry).toMatchObject({
      worktree: true,
      workCwd: "/repo/a-wt/feature",
      branch: "feature",
      irgat: "Ada",
      projectLabel: "Ada",
    });
  });

  it("lists project-free chats under Chat, without a branch", () => {
    const entry = fleetEntry(
      chat("/Users/me/.irgatos/scratch", {
        branch: "main",
        busy: true,
        blocks: [sent(NOW)],
      }),
      { now: NOW, projectLabel: () => "scratch" },
    );
    expect(entry).toMatchObject({
      chat: true,
      projectLabel: "Chat",
      bucket: "running",
    });
    expect(entry?.branch).toBeUndefined();
    expect(
      fleetEntry(chat("/repo/a", { blocks: [sent(NOW)] }), { now: NOW })?.chat,
    ).toBeUndefined();
  });
});

describe("buildFleet", () => {
  it("groups every project's sessions and orders each bucket", () => {
    const oldAsk = chat("/repo/a", { id: "old-ask", blocks: [sent(NOW - 5_000), shellApproval(1, "ls")] });
    const newAsk = chat("/repo/b", { id: "new-ask", blocks: [sent(NOW - 1_000)], pendingQuestion: question });
    const seenReview = chat("/repo/a", { id: "seen", blocks: [sent(NOW - 1_000), edit("/repo/a/x.ts")] });
    const unseenReview = chat("/repo/b", { id: "unseen", blocks: [sent(NOW - 9_000), edit("/repo/b/y.ts")] });
    const running = chat("/repo/c", { id: "running", busy: true, blocks: [sent(NOW)] });
    const idle = chat("/repo/c", { id: "idle", blocks: [sent(1)] });
    const fleet = buildFleet(
      [newAsk, oldAsk, seenReview, unseenReview, running, idle, running],
      { now: NOW, unseenFinishedIds: new Set(["unseen"]) },
    );
    expect(fleet.needsYou.map((entry) => entry.sessionId)).toEqual(["old-ask", "new-ask"]);
    expect(fleet.review.map((entry) => entry.sessionId)).toEqual(["unseen", "seen"]);
    expect(fleet.running.map((entry) => entry.sessionId)).toEqual(["running"]);
    expect(fleet.idle.map((entry) => entry.sessionId)).toEqual(["idle"]);
    expect(fleet.needsYouCount).toBe(2);
    expect(fleet.total).toBe(6);
    expect(countNeedsYou([newAsk, oldAsk, seenReview, running])).toBe(2);
  });

  it("orders waiting sessions by how long the request has waited", () => {
    // The long turn asked last, so the short turn's older request comes first.
    const longTurn = chat("/repo/a", {
      id: "long-turn",
      blocks: [sent(NOW - 60_000), shellApproval(1, "ls", NOW - 1_000)],
    });
    const shortTurn = chat("/repo/b", {
      id: "short-turn",
      blocks: [sent(NOW - 2_000), shellApproval(2, "ls", NOW - 30_000)],
    });
    const fleet = buildFleet([longTurn, shortTurn], { now: NOW });
    expect(fleet.needsYou.map((entry) => entry.sessionId)).toEqual([
      "short-turn",
      "long-turn",
    ]);
  });

  it("filters rows by title, project, command, and question text", () => {
    const fleet = buildFleet(
      [
        chat("/repo/api", { id: "a", title: "Ship billing", blocks: [sent(NOW), shellApproval(1, "stripe login")] }),
        chat("/repo/web", { id: "b", title: "Tidy CSS", blocks: [sent(NOW)], pendingQuestion: question }),
        chat("/repo/web", { id: "c", title: "Write docs", busy: true, blocks: [sent(NOW)] }),
      ],
      { now: NOW },
    );
    const ids = (query: string) => {
      const filtered = filterFleet(fleet, query);
      return [...filtered.needsYou, ...filtered.review, ...filtered.running, ...filtered.idle].map(
        (entry) => entry.sessionId,
      );
    };
    expect(ids("stripe")).toEqual(["a"]);
    expect(ids("CACHE use")).toEqual(["b"]);
    expect(ids("web")).toEqual(["b", "c"]);
    expect(ids("  ")).toEqual(["a", "b", "c"]);
    expect(filterFleet(fleet, "stripe")).toMatchObject({ total: 1, needsYouCount: 2 });
  });
});

describe("group seats waiting on the user", () => {
  it("count in Needs you while a habit's hidden run does not", async () => {
    const { markGroupSeat, unmarkGroupSeat } = await import(
      "../../irgats/model/irgatGroupSeats"
    );
    const ask: Block = {
      id: "ask",
      role: "tool",
      text: "Run a command",
      tool: { kind: "execute", status: "pending", preview: { kind: "shell", query: "df -h" } },
      approval: { requestId: 7 },
    };
    const seat: Session = { ...newSession("claude", "/w"), id: "seat-1", ephemeral: true, blocks: [ask] };
    const habit: Session = { ...newSession("claude", "/w"), id: "habit-1", ephemeral: true, blocks: [ask] };
    markGroupSeat("seat-1", { groupId: "g", irgatId: "i" });
    try {
      expect(waitsInGroupRoom(seat)).toBe(true);
      expect(waitsInGroupRoom(habit)).toBe(false);
      expect(hiddenFromFleet(seat)).toBe(false);
      expect(hiddenFromFleet({ ...seat, blocks: [] })).toBe(true);
      expect(countNeedsYou([seat, habit])).toBe(1);
    } finally {
      unmarkGroupSeat("seat-1");
    }
    expect(countNeedsYou([seat, habit])).toBe(0);
  });
});

describe("vault cards in Fleet", () => {
  const approval = (id: string, secretId: string, target: string): Block => ({
    id,
    role: "system",
    text: "Approval asked",
    secretApproval: {
      requestId: id,
      sessionId: "s",
      secretId,
      name: "GH_TOKEN",
      label: "GitHub",
      kind: "key",
      action: "secrets.http",
      method: "GET",
      target,
      state: "pending",
    },
  });
  const request: Block = {
    id: "req-1",
    role: "system",
    text: "Secret requested",
    secretRequest: {
      requestId: "q1",
      sessionId: "s",
      name: "STRIPE_KEY",
      label: "Stripe",
      description: "",
      hosts: ["api.stripe.com"],
      allowIn: ["header"],
      once: false,
      state: "pending",
    },
  };

  it("lists open approvals and requests of the latest turn as Needs you", () => {
    const session = chat("/p", {
      blocks: [sent(NOW - 1_000), approval("a1", "v1", "old"), approval("a2", "v1", "new"), request],
    });
    const secrets = fleetSecretRequests(session);
    expect(secrets.map((item) => item.kind)).toEqual(["secretApproval", "secretRequest"]);
    expect(secrets[0]).toMatchObject({ blockId: "a2" });
    const entry = fleetEntry(session, { now: NOW })!;
    expect(entry.bucket).toBe("needsYou");
    expect(entry.secrets).toHaveLength(2);
    expect(countNeedsYou([session], undefined, NOW)).toBe(1);
  });

  it("drops cards the user moved past or answered", () => {
    const answered: Block = { ...approval("a3", "v2", "x"), secretApproval: { ...approval("a3", "v2", "x").secretApproval!, state: "once" } };
    const session = chat("/p", { blocks: [approval("a1", "v1", "old"), sent(NOW - 1_000), answered] });
    expect(fleetSecretRequests(session)).toEqual([]);
    expect(fleetEntry(session, { now: NOW })?.bucket).not.toBe("needsYou");
  });

  it("keeps a group seat waiting on a vault card in view", async () => {
    const { markGroupSeat, unmarkGroupSeat } = await import(
      "../../irgats/model/irgatGroupSeats"
    );
    const seat = chat("/p", { id: "seat-2", ephemeral: true, blocks: [request] });
    markGroupSeat("seat-2", { groupId: "g", irgatId: "i" });
    try {
      expect(waitsInGroupRoom(seat)).toBe(true);
      expect(hiddenFromFleet(seat)).toBe(false);
    } finally {
      unmarkGroupSeat("seat-2");
    }
  });
});
