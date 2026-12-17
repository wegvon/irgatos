import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { HostEngine } from "./engine";
import { HostStore } from "./store";
import { createHostServer } from "./server";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function setup() {
  const directory = mkdtempSync(join(tmpdir(), "irgat-deploy-test-"));
  const store = new HostStore(join(directory, "host.db"));
  const send = vi.fn(async () => {});
  const engine = new HostEngine(store, {
    codex: { send, stop: async () => {}, cancel: async () => {}, bind: () => {}, approve: () => {}, answer: () => {} },
  });
  const project = await engine.openProject(directory);
  const server = createHostServer(engine, ["codex"]);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const device = store.issueDevice("Mac");
  const rpc = async (method: string, params: unknown) => {
    const response = await fetch(`${base}/rpc`, {
      method: "POST",
      headers: { Authorization: `Bearer ${device.token}` },
      body: JSON.stringify({ version: 1, environmentId: store.environmentId, method, params }),
    });
    return (await response.json()) as { result?: any; error?: string };
  };
  cleanups.push(async () => {
    await engine.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const created = await rpc("commands.dispatch", {
    type: "create", commandId: "c1", projectId: project.id, harness: "codex", model: "codex:test", runtimeMode: "supervised",
  });
  return { base, rpc, store, sessionId: created.result.sessionId as string, send };
}

it("lets a local agent request a named deploy and the Mac resolve it", async () => {
  const s = await setup();
  const { result } = await s.rpc("deploy.instructions", { sessionId: s.sessionId });
  const token = /Bearer ([^']+)'/.exec(result.text)![1];
  expect(result.text).toContain(`${s.base}/deploy/request`);

  const post = (body: unknown, auth = token) =>
    fetch(`${s.base}/deploy/request`, {
      method: "POST",
      headers: { Authorization: `Bearer ${auth}` },
      body: JSON.stringify(body),
    });
  expect((await post({ target: "prod" }, `${s.sessionId}.forged`)).status).toBe(401);
  // Only named targets: no way to send a command.
  expect((await post({ target: "rm -rf /" })).status).toBe(400);
  const response = await post({ target: "prod", note: "ship it", command: "echo pwned" });
  const created = (await response.json()) as { requestId: string; status: string };
  expect(created.status).toBe("pending_approval");

  const stored = s.store.session(s.sessionId).session.deployRequests!;
  expect(stored).toHaveLength(1);
  expect(stored[0]).toMatchObject({ id: created.requestId, target: "prod", note: "ship it" });
  expect(JSON.stringify(stored)).not.toContain("pwned");

  expect((await s.rpc("deploy.resolve", { sessionId: s.sessionId, requestId: created.requestId, status: "running" })).result.status).toBe("running");
  const done = await s.rpc("deploy.resolve", {
    sessionId: s.sessionId,
    requestId: created.requestId,
    status: "failed",
    exitCode: 1,
    urls: ["https://app.example.com", "javascript:alert(1)"],
    output: "x".repeat(20_000),
  });
  expect(done.result).toMatchObject({ status: "failed", exitCode: 1, urls: ["https://app.example.com"] });
  expect(done.result.output.length).toBe(8 * 1024);
  // A finished request stays finished.
  expect((await s.rpc("deploy.resolve", { sessionId: s.sessionId, requestId: created.requestId, status: "succeeded" })).result.status).toBe("failed");

  const status = await fetch(`${s.base}/deploy/status?id=${created.requestId}`, { headers: { Authorization: `Bearer ${token}` } });
  expect(await status.json()).toMatchObject({ status: "failed", exitCode: 1 });
  // The agent hears the result in its chat.
  await vi.waitFor(() => expect(s.send).toHaveBeenCalled());
  // Only once: the repeated report above queued nothing more.
  const session = s.store.session(s.sessionId).session;
  expect(session.blocks.filter((block) => block.role === "user" && block.text.includes("[Mac deploy]"))).toHaveLength(1);
  expect(session.queuedMessages ?? []).toHaveLength(0);
  const user = s.store.session(s.sessionId).session.blocks.find((block) => block.role === "user");
  expect(user?.text).toContain("[Mac deploy] Production deploy");
  expect(user?.text).toContain("failed (exit 1)");
});

it("keeps a finished result when the agent's queue is full", async () => {
  const s = await setup();
  const { result } = await s.rpc("deploy.instructions", { sessionId: s.sessionId });
  const token = /Bearer ([^']+)'/.exec(result.text)![1];
  const created = (await (
    await fetch(`${s.base}/deploy/request`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ target: "staging" }),
    })
  ).json()) as { requestId: string };
  const command = vi.spyOn(HostEngine.prototype, "command").mockImplementation(() => {
    throw new Error("Too many queued messages for this session");
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const done = await s.rpc("deploy.resolve", { sessionId: s.sessionId, requestId: created.requestId, status: "succeeded", exitCode: 0 });
  command.mockRestore();
  warn.mockRestore();
  expect(done.error).toBeUndefined();
  expect(done.result.status).toBe("succeeded");
  expect(s.store.session(s.sessionId).session.deployRequests![0].status).toBe("succeeded");
});

it("advertises the sync and deploy capabilities", async () => {
  const s = await setup();
  const { result } = await s.rpc("environment.describe", {});
  expect(result.capabilities).toEqual(expect.arrayContaining(["projects.gitSync", "deploy.bridge"]));
  // The GitHub Inbox's workspace.run commands, so Connections can offer Update Host.
  expect(result.capabilities).toContain("github.inbox");
});
