// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { newSession, type Session } from "../../sessions/model/session";
import { buildShift, lastUserMessageAt, noteWaiting, sessionTurns, spanText, toolName } from "./shift";

const hour = 60 * 60_000;
const now = 10 * 24 * hour;

function session(id: string, blocks: Session["blocks"], extra: Partial<Session> = {}): Session {
  return { ...newSession("claude", "/p/app"), id, title: id, blocks, ...extra };
}

describe("shift", () => {
  it("cuts a session into turns that know when they asked, failed and what they used", () => {
    const turns = sessionTurns(
      session("a", [
        { id: "1", role: "user", text: "go", startedAt: now - 5 * hour, durationMs: hour },
        { id: "2", role: "tool", text: "x", tool: { kind: "execute", status: "completed", title: "app kanban.list" } },
        { id: "3", role: "tool", text: "x", tool: { kind: "execute", status: "completed", title: "npm test" }, approval: { requestId: 1, decided: "allow" } },
        { id: "4", role: "user", text: "again", startedAt: now - 2 * hour },
        { id: "5", role: "system", text: "Something broke", notice: "error" },
      ]),
      now,
    );
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({ start: now - 5 * hour, end: now - 4 * hour, asked: 1, failed: false });
    expect(turns[0].tools.map((use) => use.tool)).toEqual(["Irgatos app: kanban", "Commands"]);
    expect(turns[1]).toMatchObject({ failed: true, running: false });
  });

  it("names MCP servers and Codex tools by their server", () => {
    expect(toolName({ id: "a", role: "tool", text: "", tool: { title: "mcp__claude_ai_Gmail__search_threads" } })).toBe("Gmail");
    expect(toolName({ id: "a", role: "tool", text: "", tool: { kind: "other", title: "notion:search" } })).toBe("Notion");
    expect(toolName({ id: "a", role: "tool", text: "", tool: { title: "AskUserQuestion" } })).toBeNull();
  });

  it("groups by lane, puts the waiting first and counts what finished on its own", () => {
    const quiet = session("quiet", [{ id: "1", role: "user", text: "go", startedAt: now - 3 * hour, durationMs: hour }]);
    const busy = session("busy", [{ id: "1", role: "user", text: "go", startedAt: now - hour }], { busy: true });
    const old = session("old", [{ id: "1", role: "user", text: "go", startedAt: now - 30 * hour, durationMs: hour }]);
    const shift = buildShift([quiet, busy, old], {
      from: now - 12 * hour,
      to: now,
      laneOf: (s) => ({ key: s.id, name: s.id }),
      waiting: [{ sessionId: "busy", since: now - 20 * 60_000 }],
    });
    expect(shift.lanes.map((lane) => lane.name)).toEqual(["busy", "quiet"]);
    expect(shift.turns).toBe(2);
    expect(shift.onOwn).toBe(1);
    expect(shift.oldestWaitingSince).toBe(now - 20 * 60_000);
    expect(shift.costUsd).toBeNull();
    expect(shift.lanes[0].running).toBe(true);
  });

  it("finds when the user last wrote, skipping the app's and other Irgats' turns", () => {
    const s = session("a", [
      { id: "1", role: "user", text: "me", startedAt: now - 5 * hour },
      { id: "2", role: "user", text: "habit", startedAt: now - hour, internal: true },
    ]);
    expect(lastUserMessageAt([s])).toBe(now - 5 * hour);
  });

  it("remembers when a request was first seen and forgets answered ones", () => {
    localStorage?.clear?.();
    expect(noteWaiting(["a"], 100)).toEqual({ a: 100 });
    expect(noteWaiting(["a", "b"], 200)).toEqual({ a: 100, b: 200 });
    expect(noteWaiting(["b"], 300)).toEqual({ b: 200 });
    expect(spanText(4 * hour + 3 * 60_000)).toBe("4h 03m");
  });
});
