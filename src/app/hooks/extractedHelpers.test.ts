import { describe, expect, it, vi } from "vitest";
import {
  newSession,
  type Block,
  type Session,
} from "../../features/sessions/model/session";
import type { KanbanCard } from "../../features/kanban/model/kanban";
import type { WorkspaceTab } from "../../features/workspace/model/layout";
import {
  foregroundSurface,
  isForegroundSession,
  type ForegroundViews,
} from "./useSessionEventQueues";
import { approvalSessionIdsOf, busySessionIdsOf } from "./useSessionStatus";
import { usageProvidersFor } from "./useProviderSignIn";
import { describeMailSession } from "./useMailChats";
import { cardRunPrompt } from "./useIrgatChildChats";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

const session = (id: string, fields: Partial<Session> = {}): Session => ({
  ...newSession("claude", "/repo"),
  id,
  ...fields,
});

const closed: ForegroundViews = {
  searchViewOpen: false,
  inboxViewOpen: false,
  notesViewOpen: false,
  automationsViewOpen: false,
  kanbanViewOpen: false,
  fleetViewOpen: false,
  mailViewOpen: false,
  ideasViewOpen: false,
  feedViewOpen: false,
  chatViewOpen: false,
  settingsOpen: false,
  irgatViewId: null,
  inboxAskSessionId: undefined,
  freeChatId: undefined,
  shownIrgatSessionId: undefined,
};

describe("foregroundSurface", () => {
  it("shows the workspace when no view covers it", () => {
    expect(foregroundSurface(closed)).toEqual({
      workspaceVisible: true,
      standaloneSessionId: undefined,
      sideSessionId: undefined,
    });
  });

  it("puts an Irgat's chat and its shown session in front", () => {
    expect(
      foregroundSurface({ ...closed, irgatViewId: "i", shownIrgatSessionId: "s" }),
    ).toEqual({
      workspaceVisible: false,
      standaloneSessionId: "i",
      sideSessionId: "s",
    });
  });

  it("prefers the inbox ask, then the free chat unless settings cover it", () => {
    expect(
      foregroundSurface({
        ...closed,
        inboxViewOpen: true,
        inboxAskSessionId: "ask",
        chatViewOpen: true,
        freeChatId: "chat",
      }).standaloneSessionId,
    ).toBe("ask");
    expect(
      foregroundSurface({ ...closed, chatViewOpen: true, freeChatId: "chat" })
        .standaloneSessionId,
    ).toBe("chat");
    expect(
      foregroundSurface({
        ...closed,
        chatViewOpen: true,
        freeChatId: "chat",
        settingsOpen: true,
      }).standaloneSessionId,
    ).toBeUndefined();
  });
});

describe("isForegroundSession", () => {
  const tab = {
    layout: { type: "leaf", id: "a" },
    editorPanes: [
      {
        activeFileId: "f1",
        files: [
          { id: "f1", agent: { sessionId: "worker" } },
          { id: "f2", agent: { sessionId: "hidden" } },
        ],
      },
    ],
  } as unknown as WorkspaceTab;

  it("counts the tab's panes and its focused agent tab", () => {
    const surface = foregroundSurface(closed);
    expect(isForegroundSession(surface, tab, "a")).toBe(true);
    expect(isForegroundSession(surface, tab, "worker")).toBe(true);
    expect(isForegroundSession(surface, tab, "hidden")).toBe(false);
  });

  it("ignores the tab while a view covers the workspace", () => {
    const surface = foregroundSurface({ ...closed, notesViewOpen: true });
    expect(isForegroundSession(surface, tab, "a")).toBe(false);
  });
});

describe("session status sets", () => {
  it("adds the orchestration lead of a busy worker", () => {
    const ids = busySessionIdsOf([
      session("w", { busy: true, orchestrationLeadId: "lead" }),
      session("idle"),
    ]);
    expect([...ids].sort()).toEqual(["lead", "w"]);
  });

  it("lists sessions waiting on a question", () => {
    const waiting = session("q", {
      pendingQuestion: {} as Session["pendingQuestion"],
    });
    expect([...approvalSessionIdsOf([waiting, session("x")])]).toEqual(["q"]);
  });
});

it("shows usage only for providers that report it", () => {
  expect(usageProvidersFor("claude")).toEqual(["claude"]);
  expect(usageProvidersFor(undefined)).toEqual([]);
});

describe("describeMailSession", () => {
  const block = (fields: Partial<Block>) =>
    ({ id: crypto.randomUUID(), text: "", ...fields }) as Block;

  it("reports the last reply and a final error", () => {
    const open = session("m", {
      title: "Mail: hi",
      blocks: [
        block({ role: "assistant", text: "Draft saved" }),
        block({ role: "system", notice: "error", text: " Failed \n" }),
      ],
    });
    expect(describeMailSession(open, undefined)).toMatchObject({
      title: "Mail: hi",
      busy: false,
      reply: "Draft saved",
      error: "Failed",
    });
  });

  it("falls back to the saved title, else nothing", () => {
    expect(
      describeMailSession(undefined, { id: "m", title: "Saved" } as never),
    ).toEqual({ title: "Saved", busy: false });
    expect(describeMailSession(undefined, undefined)).toBeUndefined();
  });
});

it("writes a card's notes and checklist into its run prompt", () => {
  const card = {
    title: "Ship it",
    notes: " soon ",
    checklist: [
      { text: "test", done: true },
      { text: "tag", done: false },
    ],
  } as KanbanCard;
  const prompt = cardRunPrompt(card, "~");
  expect(prompt).toContain("Get this card done: “Ship it”.");
  expect(prompt).toContain("General board");
  expect(prompt).toContain("The card's own notes:\n\nsoon");
  expect(prompt).toContain("- [x] test\n- [ ] tag");
});
