import { describe, expect, it } from "vitest";
import type { SessionSummary } from "../../../features/sessions/data/sessionStore";
import type { SessionFolder } from "../../../features/sessions/model/sessionFolders";
import type { SessionReminder } from "../../../features/sessions/model/sessionReminders";
import { buildSessionMenuItems, sessionMenuTarget } from "./sessionMenu";

const session = (id: string, extra: Partial<SessionSummary> = {}): SessionSummary => ({
  id,
  cwd: "/p",
  harness: "claude",
  model: "",
  runtimeMode: "supervised",
  title: id,
  createdAt: 0,
  updatedAt: 0,
  ...extra,
} as SessionSummary);

const reminder = (sessionId: string, dueAt: number) =>
  ({ sessionId, dueAt, firedAt: null, title: sessionId, harness: "claude" }) as SessionReminder;

const folders: SessionFolder[] = [
  { id: "f1", name: "Work", sessionIds: ["a"], collapsed: false },
];

const allowAll = {
  sessionFolders: folders,
  canOpenBeside: true,
  canCancelReminders: true,
  canSetReminders: true,
  canPin: true,
  canRename: true,
  canLinkWorkItem: true,
  canShowOnBoard: true,
  canArchive: true,
  canDelete: true,
};

const ids = (items: ReturnType<typeof buildSessionMenuItems>) =>
  items.flatMap((item) => (item.kind === "item" ? [item.id] : []));

describe("sessionMenuTarget", () => {
  it("is empty while no menu is open", () => {
    const target = sessionMenuTarget({
      selectedSessionIds: new Set(),
      navigationIds: [],
      listedSessions: [],
      reminders: [],
      sessionFolders: folders,
    });
    expect(target.sessionIds).toEqual([]);
    expect(target.allPinned).toBe(false);
  });

  it("acts on the whole selection when the clicked card is in it", () => {
    const target = sessionMenuTarget({
      sessionId: "b",
      selectedSessionIds: new Set(["a", "b"]),
      navigationIds: ["a", "b", "c"],
      listedSessions: [session("a", { pinned: true }), session("b", { pinned: true })],
      reminders: [reminder("a", 5), reminder("b", 5)],
      sessionFolders: folders,
    });
    expect(target.sessionIds).toEqual(["a", "b"]);
    expect(target.multiple).toBe(true);
    expect(target.allPinned).toBe(true);
    expect(target.reminderTimes).toEqual([5]);
    expect(target.canRemoveFromFolders).toBe(true);
  });
});

describe("buildSessionMenuItems", () => {
  it("offers single-session actions and folder entries", () => {
    const target = sessionMenuTarget({
      sessionId: "a",
      selectedSessionIds: new Set(),
      navigationIds: ["a"],
      listedSessions: [session("a")],
      reminders: [],
      sessionFolders: folders,
    });
    expect(ids(buildSessionMenuItems(target, allowAll))).toEqual([
      "beside",
      "pin",
      "rename",
      "copy-session-id",
      "link-work-item",
      "board",
      "reminder",
      "folder-new",
      "folder-add:f1",
      "folder-remove",
      "archive",
      "delete",
    ]);
  });

  it("drops single-only and unwired actions for a multi-selection", () => {
    const target = sessionMenuTarget({
      sessionId: "a",
      selectedSessionIds: new Set(["a", "b"]),
      navigationIds: ["a", "b"],
      listedSessions: [session("a"), session("b")],
      reminders: [],
      sessionFolders: [],
    });
    const items = buildSessionMenuItems(target, {
      ...allowAll,
      sessionFolders: [],
      canArchive: false,
      canDelete: false,
    });
    expect(ids(items)).toEqual(["pin", "reminder", "folder-new"]);
  });
});
