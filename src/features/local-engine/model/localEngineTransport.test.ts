import { describe, expect, it, vi } from "vitest";
import type {
  CommandReceipt,
  HostCommand,
  HostSession,
} from "../../connections/model/protocol";
import type { Block, Session } from "../../sessions/model/session";
import { INTERRUPT_MESSAGE } from "../../sessions/model/inFlight";
import type {
  LocalEngineClient,
  LocalEngineEventHandlers,
} from "./localEngine";
import {
  foldLocalEngineUpdates,
  LocalEngineTransport,
  mergeLocalEngineTurn,
  prepareLocalEngineResume,
  type LocalEngineTurn,
  type LocalEngineUpdate,
} from "./localEngineTransport";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

type Stream = {
  sessionId: string;
  afterRev?: number;
  handlers: LocalEngineEventHandlers;
  closed: boolean;
};

/** An in-memory engine with one session, driven by the test. */
function fakeEngine() {
  const sessions = new Map<string, HostSession>();
  const commands: HostCommand[] = [];
  const streams: Stream[] = [];
  let created = 0;
  const receipt = (
    command: HostCommand,
    value: HostSession,
  ): CommandReceipt => ({
    commandId: command.commandId,
    sessionId: value.session.id,
    revision: value.revision,
  });
  const write = (id: string, change: (value: HostSession) => HostSession) => {
    const value = change(sessions.get(id)!);
    const next = { ...value, revision: value.revision + 1 };
    sessions.set(id, next);
    for (const stream of streams)
      if (!stream.closed && stream.sessionId === id)
        stream.handlers.onEvent("session", {
          type: "session",
          sessionId: id,
          rev: next.revision,
          sync: { kind: "snapshot", value: next },
        });
    return next;
  };
  const client: LocalEngineClient = {
    request: vi.fn(async (method: string, params?: unknown) => {
      if (method === "projects.open") return { id: "project-1" };
      if (method === "sessions.sync") {
        const value = sessions.get((params as { sessionId: string }).sessionId);
        if (!value)
          throw new Error(
            "Local engine rejected the request: Session not found on this machine",
          );
        return { kind: "snapshot", value };
      }
      if (method === "commands.dispatch") {
        const command = params as HostCommand;
        commands.push(command);
        if (command.type === "create") {
          const id = `host-${++created}`;
          const value: HostSession = {
            projectId: command.projectId,
            revision: 1,
            status: "idle",
            updatedAt: 0,
            session: {
              id,
              cwd: command.worktreeCwd ?? "/repo",
              harness: command.harness,
              model: command.model,
              runtimeMode: command.runtimeMode,
              modelSettings: command.modelSettings ?? {},
              title: "New remote session",
              ...(command.resumeProviderSessionId
                ? { providerSessionId: command.resumeProviderSessionId }
                : {}),
              blocks: [],
            } as unknown as Session,
          };
          sessions.set(id, value);
          return receipt(command, value);
        }
        if (command.type === "send")
          return receipt(
            command,
            write(command.sessionId, (value) => ({
              ...value,
              status: "running",
              runId: "run-1",
              session: {
                ...value.session,
                blocks: [
                  ...value.session.blocks,
                  { id: command.commandId, role: "user", text: command.text },
                ],
              },
            })),
          );
        if (command.type === "configure")
          return receipt(
            command,
            write(command.sessionId, (value) => ({
              ...value,
              session: { ...value.session, model: command.model },
            })),
          );
        return receipt(command, sessions.get(command.sessionId)!);
      }
      throw new Error(`Unexpected ${method}`);
    }) as LocalEngineClient["request"],
    openEvents: vi.fn(async (sessionId, afterRev, handlers) => {
      const stream: Stream = { sessionId, afterRev, handlers, closed: false };
      streams.push(stream);
      handlers.onEvent("ready", { sessionId, rev: afterRev });
      return () => {
        stream.closed = true;
      };
    }),
  };
  return { client, sessions, commands, streams, write };
}

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

const local = (blocks: Block[] = []): Session =>
  ({
    id: "chat-1",
    cwd: "/repo",
    harness: "claude",
    model: "claude:test",
    runtimeMode: "supervised",
    title: "Chat",
    blocks,
  }) as unknown as Session;

function turn(
  updates: LocalEngineUpdate[],
  overrides: Partial<LocalEngineTurn> = {},
): LocalEngineTurn {
  return {
    sessionId: "chat-1",
    projectCwd: "/repo",
    cwd: "/repo",
    harness: "claude",
    model: "claude:test",
    runtimeMode: "supervised",
    text: "Fix the bug",
    onUpdate: (update) => updates.push(update),
    ...overrides,
  };
}

const assistant = (id: string, text: string): Block => ({
  id,
  role: "assistant",
  text,
});

describe("LocalEngineTransport", () => {
  it("starts a turn, streams it, answers its approval and reconnects a dropped stream", async () => {
    const engine = fakeEngine();
    const transport = new LocalEngineTransport(engine.client, memoryStorage(), {
      initialMs: 1,
      maxMs: 5,
    });
    const updates: LocalEngineUpdate[] = [];
    const events: unknown[] = [];
    const running = transport.runTurn(
      turn(updates, {
        providerSessionId: "claude-thread-1",
        onEvent: (event) => events.push(event),
      }),
    );
    await vi.waitFor(() => expect(transport.owns("chat-1")).toBe(true));
    await vi.waitFor(() =>
      expect(engine.commands.map((command) => command.type)).toEqual([
        "create",
        "send",
      ]),
    );
    // The desktop chat's provider conversation continues on the engine.
    expect(engine.commands[0]).toMatchObject({
      type: "create",
      projectId: "project-1",
      harness: "claude",
      resumeProviderSessionId: "claude-thread-1",
    });
    expect(engine.commands[0]).not.toHaveProperty("worktreeCwd");
    // Listening started before the send, from the session's revision then.
    expect(engine.streams[0].afterRev).toBe(1);

    engine.write("host-1", (value) => ({
      ...value,
      session: {
        ...value.session,
        providerSessionId: "claude-thread-1b",
        blocks: [
          ...value.session.blocks,
          assistant("a1", "Looking"),
          {
            id: "ap1",
            role: "tool",
            text: "",
            approval: { requestId: 7, title: "Run tests" },
          } as unknown as Block,
        ],
      },
    }));
    await vi.waitFor(() =>
      expect(updates.at(-1)?.blocks.map((b) => b.id)).toEqual(["a1", "ap1"]),
    );
    // The user's own message stays the desktop's.
    expect(updates.at(-1)?.blocks.some((block) => block.role === "user")).toBe(
      false,
    );
    expect(events).toContainEqual({
      type: "session.providerBound",
      providerSessionId: "claude-thread-1b",
    });

    expect(transport.approve("chat-1", 7, "allow")).toBe(true);
    await vi.waitFor(() =>
      expect(engine.commands.at(-1)).toMatchObject({
        type: "approve",
        sessionId: "host-1",
        runId: "run-1",
        requestId: 7,
        decision: "allow",
      }),
    );
    expect(transport.approve("other-chat", 7, "allow")).toBe(false);

    // The stream drops (window sleep, engine restart): it reopens from the
    // last revision it delivered and nothing is lost.
    const dropped = engine.streams[0];
    dropped.closed = true;
    dropped.handlers.onEnd("The host closed the event stream");
    await vi.waitFor(() => expect(engine.streams).toHaveLength(2));
    expect(engine.streams[1].afterRev).toBe(
      engine.sessions.get("host-1")!.revision,
    );

    engine.write("host-1", (value) => ({
      ...value,
      status: "idle",
      session: {
        ...value.session,
        blocks: [...value.session.blocks, assistant("a2", "Done")],
      },
    }));
    await running;
    expect(transport.owns("chat-1")).toBe(false);
    expect(engine.streams[1].closed).toBe(true);

    const merged = mergeLocalEngineTurn(
      local([{ id: "u1", role: "user", text: "Fix the bug" }]),
      updates.at(-1)!,
    );
    expect(merged.blocks.map((block) => block.id)).toEqual([
      "u1",
      "a1",
      "ap1",
      "a2",
    ]);
  });

  it("reuses the chat's engine session, reconfigures it, and starts over when the window moved the conversation on", async () => {
    const engine = fakeEngine();
    const storage = memoryStorage();
    const transport = new LocalEngineTransport(engine.client, storage, {
      initialMs: 1,
      maxMs: 5,
    });
    const finish = async (promise: Promise<void>, id: string) => {
      await vi.waitFor(() =>
        expect(engine.sessions.get(id)?.status).toBe("running"),
      );
      engine.write(id, (value) => ({
        ...value,
        status: "idle",
        session: { ...value.session, providerSessionId: "thread-A" },
      }));
      await promise;
    };
    await finish(transport.runTurn(turn([])), "host-1");
    await finish(
      transport.runTurn(
        turn([], { model: "claude:other", providerSessionId: "thread-A" }),
      ),
      "host-1",
    );
    expect(engine.commands.map((command) => command.type)).toEqual([
      "create",
      "send",
      "configure",
      "send",
    ]);
    // A turn in the window since then changed the provider conversation.
    await finish(
      transport.runTurn(
        turn([], { model: "claude:other", providerSessionId: "thread-B" }),
      ),
      "host-2",
    );
    expect(engine.commands.at(-2)).toMatchObject({
      type: "create",
      resumeProviderSessionId: "thread-B",
    });
    expect(transport.binding("chat-1")?.hostSessionId).toBe("host-2");
    // A worktree turn gets its own engine session in that checkout.
    await finish(
      transport.runTurn(
        turn([], {
          cwd: "/repo/.worktrees/x",
          model: "claude:other",
          providerSessionId: "thread-A",
        }),
      ),
      "host-3",
    );
    expect(engine.commands.at(-2)).toMatchObject({
      type: "create",
      worktreeCwd: "/repo/.worktrees/x",
    });
  });

  it("reports a failed turn once, as the turn's error, in the shape the host settles it", async () => {
    const engine = fakeEngine();
    const transport = new LocalEngineTransport(engine.client, memoryStorage(), {
      initialMs: 1,
      maxMs: 5,
    });
    const updates: LocalEngineUpdate[] = [];
    const running = transport.runTurn(turn(updates));
    await vi.waitFor(() =>
      expect(engine.sessions.get("host-1")?.status).toBe("running"),
    );
    // HostEngine.settled: idle, with the error appended as a system block.
    engine.write("host-1", (value) => ({
      ...value,
      status: "idle",
      session: {
        ...value.session,
        blocks: [
          ...value.session.blocks,
          assistant("a1", "Partial"),
          { id: "n1", role: "system", text: "Claude needs you to sign in" },
        ],
      },
    }));
    await expect(running).rejects.toThrow("Claude needs you to sign in");
    expect(updates.at(-1)?.blocks.map((block) => block.id)).toEqual(["a1"]);

    // A host stopping mid-turn settles it as interrupted.
    const second = transport.runTurn(turn([]));
    await vi.waitFor(() =>
      expect(engine.sessions.get("host-1")?.status).toBe("running"),
    );
    engine.write("host-1", (value) => ({ ...value, status: "interrupted" }));
    await expect(second).rejects.toThrow("interrupted");
  });

  it("returns the reply text and hands folders and large files over by path", async () => {
    const engine = fakeEngine();
    const transport = new LocalEngineTransport(engine.client, memoryStorage(), {
      initialMs: 1,
      maxMs: 5,
    });
    const running = transport.runTurn(
      turn([], {
        attachments: [
          {
            id: "f1",
            name: "src",
            mimeType: "inode/directory",
            kind: "file",
            size: 0,
            path: "/repo/src",
          },
          {
            id: "f2",
            name: "big.bin",
            mimeType: "application/octet-stream",
            kind: "file",
            size: 50 * 1024 * 1024,
            path: "/repo/big.bin",
          },
        ] as never,
      }),
    );
    await vi.waitFor(() =>
      expect(engine.sessions.get("host-1")?.status).toBe("running"),
    );
    const send = engine.commands.find((command) => command.type === "send") as {
      text: string;
      attachments?: unknown[];
    };
    expect(send.attachments).toBeUndefined();
    expect(send.text).toContain("Fix the bug");
    expect(send.text).toContain('"/repo/src"');
    expect(send.text).toContain('"/repo/big.bin"');
    engine.write("host-1", (value) => ({
      ...value,
      status: "idle",
      session: {
        ...value.session,
        blocks: [...value.session.blocks, assistant("a1", "All fixed.")],
      },
    }));
    await expect(running).resolves.toEqual({ text: "All fixed." });
    // The window adapter takes the chat back bound to the moved conversation.
    expect(transport.handBack("chat-1")).toBe(true);
    expect(transport.handBack("chat-1")).toBe(false);
  });

  it("ends a turn at once when the engine is turned off", async () => {
    const engine = fakeEngine();
    const transport = new LocalEngineTransport(engine.client, memoryStorage(), {
      initialMs: 1,
      maxMs: 5,
    });
    const running = transport.runTurn(turn([]));
    await vi.waitFor(() =>
      expect(engine.sessions.get("host-1")?.status).toBe("running"),
    );
    engine.streams[0].handlers.onEnd("The local engine was turned off");
    await expect(running).rejects.toThrow("turned off");
    expect(transport.owns("chat-1")).toBe(false);
  });

  it("stops a deleted chat's engine turn even when another window started it", async () => {
    const engine = fakeEngine();
    const storage = memoryStorage();
    const first = new LocalEngineTransport(engine.client, storage, {
      initialMs: 1,
      maxMs: 5,
    });
    first.runTurn(turn([])).catch(() => undefined);
    await vi.waitFor(() =>
      expect(engine.sessions.get("host-1")?.status).toBe("running"),
    );
    const other = new LocalEngineTransport(engine.client, storage, {
      initialMs: 1,
      maxMs: 5,
    });
    const stopping = other.stopHosted("chat-1");
    await vi.waitFor(() =>
      expect(engine.commands.at(-1)).toMatchObject({
        type: "cancel",
        sessionId: "host-1",
        runId: "run-1",
      }),
    );
    engine.write("host-1", (value) => ({ ...value, status: "idle" }));
    await stopping;
    await expect(other.stopHosted("never-ran")).resolves.toBeUndefined();
  });

  it("stops a turn even while the engine cannot be reached", async () => {
    const engine = fakeEngine();
    const transport = new LocalEngineTransport(engine.client, memoryStorage(), {
      initialMs: 1,
      maxMs: 5,
    });
    const running = transport.runTurn(turn([]));
    await vi.waitFor(() =>
      expect(engine.sessions.get("host-1")?.status).toBe("running"),
    );
    await vi.waitFor(() => expect(transport.cancel("chat-1")).toBe(true));
    await expect(running).rejects.toThrow("Stopped");
    expect(engine.commands.at(-1)).toMatchObject({
      type: "cancel",
      runId: "run-1",
    });
    expect(transport.cancel("chat-1")).toBe(false);
  });

  it("follows a turn the engine kept running after its window closed", async () => {
    const engine = fakeEngine();
    const storage = memoryStorage();
    const first = new LocalEngineTransport(engine.client, storage, {
      initialMs: 1,
      maxMs: 5,
    });
    first.runTurn(turn([])).catch(() => undefined);
    await vi.waitFor(() =>
      expect(engine.sessions.get("host-1")?.status).toBe("running"),
    );
    engine.write("host-1", (value) => ({
      ...value,
      session: {
        ...value.session,
        blocks: [...value.session.blocks, assistant("a1", "Working")],
      },
    }));
    // The window closes: its transport and streams go away, the turn does not.
    for (const stream of engine.streams) stream.closed = true;

    const reopened = new LocalEngineTransport(engine.client, storage, {
      initialMs: 1,
      maxMs: 5,
    });
    const updates: LocalEngineUpdate[] = [];
    let attached = false;
    const chat = local([{ id: "u1", role: "user", text: "Fix the bug" }]);
    const following = reopened.resume(chat, {
      onAttached: () => (attached = true),
      onUpdate: (update) => updates.push(update),
    });
    await vi.waitFor(() => expect(attached).toBe(true));
    expect(updates[0].blocks.map((block) => block.id)).toEqual(["a1"]);
    engine.write("host-1", (value) => ({
      ...value,
      status: "idle",
      session: {
        ...value.session,
        blocks: [...value.session.blocks, assistant("a2", "Done")],
      },
    }));
    await expect(following).resolves.toBe(true);
    expect(updates.at(-1)?.blocks.map((block) => block.id)).toEqual([
      "a1",
      "a2",
    ]);
    // A chat it never ran has nothing to pick up.
    await expect(
      reopened.resume({ ...chat, id: "chat-2" }, { onUpdate: () => {} }),
    ).resolves.toBe(false);
  });

  it("shows the rest of a reply the engine finished while the window was closed", async () => {
    const engine = fakeEngine();
    const storage = memoryStorage();
    const first = new LocalEngineTransport(engine.client, storage, {
      initialMs: 1,
      maxMs: 5,
    });
    const running = first.runTurn(turn([]));
    running.catch(() => undefined);
    await vi.waitFor(() =>
      expect(engine.sessions.get("host-1")?.status).toBe("running"),
    );
    engine.write("host-1", (value) => ({
      ...value,
      session: {
        ...value.session,
        blocks: [...value.session.blocks, assistant("a1", "Working")],
      },
    }));
    for (const stream of engine.streams) stream.closed = true;
    engine.write("host-1", (value) => ({
      ...value,
      status: "idle",
      session: {
        ...value.session,
        blocks: [...value.session.blocks, assistant("a2", "Fixed and tested")],
      },
    }));
    const interrupted = local([
      { id: "u1", role: "user", text: "Fix the bug" },
      assistant("a1", "Working"),
      { id: "note", role: "system", text: INTERRUPT_MESSAGE },
    ]);
    const reopened = new LocalEngineTransport(engine.client, storage, {
      initialMs: 1,
      maxMs: 5,
    });
    const updates: LocalEngineUpdate[] = [];
    await expect(
      reopened.resume(interrupted, { onUpdate: (u) => updates.push(u) }),
    ).resolves.toBe(true);
    const merged = mergeLocalEngineTurn(
      prepareLocalEngineResume(interrupted),
      updates.at(-1)!,
    );
    expect(merged.blocks.map((block) => block.id)).toEqual(["u1", "a1", "a2"]);
    // Not when the chat moved on in the window, nor without the note.
    const movedOn = local([
      { id: "u1", role: "user", text: "Fix the bug" },
      assistant("a1", "Working"),
      { id: "u2", role: "user", text: "Something else" },
      assistant("w1", "Window reply"),
      { id: "note", role: "system", text: INTERRUPT_MESSAGE },
    ]);
    await expect(
      reopened.resume(movedOn, { onUpdate: () => {} }),
    ).resolves.toBe(false);
    await expect(
      reopened.resume(local(interrupted.blocks.slice(0, 2)), {
        onUpdate: () => {},
      }),
    ).resolves.toBe(false);
  });
});

describe("mergeLocalEngineTurn", () => {
  it("replaces what the turn showed before and copies the engine's turn state", () => {
    const base = {
      ...local([
        { id: "u1", role: "user", text: "Hi" },
        assistant("a1", "old"),
      ]),
      pendingQuestion: { requestId: 1, questions: [] },
    } as unknown as Session;
    const merged = mergeLocalEngineTurn(base, {
      blocks: [assistant("a1", "new"), assistant("a2", "more")],
      shownIds: new Set(["a1", "a2"]),
      session: { turnReady: true } as LocalEngineUpdate["session"],
    });
    expect(merged.blocks.map((block) => block.text)).toEqual([
      "Hi",
      "new",
      "more",
    ]);
    expect(merged.turnReady).toBe(true);
    expect(merged).not.toHaveProperty("pendingQuestion");
  });

  it("clears the interruption note when a reopened window follows the turn", () => {
    const resumed = prepareLocalEngineResume(
      local([
        { id: "u1", role: "user", text: "Hi" },
        { id: "n", role: "system", text: INTERRUPT_MESSAGE },
      ]),
    );
    expect(resumed.blocks.map((block) => block.id)).toEqual(["u1"]);
    expect(resumed.busy).toBe(true);
  });
});

describe("foldLocalEngineUpdates", () => {
  it("holds a streaming turn in one update that merges like every push in order", () => {
    const base = local([{ id: "u1", role: "user", text: "Review" }]);
    const updates: LocalEngineUpdate[] = [];
    let text = "";
    for (let i = 0; i < 200; i++) {
      text += `t${i} `;
      // The engine re-sends the still-streaming block on every push.
      updates.push({
        blocks: [assistant("a1", text), ...(i > 150 ? [assistant("a2", "tool")] : [])],
        shownIds: new Set(i > 150 ? ["a1", "a2"] : ["a1"]),
        session: { turnReady: i === 199 } as LocalEngineUpdate["session"],
      });
    }
    let held: LocalEngineUpdate | undefined;
    for (const update of updates) held = foldLocalEngineUpdates(held, update);
    // Flat: one copy of each block, not one per push.
    expect(held!.blocks.map((block) => block.id)).toEqual(["a1", "a2"]);
    expect(mergeLocalEngineTurn(base, held!)).toEqual(
      updates.reduce(mergeLocalEngineTurn, base),
    );
  });
});
