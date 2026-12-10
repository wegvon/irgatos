// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import {
  createIrgat,
  removeIrgat,
  saveIrgatSessionId,
  irgatThatStarted,
  type Irgat,
} from "./irgat";

const invoke = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const irgat = (id: string, sessionId: string, childSessionIds: string[] = []): Irgat =>
  ({ id, sessionId, childSessionIds, projects: [] }) as unknown as Irgat;

const roster = [irgat("a", "chat-1"), irgat("b", "chat-1-x", ["child-b"])];

it("picks the longest parent chat, not the first match", () => {
  expect(irgatThatStarted("app-chat-1-req9", roster)?.id).toBe("a");
  expect(irgatThatStarted("app-chat-1-x-req9", roster)?.id).toBe("b");
  expect(irgatThatStarted("app-child-b-req9", roster)?.id).toBe("b");
});

it("follows nested started chats back to the Irgat's own chat", () => {
  expect(irgatThatStarted("app-app-chat-1-x-req1-req2", roster)?.id).toBe("b");
  expect(irgatThatStarted("app-app-app-chat-1-r1-r2-r3", roster)?.id).toBe("a");
  expect(irgatThatStarted("app-app-chat-1-x-req1-req2#2", roster)?.id).toBe("b");
});

it("needs a request after the parent and an app- prefix", () => {
  expect(irgatThatStarted("app-chat-1", roster)).toBeUndefined();
  expect(irgatThatStarted("app-app-chat-1", roster)).toBeUndefined();
  expect(irgatThatStarted("chat-1-req9", roster)).toBeUndefined();
  expect(irgatThatStarted("app-plain-req9", roster)).toBeUndefined();
});

it("stops after 8 hops", () => {
  const deep = `${"app-".repeat(9)}chat-1-r`;
  expect(irgatThatStarted(deep, roster)).toBeUndefined();
  expect(irgatThatStarted(`${"app-".repeat(8)}chat-1-r`, roster)?.id).toBe("a");
});

it("a removed Irgat's chats fail closed in Rust instead of losing their entries", async () => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
  const { id } = createIrgat();
  saveIrgatSessionId(id, "gone-chat");
  invoke.mockClear();
  removeIrgat(id);
  await vi.waitFor(() =>
    expect(invoke).toHaveBeenCalledWith("mail_sync_access", {
      entries: { "gone-chat": { mode: "none", accounts: [] } },
    }),
  );
  expect(invoke).toHaveBeenCalledWith("irgat_scope_set_session", {
    sessionId: "gone-chat",
    scope: expect.objectContaining({ irgatId: id, projects: [], allowTools: false }),
  });
  expect(invoke).not.toHaveBeenCalledWith("mail_remove_session_access", expect.anything());
  vi.unstubAllGlobals();
});
