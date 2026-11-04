// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../notifications/model/notifications", () => ({
  retireDecisionNotification: vi.fn(),
}));

import { newSession, type Block, type Session } from "../../sessions/model/session";
import { loadDecisionDeferrals } from "../../notifications/model/decisionDeferrals";
import { buildFleet, countNeedsYou, fleetEntry } from "./fleet";
import { snoozeChoices, snoozeEntry, snoozeUntilText, unsnoozeEntry } from "./fleetSnooze";

const NOW = Date.UTC(2026, 10, 4, 12, 0);

function waiting(requestId: number, patch: Partial<Session> = {}): Session {
  const ask: Block = {
    id: `ask-${requestId}`,
    role: "tool",
    text: "Run a command",
    tool: { kind: "execute", status: "pending", preview: { kind: "shell", query: "npm test" } },
    approval: { requestId },
  };
  const sent: Block = { id: "u", role: "user", text: "Go", startedAt: NOW - 1000, durationMs: 1 };
  return { ...newSession("claude", "/p/app"), title: "Tests", blocks: [sent, ask], ...patch };
}

beforeEach(() => {
  localStorage.clear();
});

describe("Fleet snooze", () => {
  it("moves a waiting session out of Needs you until its reminder", () => {
    const session = waiting(4);
    const entry = fleetEntry(session, { now: NOW })!;
    snoozeEntry(entry, NOW + 60 * 60_000, NOW);
    const deferrals = loadDecisionDeferrals();

    const snoozed = fleetEntry(session, { now: NOW, deferrals })!;
    expect(snoozed.bucket).toBe("needsYou");
    expect(snoozed.snoozed).toEqual({ until: NOW + 60 * 60_000 });
    const fleet = buildFleet([session], { now: NOW, deferrals });
    expect(fleet.needsYouCount).toBe(0);
    expect(countNeedsYou([session], deferrals, NOW)).toBe(0);

    // The reminder came: it waits on the user again.
    expect(fleetEntry(session, { now: NOW + 61 * 60_000, deferrals })!.snoozed).toBeUndefined();
    expect(countNeedsYou([session], deferrals, NOW + 61 * 60_000)).toBe(1);
  });

  it("comes back at once when the agent asks something new", () => {
    const session = waiting(4);
    snoozeEntry(fleetEntry(session, { now: NOW })!, null, NOW);
    const more = waiting(5, {
      blocks: [...session.blocks, { ...session.blocks[1]!, id: "ask-5", approval: { requestId: 5 } }],
    });
    const entry = fleetEntry(more, { now: NOW, deferrals: loadDecisionDeferrals() })!;
    expect(entry.snoozed).toBeUndefined();
  });

  it("Bring back clears the snooze", () => {
    const session = waiting(4);
    const entry = fleetEntry(session, { now: NOW })!;
    snoozeEntry(entry, null, NOW);
    expect(fleetEntry(session, { now: NOW, deferrals: loadDecisionDeferrals() })!.snoozed).toEqual({
      until: null,
    });
    unsnoozeEntry(entry);
    expect(fleetEntry(session, { now: NOW, deferrals: loadDecisionDeferrals() })!.snoozed).toBeUndefined();
  });

  it("offers no reminder after a timed question's deadline", () => {
    const entry = {
      requests: [
        {
          kind: "question" as const,
          requestId: 1,
          prompt: { requestId: 1, questions: [], autoResolveAt: NOW + 30 * 60_000 },
        },
      ],
    };
    const ids = snoozeChoices(entry, NOW).map((choice) => choice.id);
    expect(ids).toEqual(["remind-0", "manual"]);
    expect(snoozeChoices({ requests: [] }, NOW).map((choice) => choice.id)).toContain("tomorrow");
  });

  it("says when it comes back", () => {
    expect(snoozeUntilText(null, NOW)).toBe("Until you bring it back");
    expect(snoozeUntilText(NOW + 60_000, NOW)).toMatch(/^Back at /);
  });
});
