import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TurnNotReadyError,
  type SendTurnInput,
} from "../src/integrations/harness/core/types";
import { respondAntigravityQuestion } from "../src/integrations/harness/providers/antigravity/antigravity";
import type { HostProvider } from "./providers";
import { hostProviders } from "./providers";
import { HostEngine, parseCommand } from "./engine";
import { HostStore } from "./store";

type Harness = "claude" | "antigravity" | "vibe";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fake(turns: Array<{ input: SendTurnInput; finish: () => void }>): HostProvider {
  return {
    send: vi.fn(
      (input) =>
        new Promise<void>((resolve) => {
          turns.push({ input, finish: resolve });
        }),
    ),
    cancel: vi.fn(async () => turns.at(-1)?.finish()),
    stop: vi.fn(async () => turns.at(-1)?.finish()),
    bind: vi.fn(),
    approve: vi.fn(),
    answer: vi.fn(),
  };
}

function setup(harness: Harness, providerAccountId?: string) {
  const directory = mkdtempSync(join(tmpdir(), "irgat-parity-test-"));
  const store = new HostStore(join(directory, "host.db"));
  const project = store.addProject(directory, "Test");
  const turns: Array<{ input: SendTurnInput; finish: () => void }> = [];
  const provider = fake(turns);
  // Mirrors hostProviders: only Claude steers, forks and rewinds.
  if (harness === "claude") {
    provider.steer = vi.fn(async () => {});
    provider.fork = vi.fn(async () => "forked-claude");
    provider.rewindLastTurn = vi.fn(async () => {});
  }
  const engine = new HostEngine(store, { [harness]: provider });
  const created = engine.command({
    type: "create",
    commandId: "create",
    projectId: project.id,
    harness,
    model: `${harness}:test`,
    runtimeMode: "supervised",
    ...(providerAccountId ? { providerAccountId } : {}),
  });
  cleanups.push(async () => {
    await engine.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const id = created.sessionId;
  const send = async (commandId: string, text: string) => {
    const before = turns.length;
    engine.command({ type: "send", commandId, sessionId: id, text });
    await vi.waitFor(() => expect(turns).toHaveLength(before + 1));
    return store.session(id).runId!;
  };
  const finish = async (index: number) => {
    turns[index].finish();
    await vi.waitFor(() => expect(store.session(id).status).not.toBe("running"));
  };
  return { store, engine, provider, turns, id, send, finish };
}

describe("provider capability parity", () => {
  it("wires the questions Antigravity asks and leaves Vibe without them", () => {
    expect(hostProviders.antigravity.answer).toBe(respondAntigravityQuestion);
    expect(() =>
      hostProviders.vibe.answer("s", 1, { kind: "skipped" }),
    ).toThrow("does not support questions");
    expect(hostProviders.claude.steer).toBeTypeOf("function");
    expect(hostProviders.claude.fork).toBeTypeOf("function");
    expect(hostProviders.claude.rewindLastTurn).toBeTypeOf("function");
    for (const provider of ["antigravity", "vibe"] as const) {
      expect(hostProviders[provider].steer).toBeUndefined();
      expect(hostProviders[provider].rewindLastTurn).toBeUndefined();
    }
  });

  it("steers a running Claude turn", async () => {
    const { engine, store, provider, id, send, finish } = setup("claude");
    const runId = await send("first", "Start");
    engine.command({ type: "steer", commandId: "steer", sessionId: id, runId, text: "Also this" });
    await vi.waitFor(() =>
      expect(provider.steer).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: id, text: "Also this" }),
      ),
    );
    expect(store.session(id).session.blocks.map((block) => block.text)).toEqual([
      "Start",
      "Also this",
    ]);
    await finish(0);
    expect(provider.send).toHaveBeenCalledTimes(1);
  });

  it("queues a Claude steer the turn was not ready for", async () => {
    const { engine, store, provider, turns, id, send, finish } = setup("claude");
    vi.mocked(provider.steer!).mockRejectedValueOnce(new TurnNotReadyError("not yet"));
    const runId = await send("first", "Start");
    engine.command({ type: "steer", commandId: "late", sessionId: id, runId, text: "Later" });
    await vi.waitFor(() =>
      expect(store.session(id).session.queuedMessages?.map((item) => item.id)).toEqual(["late"]),
    );
    expect(store.session(id).session.blocks.some((block) => block.id === "late")).toBe(false);
    turns[0].finish();
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    expect(turns[1].input.text).toBe("Later");
    expect(store.session(id).session.queuedMessages).toBeUndefined();
    await finish(1);
  });

  it.each(["antigravity", "vibe"] as const)(
    "queues a mid-turn %s message and sends it when the turn ends",
    async (harness) => {
      const { engine, store, turns, id, send, finish } = setup(harness);
      const runId = await send("first", "Start");
      engine.command({ type: "steer", commandId: "follow", sessionId: id, runId, text: "Next" });
      expect(store.session(id).session.queuedMessages).toMatchObject([
        { id: "follow", text: "Next" },
      ]);
      turns[0].finish();
      await vi.waitFor(() => expect(turns).toHaveLength(2));
      expect(turns[1].input.text).toBe("Next");
      const blocks = store.session(id).session.blocks;
      expect(blocks.filter((block) => block.role === "user").map((block) => block.id)).toEqual([
        "first",
        "follow",
      ]);
      await finish(1);
    },
  );

  it("pauses queued follow-ups after a stop and resumes them on the next queue", async () => {
    const { engine, store, turns, id, send } = setup("vibe");
    const runId = await send("first", "Start");
    engine.command({ type: "queue", commandId: "q1", sessionId: id, text: "One" });
    engine.command({ type: "queue", commandId: "q2", sessionId: id, text: "Two" });
    engine.command({ type: "cancel", commandId: "stop", sessionId: id, runId });
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
    expect(store.session(id).session.queueStatus).toBe("paused");
    expect(turns).toHaveLength(1);
    engine.command({ type: "unqueue", commandId: "drop", sessionId: id, queuedId: "q1" });
    expect(() =>
      engine.command({ type: "unqueue", commandId: "again", sessionId: id, queuedId: "q1" }),
    ).toThrow("Queued message not found");
    engine.command({ type: "queue", commandId: "q3", sessionId: id, text: "Three" });
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    expect(turns[1].input.text).toBe("Two");
    turns[1].finish();
    await vi.waitFor(() => expect(turns).toHaveLength(3));
    expect(turns[2].input.text).toBe("Three");
    turns[2].finish();
    await vi.waitFor(() => expect(store.session(id).session.queuedMessages).toBeUndefined());
  });

  it("forks a Claude conversation natively, keeping its account", async () => {
    const { engine, store, provider, turns, id, send, finish } = setup("claude", "work");
    await send("first", "One");
    turns[0].input.onEvent({ type: "session.providerBound", providerSessionId: "source-claude" });
    await finish(0);
    await send("second", "Two");
    await finish(1);
    engine.updateSession(id, { folder: "Research" });
    const fork = engine.command({
      type: "fork",
      commandId: "fork",
      sessionId: id,
      throughBlockId: "first",
    });
    expect(fork.sessionId).not.toBe(id);
    await vi.waitFor(() => expect(store.session(fork.sessionId).forking).toBeUndefined());
    expect(provider.fork).toHaveBeenCalledWith({
      providerSessionId: "source-claude",
      providerAccountId: "work",
      keepTurns: 1,
      nextPrompt: "Two",
    });
    const value = store.session(fork.sessionId);
    expect(value.folder).toBe("Research");
    expect(value.session).toMatchObject({
      providerSessionId: "forked-claude",
      providerAccountId: "work",
    });
    expect(value.session.handoffCard).toBeUndefined();
    expect(value.session.blocks.filter((block) => block.role === "user").map((b) => b.text)).toEqual(["One"]);
    expect(value.session.blocks.at(-1)?.forkPoint?.fromSessionId).toBe(id);
    expect(provider.bind).toHaveBeenCalledWith(fork.sessionId, "forked-claude", expect.any(String), "work");
  });

  it("opens a Vibe fork with the source's recap", async () => {
    const { engine, store, turns, id, send, finish } = setup("vibe");
    await send("first", "Investigate the parser");
    await finish(0);
    const fork = engine.command({ type: "fork", commandId: "fork", sessionId: id });
    expect(store.session(fork.sessionId).forking).toBeUndefined();
    expect(store.session(fork.sessionId).session.handoffCard).toBeTruthy();
    engine.command({ type: "send", commandId: "fork-send", sessionId: fork.sessionId, text: "Continue" });
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    expect(turns[1].input.text).toContain("<handoff>");
    expect(turns[1].input.text).toContain("Continue");
    expect(store.session(fork.sessionId).session.handoffCard).toBeUndefined();
    turns[1].finish();
  });

  it("edits the last Claude message after rewinding the provider", async () => {
    const { engine, store, provider, turns, id, send, finish } = setup("claude");
    await send("first", "One");
    await finish(0);
    await send("second", "Tow");
    await finish(1);
    engine.command({ type: "editLastUserMessage", commandId: "edit", sessionId: id, text: "Two" });
    await vi.waitFor(() => expect(turns).toHaveLength(3));
    expect(provider.rewindLastTurn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: id, keepTurns: 1, replacedPrompt: "Tow" }),
    );
    expect(turns[2].input.text).toBe("Two");
    expect(
      store.session(id).session.blocks.filter((block) => block.role === "user").map((b) => b.text),
    ).toEqual(["One", "Two"]);
    await finish(2);
  });

  it("keeps the original exchange when Claude refuses the rewind", async () => {
    const { engine, store, provider, turns, id, send, finish } = setup("claude");
    vi.mocked(provider.rewindLastTurn!).mockRejectedValueOnce(new Error("cannot rewind"));
    await send("first", "One");
    turns[0].input.onEvent({ type: "message.delta", text: "Reply" } as never);
    await finish(0);
    const before = store.session(id).session.blocks.filter((block) => block.role !== "system");
    engine.command({ type: "editLastUserMessage", commandId: "edit", sessionId: id, text: "Uno" });
    await vi.waitFor(() => expect(store.session(id).status).toBe("idle"));
    expect(turns).toHaveLength(1);
    const after = store.session(id).session.blocks;
    expect(after.slice(0, before.length).map((block) => [block.id, block.text])).toEqual(
      before.map((block) => [block.id, block.text]),
    );
    expect(after.at(-1)).toMatchObject({ role: "system", text: "cannot rewind" });
  });

  it("forks whole turns, so a prompt's reply travels with it", async () => {
    const { engine, store, turns, id, send, finish } = setup("vibe");
    await send("first", "One");
    turns[0].input.onEvent({ type: "message.delta", text: "Reply one" } as never);
    await finish(0);
    await send("second", "Two");
    await finish(1);
    const fork = engine.command({ type: "fork", commandId: "fork", sessionId: id, throughBlockId: "first" });
    const blocks = store.session(fork.sessionId).session.blocks;
    expect(blocks.some((block) => block.text === "Reply one")).toBe(true);
    expect(blocks.some((block) => block.text === "Two")).toBe(false);
  });

  it("keeps a fork's recap through compaction and names chats with the session's account", async () => {
    const { engine, store, provider, turns, id, send, finish } = setup("claude", "work");
    provider.compact = vi.fn(async () => {});
    provider.generateTitle = vi.fn(async () => null);
    await send("first", "One");
    expect(provider.generateTitle).toHaveBeenCalledWith(
      expect.objectContaining({ providerAccountId: "work" }),
    );
    turns[0].input.onEvent({ type: "session.providerBound", providerSessionId: "src" });
    await finish(0);
    vi.mocked(provider.fork!).mockResolvedValueOnce(null);
    const fork = engine.command({ type: "fork", commandId: "fork", sessionId: id });
    await vi.waitFor(() => expect(store.session(fork.sessionId).forking).toBeUndefined());
    engine.command({ type: "compact", commandId: "compact", sessionId: fork.sessionId });
    await vi.waitFor(() => expect(store.session(fork.sessionId).status).toBe("idle"));
    expect(store.session(fork.sessionId).session.handoffCard).toBeTruthy();
  });

  it("refuses to edit where the provider cannot rewind", async () => {
    const { engine, id, send, finish } = setup("antigravity");
    await send("first", "One");
    await finish(0);
    expect(() =>
      engine.command({ type: "editLastUserMessage", commandId: "edit", sessionId: id, text: "1" }),
    ).toThrow("cannot edit the last message");
  });

  it("runs a session under its named Claude account", async () => {
    const { store, turns, id, send, finish } = setup("claude", "work");
    expect(store.session(id).session.providerAccountId).toBe("work");
    await send("first", "Hi");
    expect(turns[0].input.providerAccountId).toBe("work");
    await finish(0);
    const base = {
      type: "create",
      commandId: "c",
      projectId: "p",
      model: "m",
      runtimeMode: "supervised",
    };
    expect(() => parseCommand({ ...base, harness: "vibe", providerAccountId: "work" })).toThrow(
      "Invalid provider account",
    );
    expect(() => parseCommand({ ...base, harness: "claude", providerAccountId: "../x" })).toThrow(
      "Invalid provider account",
    );
    expect(parseCommand({ ...base, harness: "claude", providerAccountId: "default" })).not.toHaveProperty(
      "providerAccountId",
    );
  });
});

describe("desktop chats moving to the host", () => {
  it("continues the provider conversation a desktop chat already has", () => {
    const directory = mkdtempSync(join(tmpdir(), "irgat-resume-test-"));
    const store = new HostStore(join(directory, "host.db"));
    const project = store.addProject(directory, "Test");
    const provider = fake([]);
    const engine = new HostEngine(store, { claude: provider });
    cleanups.push(async () => {
      await engine.close();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const { sessionId } = engine.command({
      type: "create",
      commandId: "resume",
      projectId: project.id,
      harness: "claude",
      model: "claude:test",
      runtimeMode: "supervised",
      resumeProviderSessionId: "desktop-claude-1",
    });
    expect(store.session(sessionId).session.providerSessionId).toBe("desktop-claude-1");
    expect(provider.bind).toHaveBeenCalledWith(sessionId, "desktop-claude-1", expect.any(String), undefined);
  });

  it("rejects a malformed provider session to resume", () => {
    expect(() =>
      parseCommand({
        type: "create",
        commandId: "bad",
        projectId: "p",
        harness: "claude",
        model: "m",
        runtimeMode: "supervised",
        resumeProviderSessionId: "../../etc",
      }),
    ).toThrow("Invalid provider session to resume");
  });
});
