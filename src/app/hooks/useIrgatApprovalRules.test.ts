// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
import {
  createIrgat,
  findIrgat,
  listIrgats,
  saveIrgatSessionId,
} from "../../features/irgats/model/irgat";
import { saveIrgatRules } from "../../features/irgats/model/irgatRules";
import type { Block, Session } from "../../features/sessions/model/session";
import { newRuledApprovals } from "./useIrgatApprovalRules";

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
});
afterEach(() => vi.unstubAllGlobals());

const approval = (id: string, requestId: number, decided = false): Block => ({
  id,
  role: "tool",
  text: "uptime",
  tool: { title: "uptime", kind: "execute" },
  approval: { requestId, ...(decided ? { decided: "allow" } : {}) },
});

function setup() {
  const irgat = createIrgat([]);
  saveIrgatSessionId(irgat.id, "chat");
  saveIrgatRules(irgat.id, { execute: "allow" });
  expect(findIrgat(irgat.id)?.rules).toEqual({ execute: "allow" });
  return (blocks: Block[]) => [{ id: "chat", blocks } as unknown as Session];
}

it("answers a second approval with the same request id after a respawn", () => {
  const chat = setup();
  const answered = new Set<string>();
  const ids = (sessions: Session[]) =>
    newRuledApprovals(sessions, answered, listIrgats(), undefined).map((due) => [
      due.block.id,
      due.decision,
    ]);
  expect(ids(chat([approval("b1", 1)]))).toEqual([["b1", "allow"]]);
  // The same render again: answered once only.
  expect(ids(chat([approval("b1", 1)]))).toEqual([]);
  // The process restarted and numbers its requests from 1 again.
  expect(ids(chat([approval("b1", 1, true), approval("b2", 1)]))).toEqual([["b2", "allow"]]);
});

it("forgets blocks that are no longer waiting", () => {
  const chat = setup();
  const answered = new Set<string>(["gone", "b1"]);
  newRuledApprovals(chat([approval("b1", 1)]), answered, listIrgats(), undefined);
  expect([...answered]).toEqual(["b1"]);
});
