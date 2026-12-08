import { describe, expect, it, vi } from "vitest";

const linkWindow = vi.hoisted(() => ({
  handler: undefined as undefined | ((event: { payload: unknown }) => Promise<void>),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({
    label: "main",
    listen: async (_event: string, handler: (event: { payload: unknown }) => Promise<void>) => {
      linkWindow.handler = handler;
      return () => {};
    },
  }),
}));
import type { FleetEntry } from "../../fleet/model/fleet";
import type {
  WebBlock,
  WebIrgats,
  WebOverview,
  WebSession,
} from "../../web-access/model/protocol";
import type { IrgatGroupMessage } from "../../irgats/model/irgatGroups";
import { blockTimes, sessionBot, sessionEntries, splitEntryId, swatch } from "./codync";
import {
  answer,
  connectPhoneLink,
  driveTicks,
  PhoneLinkServer,
  TICK_MS,
  type RunAction,
} from "./phoneLink";
import { ChangeFeed } from "../../web-access/model/changes";
import type { RemoteHost } from "./remote";
import { Projection } from "./projection";

function block(id: string, role: WebBlock["role"], text: string, extra: Partial<WebBlock> = {}): WebBlock {
  return { id, role, text, at: 1000, ...extra };
}

function session(id: string, blocks: WebBlock[], extra: Partial<WebSession> = {}): WebSession {
  return {
    id,
    title: "Fix the build",
    harness: "claude",
    model: "Opus",
    cwd: "/Users/t/irgatos",
    projectLabel: "irgatos",
    busy: false,
    requests: [],
    omitted: 0,
    blocks,
    deletable: true,
    modelId: "opus",
    ...extra,
  };
}

function fleet(sessionId: string, bucket: FleetEntry["bucket"] = "idle"): FleetEntry {
  return {
    sessionId,
    bucket,
    title: "Fix the build",
    harness: "codex",
    project: "/Users/t/irgatos",
    projectLabel: "irgatos",
    worktree: false,
    workCwd: "/Users/t/irgatos",
  } as FleetEntry;
}

/** A fake Irgatos: one Irgat with a main chat, one Fleet chat, and the actions the phone uses. */
function fakeMac() {
  const chats: Record<string, WebSession> = {
    main: session("main", [block("u1", "user", "hello"), block("a1", "assistant", "Hi Turel")]),
    work: session("work", [block("u2", "user", "run the tests")]),
  };
  const calls: [string, Record<string, unknown> | undefined][] = [];
  const uploadCalls: Record<string, unknown>[] = [];
  const run: RunAction = async (action, input) => {
    calls.push([action, input]);
    switch (action) {
      case "irgats":
        return {
          enabled: true,
          irgats: [
            {
              id: "ada",
              name: "Ada",
              mascot: { name: "ada", color: "hsl(211 92% 62%)" },
              projects: ["irgatos"],
              status: "idle",
              chats: [],
            },
          ],
        } satisfies WebIrgats;
      case "overview":
        return {
          needsYou: [],
          running: [],
          review: [],
          interrupted: [],
          idle: [fleet("main"), fleet("work")],
        } as unknown as WebOverview;
      case "session":
        return chats[String(input?.sessionId)];
      case "projects":
        return {
          projects: [
            { path: "", label: "Chat", choice: { harness: "claude", title: "Claude Code", model: "opus", modelName: "Opus" } },
            { path: "/Users/t/irgatos", label: "irgatos", choice: { harness: "codex", title: "Codex", model: "gpt", modelName: "GPT" } },
          ],
          harnesses: [
            { harness: "claude", title: "Claude Code", model: "opus", modelName: "Opus" },
            { harness: "codex", title: "Codex", model: "gpt", modelName: "GPT" },
          ],
        };
      case "usage":
        return { at: 1, showRemaining: false, accounts: [{ provider: "claude", title: "Claude", tone: "ok", status: "OK", windows: [{ title: "Week", usedPercent: 30, resetsAt: null }] }] };
      case "models":
        return { harnesses: [{ harness: "codex", title: "Codex", models: [{ id: "gpt", name: "GPT" }] }] };
      case "newChat": {
        chats.fresh = session("fresh", [block("f1", "user", String(input?.text))], { title: "Fresh", harness: String(input?.harness) as never });
        return { sessionId: "fresh" };
      }
      case "upload": {
        uploadCalls.push(input!);
        return { uploadId: String(input?.uploadId ?? "web-1") };
      }
      case "send": {
        const chat = chats[String(input?.sessionId)];
        chat.blocks = [...chat.blocks, block(`u${chat.blocks.length + 9}`, "user", String(input?.text))];
        return { sent: true };
      }
      default:
        return {};
    }
  };
  const emitted: unknown[][] = [];
  const roomMessages: IrgatGroupMessage[] = [
    { id: "m1", role: "user", text: "plan the release", at: 5 },
    { id: "m2", role: "irgat", irgatId: "ada", text: "Here's the plan", at: 6 },
    { id: "m3", role: "irgat", irgatId: "bob", text: "", passed: "nothing to add", at: 7 },
  ];
  const rooms = {
    sent: [] as [string, string][],
    created: [] as [string[], string | undefined][],
    rooms: () => [{ id: "r1", name: "Ada + Bob", memberIds: ["ada", "bob"], busy: false, messages: roomMessages }],
    send(roomId: string, text: string) {
      this.sent.push([roomId, text]);
      roomMessages.push({ id: `m${roomMessages.length + 1}`, role: "user", text, at: 9 });
    },
    stop: async () => {},
    update() {},
    create(irgatIds: string[], name?: string) {
      this.created.push([irgatIds, name]);
      return "r1";
    },
  };
  const server = new PhoneLinkServer({
    run,
    emit: async (events) => void emitted.push(events),
    listening: async () => true,
    helloFields: async () => ({ computerId: "cid", signKey: "sk", boxKey: "bk", name: "Mac" }),
    askPairing: async (q) => q.checkCode === "123456",
    irgatSession: (id) => (id === "ada" ? "main" : undefined),
    rooms,
  });
  return { server, run, chats, calls, emitted, rooms, uploadCalls };
}

describe("codync model", () => {
  it("dates a reply by its turn, not 1970", () => {
    const blocks = [
      block("u", "user", "do it", { at: 5000, durationMs: 2000 }),
      block("t", "tool", "", { at: undefined }),
      block("a", "assistant", "done", { at: undefined }),
    ];
    expect(blockTimes(blocks)).toEqual([5000, 7000, 7000]);
    const entries = sessionEntries("s-x", session("x", blocks));
    expect(entries.every((entry) => entry.createdAt >= 5000)).toBe(true);
    expect(sessionBot(fleet("x"), session("x", blocks)).lastAt).toBe(7000);
    // A chat whose transcript is not read still has the time Fleet gives it.
    expect(sessionBot({ ...fleet("x"), at: 9000 }, null).lastAt).toBe(9000);
  });

  it("maps colors to the app's swatches", () => {
    expect(swatch("hsl(211 92% 62%)")).toBe("blue");
    expect(swatch("hsl(12 80% 58%)")).toBe("red");
    expect(swatch("hsl(142 55% 50%)")).toBe("green");
    expect(swatch("hsl(210 8% 58%)")).toBe("gray");
    expect(swatch("not a color")).toBe("blue");
  });

  it("turns blocks into entries the app shows", () => {
    const s = session("x", [
      block("u", "user", "do it", { files: ["a.png"] }),
      block("r", "reasoning", "thinking"),
      block("t", "tool", "", { tool: { label: "Run npm test", status: "completed", output: "ok" } }),
      block("p", "approval", "Run rm", { approval: { requestId: 7 } }),
      block("a", "assistant", "partial", { streaming: true }),
      block("img", "image", ""),
    ], {
      requests: [
        { kind: "approval", requestId: 7, label: "Run rm -rf build", detail: "rm -rf build" },
        {
          kind: "question",
          requestId: 9,
          prompt: {
            requestId: 9,
            questions: [{ id: "q", prompt: "Which one?", multiSelect: false, allowCustom: true,
              options: [{ id: "o1", label: "First" }, { id: "o2", label: "Second", recommended: true }] }],
          },
        },
      ],
    });
    const entries = sessionEntries("s-x", s);
    expect(entries.map((e) => e.kind)).toEqual(["user", "thought", "tool", "permission", "agent", "notice"]);
    expect(entries[0].data).toEqual({ text: "do it", attachments: [{ name: "a.png" }] });
    expect(entries[2].data).toMatchObject({ title: "Run npm test", status: "completed", output: "ok" });
    expect(entries[3].data).toMatchObject({ requestId: 7, title: "Run rm -rf build", status: "pending", selected: null });
    expect(entries[4].data).toEqual({ text: "partial", final: false });
    expect(entries[5]).toMatchObject({ id: "s-x/question-9", data: { decision: true, choices: ["First", "Second"], recommended: 1, optionIds: ["o1", "o2"] } });
    expect(entries.map((e) => e.seq)).toEqual([0, 1, 2, 3, 4, 6]);
    expect(splitEntryId(entries[3].id)).toEqual({ botId: "s-x", blockId: "p" });
  });

  it("asks for questions it can't show as one choice to be answered on the Mac", () => {
    const s = session("x", [], {
      requests: [{
        kind: "question",
        requestId: 1,
        prompt: { requestId: 1, questions: [
          { id: "a", prompt: "Pick some", multiSelect: true, allowCustom: false, options: [{ id: "1", label: "One" }] },
        ] },
      }],
    });
    expect(sessionEntries("s-x", s)[0].data).toEqual({ text: "Pick some\n\nAnswer this on the Mac." });
  });
});

describe("projection", () => {
  const bot = (id: string, name = id) =>
    ({ id, name, kind: "agent", status: "idle", lastAt: 0 }) as never;
  const entry = (botId: string, id: string, seq: number, text: string) =>
    ({ id: `${botId}/${id}`, botId, seq, kind: "user", turn: 1, data: { text }, createdAt: 0, updatedAt: 0 }) as never;

  it("gives what changed the next rev and catches up from any rev", () => {
    const p = new Projection("host-1");
    const first = p.update([bot("a"), bot("b")], [entry("a", "1", 0, "hi")]);
    expect(first.map((e) => e.rev)).toEqual([1, 2, 3]);
    expect(p.update([bot("a"), bot("b")], [entry("a", "1", 0, "hi")])).toEqual([]);
    const second = p.update([bot("a", "Ada")], [entry("a", "1", 0, "hi"), entry("a", "2", 1, "more")]);
    expect(second).toEqual([
      { type: "bot", rev: 4, bot: { id: "b", deleted: true, rev: 4 } },
      expect.objectContaining({ type: "bot", rev: 5 }),
      expect.objectContaining({ type: "entry", rev: 6 }),
    ]);
    const all = p.catchUp(0);
    expect(all[0]).toEqual({ type: "hello", hostId: "host-1", rev: 6, usage: { providers: [] }, catchUp: 4 });
    expect(all.slice(1).map((e) => e.rev)).toEqual([3, 4, 5, 6]);
    expect(p.catchUp(5).slice(1).map((e) => e.rev)).toEqual([6]);
    expect(p.catchUp(99)[0].catchUp).toBe(4);
    expect(p.history("a", 1, 10).map((e) => e.id)).toEqual(["a/1"]);
  });
});

describe("phone link server", () => {
  it("reads a chat at rest once, and again when the phone acts on it", async () => {
    const mac = fakeMac();
    const reads = () => mac.calls.filter(([action]) => action === "session").length;
    await mac.server.refresh();
    const first = reads();
    expect(first).toBe(2);
    await mac.server.refresh();
    await mac.server.refresh();
    expect(reads()).toBe(first);
    await mac.server.call("send", { botId: "s-work", text: "again", clientNonce: "n" });
    expect(reads()).toBe(first + 1);
  });

  it("shows the Irgat and the other chats, without the Irgat's own chat twice", async () => {
    const { server } = fakeMac();
    const events = await server.catchUp(0);
    const bots = events.filter((e) => e.type === "bot").map((e) => (e.bot as { id: string; section: string }));
    expect(bots.map((b) => [b.id, b.section])).toEqual([["i-ada", "Irgats"], ["g-r1", "Rooms"], ["s-work", "irgatos"]]);
    const texts = events.filter((e) => e.type === "entry").map((e) => (e.entry as { data: { text: string } }).data.text);
    expect(texts).toEqual(["hello", "Hi Turel", "plan the release", "Here's the plan", "run the tests"]);
  });

  it("answers hello with the Mac's identity and the projection's ids", async () => {
    const { server } = fakeMac();
    await server.catchUp(0);
    const hello = (await server.call("hello", {})) as Record<string, unknown>;
    expect(hello).toMatchObject({ computerId: "cid", signKey: "sk", name: "Mac", hostId: server.projection.hostId, rev: 8 });
    expect(hello.backends).toEqual([
      expect.objectContaining({ id: "claude", name: "Claude Code", available: true }),
      expect.objectContaining({ id: "codex", name: "Codex", available: true }),
    ]);
  });

  it("sends a message and returns it as the app's entry", async () => {
    const { server, calls, emitted } = fakeMac();
    await server.catchUp(0);
    const reply = (await server.call("send", { botId: "i-ada", text: " again ", clientNonce: "n1" })) as { entry: { kind: string; data: Record<string, unknown> } };
    expect(calls).toContainEqual(["send", { sessionId: "main", text: "again" }]);
    expect(reply.entry.kind).toBe("user");
    expect(reply.entry.data).toEqual({ text: "again", clientNonce: "n1" });
    expect(emitted.flat().length).toBeGreaterThan(0);
  });

  it("answers an approval card and a question", async () => {
    const { server, chats, calls } = fakeMac();
    chats.work.blocks.push(block("p", "approval", "Run rm", { approval: { requestId: 7 } }));
    chats.work.requests = [
      { kind: "approval", requestId: 7, label: "Run rm" },
      { kind: "question", requestId: 9, prompt: { requestId: 9, questions: [
        { id: "q", prompt: "Which?", multiSelect: false, allowCustom: true, options: [{ id: "o1", label: "First" }] },
      ] } },
    ];
    await server.catchUp(0);
    await server.call("respondPermission", { entryId: "s-work/p", optionId: "allowAll" });
    expect(calls).toContainEqual(["approval", { sessionId: "work", requestId: 7, decision: "allowAll" }]);
    await server.call("respondDecision", { entryId: "s-work/question-9", option: "First" });
    expect(calls).toContainEqual(["answer", { sessionId: "work", requestId: 9, answers: { q: ["o1"] } }]);
    await server.call("respondDecision", { entryId: "s-work/question-9", option: "Something else" });
    expect(calls).toContainEqual(["answer", { sessionId: "work", requestId: 9, answers: {}, custom: { q: "Something else" } }]);
  });

  it("reports unknown methods and cards as errors the app shows", async () => {
    const { server } = fakeMac();
    await server.catchUp(0);
    await expect(answer(server, { id: "1", kind: "call", method: "react", body: {} })).resolves.toEqual({
      ok: false, status: 404, error: "react isn't available on Irgatos yet.",
    });
    await expect(answer(server, { id: "2", kind: "call", method: "respondPermission", body: { entryId: "s-work/nope" } }))
      .resolves.toMatchObject({ ok: false, status: 404 });
  });

  it("lets a phone pair only when the user says so", async () => {
    const { server } = fakeMac();
    await expect(answer(server, { id: "1", kind: "pair", body: { name: "iPhone", checkCode: "123456" } }))
      .resolves.toEqual({ ok: true, result: { allow: true } });
    await expect(answer(server, { id: "2", kind: "pair", body: { name: "iPhone", checkCode: "000000" } }))
      .resolves.toEqual({ ok: true, result: { allow: false } });
  });

  it("shows a room as a group with each reply under its Irgat", async () => {
    const { server, rooms } = fakeMac();
    await server.catchUp(0);
    expect(server.projection.bot("g-r1")).toMatchObject({ kind: "group", members: ["i-ada", "i-bob"], name: "Ada + Bob" });
    const reply = server.projection.entry("g-r1/m2");
    expect(reply).toMatchObject({ kind: "agent", data: { text: "Here's the plan", final: true, author: "i-ada" } });
    expect(server.projection.entry("g-r1/m3")).toBeUndefined();
    const sent = (await server.call("send", { botId: "g-r1", text: "go", clientNonce: "n" })) as { entry: { id: string } };
    expect(rooms.sent).toEqual([["r1", "go"]]);
    expect(sent.entry.id).toBe("g-r1/m4");
    await server.call("createBot", { name: "Duo", members: ["i-ada", "i-bob"] });
    expect(rooms.created).toEqual([[["ada", "bob"], "Duo"]]);
  });

  it("starts a chat the phone made with its first message", async () => {
    const { server, calls } = fakeMac();
    await server.catchUp(0);
    const { bot } = (await server.call("createBot", { name: "Bug hunt", backend: "codex", cwd: "/Users/t/irgatos", model: "gpt" })) as { bot: { id: string; name: string; section: string } };
    expect(bot.id).toMatch(/^n-/);
    expect(bot).toMatchObject({ name: "Bug hunt", section: "irgatos" });
    await expect(server.call("stop", { botId: bot.id })).resolves.toEqual({});
    const sent = (await server.call("send", { botId: bot.id, text: "find it", clientNonce: "n" })) as { entry: { botId: string } };
    expect(calls).toContainEqual(["newChat", { text: "find it", cwd: "/Users/t/irgatos", harness: "codex", model: "gpt" }]);
    expect(sent.entry.botId).toBe(bot.id);
    expect(server.projection.bot(bot.id)).toMatchObject({ name: "Fresh" });
    await expect(server.call("createBot", { name: "x", cwd: "/etc" })).rejects.toThrow("Pick one of your projects");
  });

  it("lists projects as folders and the agent's models", async () => {
    const { server } = fakeMac();
    const dirs = (await server.call("listDirs", {})) as { dirs: { path: string }[]; recent: unknown[] };
    expect(dirs.dirs).toEqual([{ name: "irgatos", path: "/Users/t/irgatos", isGit: true }]);
    await expect(server.call("selectWorkspace", { path: "/Users/t/irgatos" })).resolves.toEqual({ path: "/Users/t/irgatos" });
    await expect(server.call("selectWorkspace", { path: "/tmp" })).rejects.toThrow();
    await expect(server.call("agentModels", { backend: "codex" })).resolves.toEqual({ models: [{ id: "gpt", name: "GPT" }], currentModelId: "gpt" });
  });

  it("takes a file in chunks and sends it with the message", async () => {
    const { server, calls, uploadCalls } = fakeMac();
    await server.catchUp(0);
    const bytes = "hello world!";
    const b64 = btoa(bytes);
    await server.call("upload", { botId: "s-work", uploadId: "u1", name: "note.txt", data: b64.slice(0, 8), offset: 0, done: false });
    const done = await server.call("upload", { botId: "s-work", uploadId: "u1", name: "note.txt", data: b64.slice(8), offset: 6, done: true });
    expect(done).toEqual({ attachment: { id: "u1", name: "note.txt", size: 12 } });
    await server.call("send", { botId: "s-work", text: "see file", attachments: ["u1"], clientNonce: "n" });
    expect(uploadCalls).toEqual([{ name: "note.txt", chunk: b64, last: true }]);
    expect(calls).toContainEqual(["send", { sessionId: "work", text: "see file", files: ["web-1"] }]);
    await expect(server.call("send", { botId: "s-work", text: "again", attachments: ["u1"] })).rejects.toThrow("A file is missing");
    await expect(server.call("upload", { botId: "s-work", uploadId: "u2", name: "x", data: "AAAA", offset: 9 })).rejects.toThrow("expired");
  });

  it("applies the bot editor's changes where Irgatos keeps them", async () => {
    const { server, calls, rooms } = fakeMac();
    await server.catchUp(0);
    await server.call("updateBot", { id: "s-work", name: "Renamed", backend: "claude", model: "opus", mode: "full-access" });
    expect(calls).toContainEqual(["renameChat", { sessionId: "work", title: "Renamed" }]);
    expect(calls).toContainEqual(["setModel", { sessionId: "work", harness: "claude", model: "opus" }]);
    expect(calls).toContainEqual(["setMode", { sessionId: "work", mode: "full-access" }]);
    await server.call("updateBot", { id: "i-ada", name: "Ada L", backend: "codex", model: "gpt" });
    expect(calls).toContainEqual(["irgatUpdate", { irgatId: "ada", name: "Ada L" }]);
    expect(calls).toContainEqual(["irgatUpdate", { irgatId: "ada", harness: "codex", model: "gpt" }]);
    const updates: unknown[] = [];
    (rooms as unknown as { update: (id: string, c: unknown) => void }).update = (id, change) => void updates.push([id, change]);
    await server.call("updateBot", { id: "g-r1", name: "Core", members: ["i-ada", "i-cem"] });
    expect(updates).toEqual([["r1", { name: "Core", memberIds: ["ada", "cem"] }]]);
    await expect(server.call("updateBot", { id: "s-gone" })).rejects.toThrow("no longer on this Mac");
  });

  it("shows chats on other machines and relays what the phone does to them", async () => {
    const { server } = fakeMac();
    const done: unknown[][] = [];
    const remoteChat = session("far", [block("x1", "user", "deploy"), block("x2", "approval", "Run deploy", { approval: { requestId: 3 } })], {
      requests: [{ kind: "approval", requestId: 3, label: "Run deploy" }],
      busy: true,
    });
    (server as unknown as { deps: { remote: unknown } }).deps.remote = {
      chats: async () => [{ sessionId: "far", section: "boss · api", session: remoteChat }],
      send: async (...args: unknown[]) => void done.push(["send", ...args.slice(0, 2)]),
      stop: async (id: string) => void done.push(["stop", id]),
      approve: async (...args: unknown[]) => void done.push(["approve", ...args]),
      answer: async (...args: unknown[]) => void done.push(["answer", ...args]),
    };
    await server.catchUp(0);
    expect(server.projection.bot("r-far")).toMatchObject({ section: "boss · api", status: "needsInput" });
    expect(server.projection.entry("r-far/x2")).toMatchObject({ kind: "permission", data: { status: "pending", requestId: 3 } });
    await server.call("send", { botId: "r-far", text: "go on" });
    await server.call("respondPermission", { entryId: "r-far/x2", optionId: "allowAll" });
    await server.call("stop", { botId: "r-far" });
    expect(done).toEqual([["send", "far", "go on"], ["approve", "far", 3, "allow"], ["stop", "far"]]);
    await expect(server.call("updateBot", { id: "r-far", name: "x" })).rejects.toThrow("on the Mac");
  });

  it("keeps other machines' chats through a failed read and drops them when the machine says so", async () => {
    const { server } = fakeMac();
    const remoteChat = session("far", [block("x1", "user", "deploy")]);
    const chats = vi.fn(async () => [{ sessionId: "far", section: "boss · api", session: remoteChat }]);
    (server as unknown as { deps: { remote: unknown } }).deps.remote = { chats };
    let now = 1_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      await server.catchUp(0);
      expect(server.projection.bot("r-far")).toBeDefined();
      const reread = async () => {
        now += 10_000;
        await server.refresh();
        await (server as unknown as { remoteLoading: Promise<void> | null }).remoteLoading;
        return server.refresh();
      };
      chats.mockRejectedValueOnce(new Error("timed out"));
      const events = await reread();
      expect(chats).toHaveBeenCalledTimes(2);
      expect(events).not.toContainEqual(expect.objectContaining({ bot: expect.objectContaining({ id: "r-far", deleted: true }) }));
      expect(server.projection.bot("r-far")).toBeDefined();

      chats.mockResolvedValueOnce([]);
      expect(await reread()).toContainEqual(expect.objectContaining({ bot: expect.objectContaining({ id: "r-far", deleted: true }) }));
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps one remote host for the whole connection", async () => {
    const { run } = fakeMac();
    const hosts: RemoteHost[] = [];
    const makeHost = () => {
      const host = { chats: vi.fn(async () => []) } as unknown as RemoteHost;
      hosts.push(host);
      return host;
    };
    // The app builds its deps afresh on every read.
    const stop = connectPhoneLink(() => ({ run, remote: makeHost() }), async () => false);
    let now = 1_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      await vi.waitFor(() => expect(linkWindow.handler).toBeDefined());
      await linkWindow.handler!({ payload: { id: "1", kind: "catchUp", body: { since: 0 } } });
      now += 10_000;
      await linkWindow.handler!({ payload: { id: "2", kind: "catchUp", body: { since: 0 } } });
    } finally {
      clock.mockRestore();
      stop();
    }
    const read = hosts.filter((host) => vi.mocked(host.chats).mock.calls.length);
    expect(read).toEqual([hosts[0]]);
    expect(hosts[0].chats).toHaveBeenCalledTimes(2);
  });

  it("carries plan limits in the stream's hello and the usage call", async () => {
    const { server } = fakeMac();
    const [hello] = await server.catchUp(0);
    expect(hello.usage).toMatchObject({ providers: [{ id: "claude", windows: [{ label: "Week", percent: 30 }] }] });
    await expect(server.call("usage", { refresh: true })).resolves.toMatchObject({ providers: [{ id: "claude" }] });
  });

  it("gives routines only to Irgats", async () => {
    const { server } = fakeMac();
    await expect(server.call("routines", { botId: "s-work" })).resolves.toEqual({ routines: [], runs: [], followUps: [] });
    await expect(server.call("saveRoutine", { botId: "s-work", name: "x" })).rejects.toThrow("Only Irgats have habits");
  });

  it("only snapshots while a phone listens", async () => {
    const run = vi.fn<RunAction>(async () => ({}));
    const server = new PhoneLinkServer({
      run,
      emit: async () => {},
      listening: async () => false,
      helloFields: async () => ({}),
      askPairing: async () => false,
    });
    await server.tick();
    expect(run).not.toHaveBeenCalled();
  });
});

describe("event-driven snapshots", () => {
  it("sends a chat's change within the note's debounce, then only beats every TICK_MS", async () => {
    vi.useFakeTimers();
    try {
      const work = session("work", [block("u1", "user", "run the tests")], { busy: true });
      const run = vi.fn<RunAction>(async (action, input) => {
        if (action === "irgats") return { enabled: false, irgats: [] };
        if (action === "overview")
          return { needsYou: [], running: [fleet("work", "running")], review: [], interrupted: [], idle: [] };
        if (action === "session") return input?.sessionId === "work" ? work : null;
        return {};
      });
      const emitted: unknown[][] = [];
      const server = new PhoneLinkServer({
        run,
        emit: async (events) => void emitted.push(events),
        listening: async () => true,
        helloFields: async () => ({}),
        askPairing: async () => false,
      });
      await server.catchUp(0);
      const feed = new ChangeFeed();
      const stop = driveTicks(() => server.tick(), (listener) => feed.subscribe(listener));
      try {
        work.blocks = [...work.blocks, block("a1", "assistant", "All green")];
        feed.note({ type: "session", sessionId: "work" });
        await vi.advanceTimersByTimeAsync(90);
        expect(emitted).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(20);
        expect(emitted).toHaveLength(1);
        expect(JSON.stringify(emitted[0])).toContain("All green");

        // Nothing changes: no snapshot until the heartbeat.
        const reads = run.mock.calls.length;
        await vi.advanceTimersByTimeAsync(TICK_MS - 500);
        expect(run.mock.calls.length).toBe(reads);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(run.mock.calls.length).toBeGreaterThan(reads);
        expect(emitted).toHaveLength(1);
      } finally {
        stop();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads other machines only while a phone listens, and says when their chats changed", async () => {
    let listening = false;
    const chats = vi.fn(async () => [] as never[]);
    const server = new PhoneLinkServer({
      run: async () => ({}),
      emit: async () => {},
      listening: async () => listening,
      helloFields: async () => ({}),
      askPairing: async () => false,
      remote: { chats } as unknown as RemoteHost,
    });
    await expect(server.pollRemote()).resolves.toBe(false);
    expect(chats).not.toHaveBeenCalled();
    listening = true;
    await expect(server.pollRemote()).resolves.toBe(false);
    chats.mockResolvedValueOnce([{ sessionId: "x" }] as never[]);
    await expect(server.pollRemote()).resolves.toBe(true);
    expect(chats).toHaveBeenCalledTimes(2);
  });

  it("runs one tick at a time and once more for changes during it", async () => {
    vi.useFakeTimers();
    try {
      const feed = new ChangeFeed(0);
      let release = () => {};
      const tick = vi.fn(() => new Promise<void>((resolve) => (release = resolve)));
      const stop = driveTicks(tick, (listener) => feed.subscribe(listener));
      feed.note({ type: "overview" });
      await vi.advanceTimersByTimeAsync(1);
      expect(tick).toHaveBeenCalledTimes(1);
      feed.note({ type: "overview" });
      await vi.advanceTimersByTimeAsync(1);
      feed.note({ type: "session", sessionId: "a" });
      await vi.advanceTimersByTimeAsync(1);
      expect(tick).toHaveBeenCalledTimes(1);
      release();
      await vi.advanceTimersByTimeAsync(1);
      expect(tick).toHaveBeenCalledTimes(2);
      release();
      stop();
      feed.note({ type: "overview" });
      await vi.advanceTimersByTimeAsync(TICK_MS * 2);
      expect(tick).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
