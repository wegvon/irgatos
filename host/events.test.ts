import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { request, type IncomingMessage } from "node:http";
import { HostEngine } from "./engine";
import { HostStore } from "./store";
import { createHostServer } from "./server";
import type { SendTurnInput } from "../src/integrations/harness/core/types";
import {
  applySessionSync,
  type HostSession,
  type SessionSync,
} from "../src/features/connections/model/protocol";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

type Frame = { event: string; id?: string; data?: any; comment?: string };

async function setup(keepaliveMs = 15_000) {
  const directory = mkdtempSync(join(tmpdir(), "irgat-events-test-"));
  const store = new HostStore(join(directory, "host.db"));
  let turn: SendTurnInput | undefined;
  let finish = () => {};
  const engine = new HostEngine(store, {
    codex: {
      send: vi.fn((input: SendTurnInput) => {
        turn = input;
        return new Promise<void>((resolve) => {
          finish = resolve;
        });
      }),
      stop: async () => finish(),
      cancel: async () => finish(),
      bind: () => {},
      approve: () => {},
      answer: () => {},
    },
  });
  const project = await engine.openProject(directory);
  const server = createHostServer(engine, ["codex"], undefined, undefined, {
    keepaliveMs,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const device = store.issueDevice("Laptop");
  const streams: IncomingMessage[] = [];
  cleanups.push(async () => {
    for (const stream of streams) stream.destroy();
    await engine.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  /** Opens `/events` and collects its frames as they arrive. */
  const open = (
    query: Record<string, string | number> = {},
    headers: Record<string, string> = {},
    method = "GET",
  ) =>
    new Promise<{
      response: IncomingMessage;
      frames: Frame[];
      body: () => string;
      next: (event: string) => Promise<Frame>;
    }>((resolve, reject) => {
      const search = new URLSearchParams(
        Object.entries(query).map(([key, value]) => [key, String(value)]),
      );
      const req = request(`${base}/events?${search}`, {
        method,
        headers: { Authorization: `Bearer ${device.token}`, ...headers },
      });
      req.on("error", reject);
      req.on("response", (response) => {
        streams.push(response);
        const frames: Frame[] = [];
        let raw = "";
        let buffer = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          raw += chunk;
          buffer += chunk;
          let end: number;
          while ((end = buffer.indexOf("\n\n")) >= 0) {
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const frame: Frame = { event: "message" };
            for (const line of block.split("\n")) {
              if (line.startsWith(":")) frame.comment = line.slice(1).trim();
              else if (line.startsWith("event: ")) frame.event = line.slice(7);
              else if (line.startsWith("id: ")) frame.id = line.slice(4);
              else if (line.startsWith("data: "))
                frame.data = JSON.parse(line.slice(6));
            }
            if (frame.comment !== undefined && block.startsWith(":"))
              frame.event = "comment";
            frames.push(frame);
          }
        });
        let seen = 0;
        resolve({
          response,
          frames,
          body: () => raw,
          next: async (event) => {
            let found: Frame | undefined;
            await vi.waitFor(() => {
              const index = frames.findIndex(
                (frame, i) => i >= seen && frame.event === event,
              );
              expect(index, `waiting for ${event}`).toBeGreaterThanOrEqual(0);
              seen = index + 1;
              found = frames[index];
            });
            return found!;
          },
        });
      });
      req.end();
    });

  const create = () =>
    engine.command({
      type: "create",
      commandId: crypto.randomUUID(),
      projectId: project.id,
      harness: "codex",
      model: "codex:test",
      runtimeMode: "supervised",
    }).sessionId;
  const configure = (sessionId: string, model: string) =>
    engine.command({
      type: "configure",
      commandId: crypto.randomUUID(),
      sessionId,
      model,
      modelSettings: {},
      runtimeMode: "supervised",
    });
  const snapshot = (id: string): HostSession => {
    const { blockRevisions: _, ...value } = store.session(id);
    return value;
  };
  const listeners = () =>
    (engine as unknown as { listeners: Set<unknown> }).listeners.size;
  return {
    engine,
    store,
    device,
    open,
    create,
    configure,
    snapshot,
    listeners,
    turn: () => turn!,
    finish: () => finish(),
  };
}

describe("host live events", () => {
  it("streams committed session changes as deltas on the client's revision", async () => {
    const s = await setup();
    const id = s.create();
    let known = s.snapshot(id);
    const stream = await s.open({ sessionId: id, afterRev: known.revision });
    expect(stream.response.statusCode).toBe(200);
    expect(stream.response.headers["content-type"]).toContain(
      "text/event-stream",
    );
    // Close-delimited, so short native read timeouts never split a chunk header.
    expect(stream.response.headers["transfer-encoding"]).toBeUndefined();
    expect((await stream.next("ready")).data).toEqual({
      sessionId: id,
      rev: known.revision,
    });

    s.configure(id, "codex:other");
    let frame = await stream.next("session");
    expect(frame.id).toBe(String(known.revision + 1));
    expect((frame.data.sync as SessionSync).kind).toBe("delta");
    known = applySessionSync(known, frame.data.sync);
    expect(known).toEqual(s.snapshot(id));
    expect(known.session.model).toBe("codex:other");

    s.engine.command({
      type: "send",
      commandId: "send",
      sessionId: id,
      text: "Stream this",
    });
    frame = await stream.next("session");
    known = applySessionSync(known, frame.data.sync);
    expect(known.status).toBe("running");
    expect(known.session.blocks.at(-1)?.text).toBe("Stream this");

    // Streamed output arrives once its batch is written, and approvals at once.
    await vi.waitFor(() => expect(s.turn()).toBeDefined());
    s.turn().onEvent({ type: "message.delta", text: "Live output" });
    frame = await stream.next("session");
    known = applySessionSync(known, frame.data.sync);
    expect(known.session.blocks.at(-1)?.text).toBe("Live output");
    // Unchanged blocks are not sent again.
    expect(
      frame.data.sync.blocks.map((block: { text: string }) => block.text),
    ).toEqual(["Live output"]);

    s.finish();
    await vi.waitFor(() => expect(s.store.session(id).status).toBe("idle"));
    await vi.waitFor(() => {
      const next = stream.frames.filter((f) => f.event === "session").at(-1)!;
      expect(next.data.rev).toBe(s.store.session(id).revision);
    });
    for (const next of stream.frames
      .filter((f) => f.event === "session")
      .filter((f) => f.data.rev > known.revision))
      known = applySessionSync(known, next.data.sync);
    expect(known).toEqual(s.snapshot(id));
    expect(known.status).toBe("idle");
  });

  it("catches a reconnecting client up from the journal", async () => {
    const s = await setup();
    const id = s.create();
    const before = s.snapshot(id);
    s.configure(id, "codex:second");
    s.configure(id, "codex:third");
    const stream = await s.open({ sessionId: id, afterRev: before.revision });
    const frame = await stream.next("session");
    expect(frame.data.sync.base).toBe(before.revision);
    expect(applySessionSync(before, frame.data.sync)).toEqual(s.snapshot(id));
    await stream.next("ready");

    // Live changes continue from the caught-up revision.
    s.configure(id, "codex:fourth");
    const live = await stream.next("session");
    expect(live.data.sync.base).toBe(frame.data.rev);
  });

  it("asks a client outside the journal window to resync", async () => {
    const s = await setup();
    const id = s.create();
    for (const model of ["a", "b", "c"]) s.configure(id, `codex:${model}`);
    s.store.db
      .prepare("DELETE FROM events WHERE session_id=? AND revision<=?")
      .run(id, 2);
    const pruned = await s.open({ sessionId: id, afterRev: 1 });
    expect((await pruned.next("resync")).data).toEqual({
      sessionId: id,
      reason: "window",
    });
    expect(pruned.frames.some((frame) => frame.event === "session")).toBe(false);

    // A host whose history was replaced is behind the client.
    const ahead = await s.open({ sessionId: id, afterRev: 99 });
    expect((await ahead.next("resync")).data.reason).toBe("window");

    // A client that resynced keeps receiving live changes.
    s.configure(id, "codex:d");
    expect((await pruned.next("session")).data.rev).toBe(
      s.store.session(id).revision,
    );
  });

  it("streams every session without a session filter and reports deletion", async () => {
    const s = await setup();
    const stream = await s.open();
    await stream.next("ready");
    const id = s.create();
    expect((await stream.next("session")).data).toMatchObject({
      sessionId: id,
      sync: { kind: "snapshot" },
    });
    s.engine.deleteSession(id);
    expect((await stream.next("deleted")).data.sessionId).toBe(id);
    // Revisions are per session; a cursor alone cannot be replayed.
    const cursor = await s.open({ afterRev: 3 });
    expect((await cursor.next("resync")).data.reason).toBe("cursor");
  });

  it("unsubscribes when the client disconnects and sends keepalives meanwhile", async () => {
    const s = await setup(20);
    const id = s.create();
    expect(s.listeners()).toBe(0);
    const stream = await s.open({ sessionId: id });
    await stream.next("ready");
    expect(s.listeners()).toBe(1);
    await vi.waitFor(() => expect(stream.body()).toContain(": keepalive\n\n"));
    stream.response.destroy();
    await vi.waitFor(() => expect(s.listeners()).toBe(0));
    // Later commits are not written to the closed stream.
    expect(() => s.configure(id, "codex:after")).not.toThrow();
  });

  it("ends a stream whose credential is revoked", async () => {
    const s = await setup(20);
    const stream = await s.open();
    await stream.next("ready");
    s.store.revokeToken(s.device.token);
    await new Promise<void>((resolve) => stream.response.on("end", resolve));
    await vi.waitFor(() => expect(s.listeners()).toBe(0));
  });

  it("sends a revoked device no further changes, even before a keepalive", async () => {
    const s = await setup();
    const id = s.create();
    const stream = await s.open({ sessionId: id });
    await stream.next("ready");
    s.store.revokeToken(s.device.token);
    s.configure(id, "codex:secret-change");
    await new Promise<void>((resolve) => stream.response.on("end", resolve));
    expect(stream.body()).not.toContain("secret-change");
    expect(stream.frames.some((frame) => frame.event === "session")).toBe(false);
  });

  it("rejects unauthenticated, browser, and mismatched requests", async () => {
    const s = await setup();
    const id = s.create();
    const status = async (...args: Parameters<typeof s.open>) =>
      (await s.open(...args)).response.statusCode;
    expect(await status({}, { Authorization: "Bearer invalid" })).toBe(401);
    expect(await status({}, { Origin: "https://untrusted.example" })).toBe(403);
    expect(await status({}, {}, "POST")).toBe(403);
    expect(await status({ environmentId: "different-host" })).toBe(409);
    expect(await status({ environmentId: s.store.environmentId })).toBe(200);
    expect(await status({ sessionId: "missing" })).toBe(404);
    expect(await status({ sessionId: id, afterRev: "-1" })).toBe(400);
    expect(s.listeners()).toBe(1);
  });
});
