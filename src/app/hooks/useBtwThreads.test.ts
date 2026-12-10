import { expect, it, vi } from "vitest";
import {
  newSession,
  type BtwThread,
  type Session,
} from "../../features/sessions/model/session";
import { withBtwThreadUpdate, withoutBtwThread } from "./useBtwThreads";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

const thread = (
  id: string,
  status: BtwThread["status"] = "ready",
): BtwThread => ({
  id,
  sourceEndBlockId: "a1",
  createdAt: 1,
  updatedAt: 1,
  status,
  messages: [],
});

function withTurn(threads?: BtwThread[]): Session {
  return {
    ...newSession("claude", "/repo"),
    blocks: [
      { id: "u1", role: "user", text: "hi", btwThreads: threads },
      { id: "a1", role: "assistant", text: "hello" },
    ],
  };
}

it("appends a new side thread and replaces an existing one", () => {
  const session = withTurn();
  const other = withTurn();
  const added = withBtwThreadUpdate(
    [session, other],
    session.id,
    "u1",
    "t1",
    () => thread("t1", "running"),
  );
  expect(added?.updated.blocks[0].btwThreads).toEqual([
    thread("t1", "running"),
  ]);
  expect(added?.next[1]).toBe(other);

  const replaced = withBtwThreadUpdate(
    added!.next,
    session.id,
    "u1",
    "t1",
    (current) => (current ? { ...current, status: "ready" } : undefined),
  );
  expect(replaced?.updated.blocks[0].btwThreads).toEqual([thread("t1")]);
});

it("changes nothing for a missing user block or a declined update", () => {
  const session = withTurn();
  expect(
    withBtwThreadUpdate([session], session.id, "a1", "t1", () => thread("t1")),
  ).toBeNull();
  expect(
    withBtwThreadUpdate([session], session.id, "u1", "t1", () => undefined),
  ).toBeNull();
  expect(
    withBtwThreadUpdate([session], "missing", "u1", "t1", () => thread("t1")),
  ).toBeNull();
});

it("removes a side thread and drops the empty list", () => {
  const session = withTurn([thread("t1"), thread("t2")]);
  const one = withoutBtwThread([session], session.id, "u1", "t1");
  expect(one?.updated.blocks[0].btwThreads).toEqual([thread("t2")]);
  const none = withoutBtwThread(one!.next, session.id, "u1", "t2");
  expect(none?.updated.blocks[0].btwThreads).toBeUndefined();
  expect(withoutBtwThread(none!.next, session.id, "u1", "t2")).toBeNull();
});
