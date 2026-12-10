// @vitest-environment happy-dom
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import {
  createIrgat,
  findIrgat,
  listIrgats,
  updateIrgat,
  type Irgat,
} from "../../features/irgats/model/irgat";
import {
  storedIrgatSessionMeta,
  storedIrgatSessionTitle,
} from "../../features/irgats/model/irgatStoredTitles";
import {
  newSession,
  type Session,
} from "../../features/sessions/model/session";
import { irgatRailSummary, useIrgatChats } from "./useIrgatChats";

const saved = vi.hoisted(() => ({
  rows: [] as { id: string }[],
  // Archived chats: listed only when asked for by id.
  archived: [] as { id: string }[],
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(
    async (command: string, args?: { idPrefix?: string | null }) => {
      if (command !== "session_list_recent") return null;
      const prefix = args?.idPrefix;
      return prefix
        ? [...saved.rows, ...saved.archived].filter((row) =>
            row.id.startsWith(prefix),
          )
        : saved.rows;
    },
  ),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn(async () => true) }));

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

it("shares stored chat titles and numbers a new chat past unloaded ones", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  const created = createIrgat(["/repo"]);
  updateIrgat(created.id, (current) => ({
    ...current,
    sessionId: "main",
    childSessionIds: ["c1", "c2"],
    archivedChildSessionIds: ["c0"],
  }));
  const row = (id: string, title: string, updatedAt: number) => ({
    ...session(id),
    title,
    updatedAt,
    createdAt: 0,
  });
  // c1 was renamed into "Chat 3"; neither child is loaded.
  saved.rows = [row("c1", "Chat 3", 10), row("c2", "Deploy", 20)];
  saved.archived = [row("c0", "Chat 4", 5)];
  const main = session("main");
  const sessionsRef = { current: [main] };
  let hook: ReturnType<typeof useIrgatChats> | undefined;
  function Probe() {
    hook = useIrgatChats({
      irgatRoster: listIrgats(),
      sessions: sessionsRef.current,
      sessionsRef,
      setSessions: () => undefined,
      replyCounts: new Map(),
      unseenFinishedIds: new Set(),
      irgatViewId: null,
      irgatViewIdRef: { current: null },
      ensureOpenSession: async () => main,
      onOpenIrgat: async () => undefined,
      onOpenBeside: () => undefined,
      onRemoveHistorySession: async () => true,
      onArchiveHistorySession: async () => true,
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => {
    root.render(createElement(Probe));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  expect(storedIrgatSessionMeta("c2")).toEqual({ title: "Deploy", updatedAt: 20 });
  expect(hook?.irgatStoredTitles.get("c1")).toBe("Chat 3");
  expect(storedIrgatSessionTitle("c0")).toBe("Chat 4");

  await act(async () => hook!.onCreateIrgatChat(created.id));
  const childId = findIrgat(created.id)!.childSessionIds![2];
  // 3 chats → starts at "Chat 4", held by the archived one, so "Chat 5".
  expect(sessionsRef.current.at(-1)?.title).toBe("Chat 5");
  expect(storedIrgatSessionTitle(childId)).toBe("Chat 5");

  await act(async () => hook!.onDeleteIrgatChat(created.id, "c2"));
  expect(storedIrgatSessionTitle("c2")).toBeUndefined();
  act(() => root.unmount());
});
