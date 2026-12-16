import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { HostEngine } from "./engine";
import { HostStore } from "./store";
import { createHostServer } from "./server";
import { BrowserBridge, NOT_CONNECTED, type BrowserBridgeRequest } from "./browser-bridge";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("pixels")]);
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function bridge(timeoutMs?: number) {
  const directory = mkdtempSync(join(tmpdir(), "irgat-browser-test-"));
  const store = new HostStore(join(directory, "host.db"));
  cleanups.push(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { bridge: new BrowserBridge(store, { timeoutMs, shotsDir: join(directory, "shots") }), directory };
}

it("sends only allowlisted actions to a connected Mac and returns its answer", async () => {
  const { bridge: b } = bridge();
  await expect(b.run("s1", "browser.state", {})).rejects.toThrow(NOT_CONNECTED);
  const seen: BrowserBridgeRequest[] = [];
  const stop = b.subscribe("s1", (request) => (seen.push(request), true));
  await expect(b.run("s1", "secrets.list", {})).rejects.toThrow("not a browser action");
  await expect(b.run("s1", "computer.click", {})).rejects.toThrow("not a browser action");
  expect(seen).toHaveLength(0);
  const answer = b.run("s1", "browser.read", { maxChars: 100 });
  expect(seen).toEqual([{ id: expect.any(String), action: "browser.read", input: { maxChars: 100 } }]);
  // Another session cannot answer it.
  expect(await b.resolve({ sessionId: "s2", requestId: seen[0].id, result: "forged" })).toEqual({ ok: false });
  expect(await b.resolve({ sessionId: "s1", requestId: seen[0].id, result: { text: "hi" } })).toEqual({ ok: true });
  await expect(answer).resolves.toEqual({ text: "hi" });
  const failing = b.run("s1", "browser.click", { ref: 1 });
  await b.resolve({ sessionId: "s1", requestId: seen[1].id, error: "No such ref" });
  await expect(failing).rejects.toThrow("No such ref");
  stop();
});

it("fails waiting requests when the Mac leaves or does not answer", async () => {
  const { bridge: b } = bridge(50);
  const stop = b.subscribe("s1", () => true);
  const left = b.run("s1", "browser.state", {});
  stop();
  await expect(left).rejects.toThrow(NOT_CONNECTED);
  b.subscribe("s1", () => true);
  await expect(b.run("s1", "browser.state", {})).rejects.toThrow("did not answer");
  // A stream that cannot take the request counts as no Mac.
  const { bridge: c } = bridge();
  c.subscribe("s1", () => false);
  await expect(c.run("s1", "browser.state", {})).rejects.toThrow(NOT_CONNECTED);
});

it("writes a screenshot to a session file the agent can open and prunes old ones", async () => {
  const { bridge: b, directory } = bridge();
  const seen: BrowserBridgeRequest[] = [];
  b.subscribe("../../etc", (request) => (seen.push(request), true));
  const paths: string[] = [];
  for (let i = 0; i < 22; i++) {
    const shot = b.run("../../etc", "browser.screenshot", {});
    await b.resolve({
      sessionId: "../../etc",
      requestId: seen[i].id,
      result: { pngBase64: PNG.toString("base64"), width: 10, height: 5, path: "/Users/mac/x.png" },
    });
    const result = (await shot) as { path: string; width: number; pngBase64?: string };
    expect(result.width).toBe(10);
    expect(result.pngBase64).toBeUndefined();
    paths.push(result.path);
  }
  const last = paths.at(-1)!;
  expect(last.startsWith(join(directory, "shots"))).toBe(true);
  expect(last).not.toContain("..");
  expect(readFileSync(last)).toEqual(PNG);
  expect(existsSync(paths[0])).toBe(false);
  expect(readdirSync(join(last, "..")).length).toBeLessThanOrEqual(20);
  const bad = b.run("../../etc", "browser.screenshot", {});
  await b.resolve({ sessionId: "../../etc", requestId: seen[22].id, result: { pngBase64: "aGVsbG8=" } });
  await expect(bad).rejects.toThrow("not a PNG");
});

it("refuses agents that are not on this machine", async () => {
  const { bridge: b } = bridge();
  const response = { writeHead: vi.fn(() => response), end: vi.fn(), headersSent: false, destroyed: false };
  const request = {
    socket: { remoteAddress: "10.0.0.5" },
    headers: { authorization: `Bearer ${b.token("s1")}` },
    method: "POST",
    url: "/browser/state",
  };
  await b.handle(request as unknown as IncomingMessage, response as unknown as ServerResponse);
  expect(response.writeHead).toHaveBeenCalledWith(403, expect.anything());
});

it("serves agents on the host and reaches the Mac over the chat's event stream", async () => {
  const directory = mkdtempSync(join(tmpdir(), "irgat-browser-server-"));
  const store = new HostStore(join(directory, "host.db"));
  const engine = new HostEngine(store, {
    codex: { send: async () => {}, stop: async () => {}, cancel: async () => {}, bind: () => {}, approve: () => {}, answer: () => {} },
  });
  const project = await engine.openProject(directory);
  const server = createHostServer(engine, ["codex"]);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const device = store.issueDevice("Mac");
  const events = new AbortController();
  cleanups.push(async () => {
    events.abort();
    await engine.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const rpc = async (method: string, params: unknown) =>
    (await (
      await fetch(`${base}/rpc`, {
        method: "POST",
        headers: { Authorization: `Bearer ${device.token}` },
        body: JSON.stringify({ version: 1, environmentId: store.environmentId, method, params }),
      })
    ).json()) as { result?: any; error?: string };
  const sessionId = (
    await rpc("commands.dispatch", {
      type: "create", commandId: "c1", projectId: project.id, harness: "codex", model: "codex:test", runtimeMode: "supervised",
    })
  ).result.sessionId as string;
  expect((await rpc("environment.describe", {})).result.capabilities).toContain("browser.bridge");
  const { text } = (await rpc("browser.instructions", { sessionId })).result;
  const token = /Bearer ([^']+)'/.exec(text)![1];
  expect(text).toContain(`${base}/browser/<action>`);
  const post = (action: string, body: unknown = {}, auth = token) =>
    fetch(`${base}/browser/${action}`, { method: "POST", headers: { Authorization: `Bearer ${auth}` }, body: JSON.stringify(body) });

  expect((await post("state", {}, `${sessionId}.forged`)).status).toBe(401);
  expect((await post("secrets.list")).status).toBe(404);
  expect((await post("..%2Fvault")).status).toBe(404);
  const offline = await post("state");
  expect(offline.status).toBe(503);
  expect(((await offline.json()) as { error: string }).error).toBe(NOT_CONNECTED);

  const stream = await fetch(`${base}/events?sessionId=${sessionId}`, {
    headers: { Authorization: `Bearer ${device.token}` },
    signal: events.signal,
  });
  const reader = stream.body!.getReader();
  let buffered = "";
  const nextBrowserEvent = async (): Promise<BrowserBridgeRequest> => {
    for (;;) {
      const match = /event: browser\ndata: (.+)\n\n/.exec(buffered);
      if (match) {
        buffered = buffered.slice(match.index + match[0].length);
        return JSON.parse(match[1]) as BrowserBridgeRequest;
      }
      const { value } = await reader.read();
      buffered += new TextDecoder().decode(value);
    }
  };
  while (!buffered.includes("event: ready")) buffered += new TextDecoder().decode((await reader.read()).value);
  const answer = post("open", { url: "https://example.com" });
  const request = await nextBrowserEvent();
  expect(request).toMatchObject({ action: "browser.open", input: { url: "https://example.com" } });
  expect((await rpc("browser.resolve", { sessionId, requestId: request.id, result: { url: "https://example.com/" } })).result).toEqual({ ok: true });
  const response = await answer;
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ result: { url: "https://example.com/" } });
});
