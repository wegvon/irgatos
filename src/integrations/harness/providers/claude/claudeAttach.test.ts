import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessEvent } from "../../core/types";

const sent: string[] = [];
let onLine: ((line: string) => void) | undefined;
let onExit: ((code: number | null) => void) | undefined;
/** What the kept process printed while no app was reading. */
let backlog: Record<string, unknown>[] = [];
/** What the previous app had written to it during the turn. */
let inputs: string[] = [];
const spawnChild = vi.fn(async () => undefined);

vi.mock("../../core/child", () => ({
  resolveClaudeBinary: async () => ({ path: "/fake/claude" }),
  spawnChild,
  killChild: async () => undefined,
  unwatchChild: () => undefined,
  watchChild: (
    _id: string,
    line: (l: string) => void,
    exit: (code: number | null) => void,
  ) => {
    onLine = line;
    onExit = exit;
  },
  // Like the desktop: the backlog starts arriving before this resolves.
  reattachChild: async () => {
    for (const rec of backlog) onLine!(JSON.stringify(rec));
    return { pid: 42, inputs };
  },
  writeChild: vi.fn(async (_id: string, line: string) => {
    sent.push(line);
  }),
}));

const { attachClaudeTurn, answeredControlRequests, __claudeTestReset } =
  await import("./claude");

function emit(rec: Record<string, unknown>) {
  onLine!(JSON.stringify(rec));
}

function attach(sessionId = "kept") {
  const events: HarnessEvent[] = [];
  const turn = attachClaudeTurn({
    sessionId,
    cwd: "/repo",
    model: "claude:claude-sonnet-5",
    modelSettings: {},
    runtimeMode: "supervised",
    onEvent: (event) => events.push(event),
  });
  return { events, turn };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const permission = (id: string, tool: string) => ({
  type: "control_request",
  request_id: id,
  request: {
    subtype: "can_use_tool",
    tool_name: tool,
    tool_use_id: `use_${id}`,
    input: { command: "ls" },
  },
});

const text = (value: string) => ({
  type: "stream_event",
  session_id: "sess_1",
  event: {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: value },
  },
});

beforeEach(() => {
  sent.length = 0;
  backlog = [];
  inputs = [];
  spawnChild.mockClear();
  __claudeTestReset?.();
});

describe("taking over a Claude turn after a restart", () => {
  it("replays what the turn said, then follows it live to its end", async () => {
    backlog = [{ type: "system", subtype: "init", session_id: "sess_1" }, text("Hello ")];
    const { events, turn } = attach();
    await settle();
    emit(text("world"));
    emit({ type: "result", subtype: "success", session_id: "sess_1" });
    await turn;
    const said = events
      .filter((event) => event.type === "message.delta")
      .map((event) => (event as { text: string }).text)
      .join("");
    expect(said).toBe("Hello world");
    // Nothing is started or initialized again: the process is already there.
    expect(spawnChild).not.toHaveBeenCalled();
    expect(sent.some((line) => line.includes('"initialize"'))).toBe(false);
  });

  it("does not ask again what the previous app already answered", async () => {
    backlog = [permission("old", "Bash"), permission("open", "Edit")];
    inputs = [
      JSON.stringify({
        type: "control_response",
        response: { subtype: "success", request_id: "old", response: {} },
      }),
    ];
    const { events, turn } = attach();
    await settle();
    const asked = events.filter((event) => event.type === "approval.requested");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ callId: "use_open" });
    emit({ type: "result", subtype: "success", session_id: "sess_1" });
    await turn;
  });

  it("ends at once when the turn finished while the app was away", async () => {
    backlog = [text("Done."), { type: "result", subtype: "success", session_id: "sess_1" }];
    const { events, turn } = attach();
    await turn;
    expect(events.some((event) => event.type === "message.delta")).toBe(true);
  });

  it("fails the turn when the agent ended before finishing it", async () => {
    backlog = [text("Half")];
    const { events, turn } = attach();
    await settle();
    onExit!(1);
    await expect(turn).rejects.toThrow("Claude Code exited");
    expect(events.some((event) => event.type === "session.ended")).toBe(true);
  });
});

describe("answeredControlRequests", () => {
  it("reads the ids of the control responses written to Claude", () => {
    expect(
      answeredControlRequests([
        JSON.stringify({ type: "user", message: {} }),
        JSON.stringify({
          type: "control_response",
          response: { subtype: "success", request_id: "a", response: {} },
        }),
        "not json",
      ]),
    ).toEqual(new Set(["a"]));
  });
});
