import { expect, it, vi } from "vitest";
import type { Irgat } from "../../features/irgats/model/irgat";
import {
  newSession,
  type Session,
} from "../../features/sessions/model/session";
import { irgatRailSummary } from "./useIrgatChats";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

const irgat = (fields: Partial<Irgat>) => ({ id: "i1", ...fields }) as Irgat;
const session = (id: string, fields: Partial<Session> = {}): Session => ({
  ...newSession("claude", "/repo"),
  id,
  ...fields,
});

it("counts unread chats, not replies, and skips the chat on screen", () => {
  const roster = [irgat({ sessionId: "main", childSessionIds: ["c1", "c2"] })];
  const sessions = [session("main"), session("c1"), session("c2")];
  const replies = new Map([
    ["c1", 40],
    ["c2", 3],
  ]);
  expect(
    irgatRailSummary(roster, sessions, replies, new Set(), null).alerts.get(
      "i1",
    ),
  ).toEqual({ needsYou: 0, unread: 2 });
  expect(
    irgatRailSummary(roster, sessions, replies, new Set(), "c1").alerts.get(
      "i1",
    ),
  ).toEqual({ needsYou: 0, unread: 1 });
});

it("raises no badge for archived chats and shows the busy chat's state", () => {
  const roster = [
    irgat({
      sessionId: "main",
      childSessionIds: ["c1"],
      archivedChildSessionIds: ["old"],
    }),
  ];
  const sessions = [
    session("main"),
    session("c1", { busy: true }),
    session("old"),
  ];
  const summary = irgatRailSummary(
    roster,
    sessions,
    new Map(),
    new Set(["old"]),
    null,
  );
  expect(summary.alerts.has("i1")).toBe(false);
  expect(summary.states.get("i1")?.status).not.toBe("needs-you");
});

it("leaves an Irgat with no open chats out", () => {
  const summary = irgatRailSummary(
    [irgat({ sessionId: "gone" })],
    [],
    new Map(),
    new Set(),
    null,
  );
  expect(summary.states.size).toBe(0);
  expect(summary.alerts.size).toBe(0);
});
