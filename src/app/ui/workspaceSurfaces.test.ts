import { describe, expect, it } from "vitest";
import { newSession, type Session } from "../../features/sessions/model/session";
import type { LayoutNode } from "../../features/workspace/model/layout";
import { isShownInMainArea, pickDockedProjectChat } from "./dockedSurface";
import { stackedNoticeTop } from "./WorkspaceOverlays";

const session = (id: string, fields: Partial<Session> = {}): Session => ({
  ...newSession("claude", "/repo"),
  id,
  ...fields,
});

const split: LayoutNode = {
  type: "split",
  id: "split",
  dir: "right",
  sizes: [0.5, 0.5],
  children: [
    { type: "leaf", id: "a" },
    { type: "leaf", id: "b" },
  ],
};

describe("isShownInMainArea", () => {
  const view = { pageOpen: false, irgatViewId: null, activeLayout: split };

  it("finds a chat among the active tab's panes", () => {
    expect(isShownInMainArea("b", view)).toBe(true);
    expect(isShownInMainArea("c", view)).toBe(false);
  });

  it("is false while a workspace page covers the main area", () => {
    expect(isShownInMainArea("a", { ...view, pageOpen: true })).toBe(false);
  });

  it("only counts the Irgat's chat while an Irgat is in front", () => {
    const irgat = { ...view, irgatViewId: "irgat" };
    expect(isShownInMainArea("irgat", irgat)).toBe(true);
    expect(isShownInMainArea("a", irgat)).toBe(false);
  });

  it("is false without an active tab", () => {
    expect(isShownInMainArea("a", { ...view, activeLayout: undefined })).toBe(false);
  });
});

describe("pickDockedProjectChat", () => {
  const sessions = [
    session("old"),
    session("busy", { busy: true }),
    session("new"),
    session("other", { cwd: "/elsewhere" }),
    session("ask", { inboxAsk: {} } as unknown as Partial<Session>),
    session("temp", { ephemeral: true }),
  ];

  it("lists the project's own chats only", () => {
    const { choices } = pickDockedProjectChat(sessions, "/repo", undefined);
    expect(choices.map((entry) => entry.id)).toEqual(["old", "busy", "new"]);
  });

  it("shows the picked chat, else a busy one, else the newest", () => {
    expect(pickDockedProjectChat(sessions, "/repo", "old").chosen?.id).toBe("old");
    expect(pickDockedProjectChat(sessions, "/repo", "gone").chosen?.id).toBe("busy");
    const idle = sessions.filter((entry) => entry.id !== "busy");
    expect(pickDockedProjectChat(idle, "/repo", undefined).chosen?.id).toBe("new");
  });

  it("has nothing to show for a project without chats", () => {
    expect(pickDockedProjectChat(sessions, "/empty", undefined)).toEqual({
      choices: [],
      chosen: undefined,
    });
  });
});

describe("stackedNoticeTop", () => {
  it("starts 12px down and skips notices that are not shown", () => {
    expect(stackedNoticeTop([])).toBe(12);
    expect(stackedNoticeTop([0, 0])).toBe(12);
  });

  it("adds each shown notice above with an 8px gap", () => {
    expect(stackedNoticeTop([40])).toBe(60);
    expect(stackedNoticeTop([40, 0, 20])).toBe(88);
  });
});
