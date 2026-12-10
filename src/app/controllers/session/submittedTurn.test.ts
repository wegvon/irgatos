import { describe, expect, it } from "vitest";
import {
  newSession,
  type Session,
} from "../../../features/sessions/model/session";
import { committedTurnSession, type SubmittedTurn } from "./submittedTurn";

function turn(overrides: Partial<SubmittedTurn> = {}): SubmittedTurn {
  return {
    isFirstTurn: true,
    titleSeed: "Fix the login",
    createDraftWorktree: false,
    rawCommand: false,
    intent: "default",
    live: true,
    visibleText: "fix the login",
    visible: [],
    cards: {},
    pendingSwitch: null,
    ...overrides,
  };
}

const session = (): Session => ({ ...newSession("claude", "/repo"), id: "s" });

describe("committedTurnSession", () => {
  it("shows the user's message, titles a first turn and starts streaming", () => {
    const next = committedTurnSession(session(), turn());
    expect(next.title).toBe("Fix the login");
    expect(next.busy).toBe(true);
    expect(next.blocks.at(-1)).toMatchObject({
      role: "user",
      text: "fix the login",
    });
  });

  it("keeps an unconnected harness idle and says why", () => {
    const next = committedTurnSession(session(), turn({ live: false }));
    expect(next.busy).toBe(false);
    expect(next.blocks.map((block) => block.role)).toEqual(["user", "system"]);
    expect(next.blocks[1]).toMatchObject({ notice: "error" });
  });

  it("drops the submitted draft and dequeues the sent queued message", () => {
    const draft = { id: "d", role: "user" as const, text: "draft", draft: true };
    const start: Session = {
      ...session(),
      blocks: [draft],
      queuedMessages: [{ id: "q1", text: "queued", attachments: [] }],
    };
    const next = committedTurnSession(
      start,
      turn({
        draftBlock: draft,
        isFirstTurn: false,
        options: { queuedMessageId: "q1" },
      }),
    );
    expect(next.blocks.some((block) => block.id === "d")).toBe(false);
    expect(next.queuedMessages ?? []).toHaveLength(0);
  });
});
