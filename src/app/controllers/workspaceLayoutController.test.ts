// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import {
  leafIds,
  newTab,
  splitPane,
  type FilePaneTab,
  type WorkspaceTab,
} from "../../features/workspace/model/layout";
import {
  newSession,
  type Block,
  type Session,
} from "../../features/sessions/model/session";

vi.mock("@tauri-apps/plugin-dialog", async (original) => ({
  ...(await original<object>()),
  ask: vi.fn(async () => true),
}));

import {
  closeOtherWorkspaceFiles,
  closeWorkspaceTabs,
  dropOpenFiles,
  filesInWorkspaceTabs,
  isBlankWorkspaceTab,
  openSessionIds,
  titleTabsEqual,
  toTitleTab,
  type CloseOtherWorkspaceFilesContext,
  type CloseWorkspaceTabsContext,
} from "./workspaceLayoutController";

const file = (id: string, path = `/repo/${id}.ts`): FilePaneTab => ({
  id,
  path,
  cwd: "/repo",
});

function chat(id: string, blocks: Block[] = []): Session {
  return { ...newSession("claude", "/repo"), id, blocks };
}

/** A tab with the session beside an editor pane holding `files`. */
function tabWithEditor(sessionId: string, files: FilePaneTab[]): WorkspaceTab {
  const tab = newTab(sessionId);
  return {
    ...tab,
    layout: splitPane(tab.layout, sessionId, "right", "editor"),
    focusedId: "editor",
    editorPanes: [{ id: "editor", files, activeFileId: files[0]?.id ?? "" }],
  };
}

describe("tab helpers", () => {
  it("lists the sessions and files open in tabs", () => {
    const one = newTab("a");
    const two = tabWithEditor("b", [file("f1"), file("f2")]);
    expect([...openSessionIds([one, two])]).toEqual(["a", "b", "editor"]);
    expect(filesInWorkspaceTabs([one, two]).map((entry) => entry.id)).toEqual([
      "f1",
      "f2",
    ]);
  });

  it("tells a blank tab from one with a chat or files", () => {
    const blank = chat("a");
    const used = chat("b", [{ id: "u", role: "user", text: "hi" } as Block]);
    expect(isBlankWorkspaceTab(newTab("a"), [blank, used])).toBe(true);
    expect(isBlankWorkspaceTab(newTab("b"), [blank, used])).toBe(false);
    expect(isBlankWorkspaceTab(tabWithEditor("a", [file("f")]), [blank])).toBe(
      false,
    );
  });

  it("drops closed files and their emptied pane", () => {
    const tab = tabWithEditor("a", [file("f1"), file("f2")]);
    const partly = dropOpenFiles(tab, (path) => path.endsWith("f1.ts"));
    expect(partly.editorPanes[0]).toMatchObject({
      files: [{ id: "f2" }],
      activeFileId: "f2",
    });
    const emptied = dropOpenFiles(tab, () => true);
    expect(emptied.editorPanes).toEqual([]);
    expect(leafIds(emptied.layout)).toEqual(["a"]);
    expect(emptied.focusedId).toBe("a");
  });

  it("names a tab for the title bar and compares it by content", () => {
    const tab = tabWithEditor("a", [file("f1")]);
    const sessions = [{ ...chat("a"), title: "Fix the build" }];
    const title = toTitleTab(tab, sessions, new Set(["f1"]), new Set());
    expect(title).toMatchObject({
      id: tab.id,
      title: "Fix the build",
      files: ["f1.ts"],
      dirty: true,
      multiPane: true,
      fileFocused: true,
    });
    expect(titleTabsEqual([title], [{ ...title }])).toBe(true);
    expect(titleTabsEqual([title], [{ ...title, dirty: false }])).toBe(false);
  });
});

describe("closeWorkspaceTabs", () => {
  function context(tabs: WorkspaceTab[], activeTabId: string) {
    return {
      tabsRef: { current: tabs },
      dirtyFilesRef: { current: new Set<string>() },
      sessionsRef: { current: [chat("a"), chat("b")] },
      persistSession: vi.fn(),
      setDirtyFiles: vi.fn(),
      setTabs: vi.fn(),
      activeTabIdRef: { current: activeTabId },
      activateTab: vi.fn(),
      refreshHistory: vi.fn(async () => undefined),
      sidebarCwd: "/repo",
    } satisfies CloseWorkspaceTabsContext;
  }

  it("saves the closing chats and moves to the fallback tab", () => {
    const closing = newTab("a");
    const fallback = newTab("b");
    const ctx = context([closing, fallback], closing.id);
    closeWorkspaceTabs(ctx, [closing.id], fallback.id, { confirmed: true });
    expect(ctx.persistSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: "a" }),
    );
    const update = ctx.setTabs.mock.calls[0][0] as (
      tabs: WorkspaceTab[],
    ) => WorkspaceTab[];
    expect(update([closing, fallback])).toEqual([fallback]);
    expect(ctx.activateTab).toHaveBeenCalledWith(fallback.id);
    expect(ctx.refreshHistory).toHaveBeenCalledWith("/repo");
  });

  it("does nothing without a fallback that stays open", () => {
    const closing = newTab("a");
    const ctx = context([closing], closing.id);
    closeWorkspaceTabs(ctx, [closing.id], closing.id, { confirmed: true });
    expect(ctx.setTabs).not.toHaveBeenCalled();
  });
});

it("closes the other clean files of a pane", () => {
  const tab = tabWithEditor("a", [file("f1"), file("f2"), file("f3")]);
  const ctx = {
    tabsRef: { current: [tab] },
    dirtyFilesRef: { current: new Set<string>() },
    setTabs: vi.fn(),
    setDirtyFiles: vi.fn(),
  } satisfies CloseOtherWorkspaceFilesContext;
  closeOtherWorkspaceFiles(ctx, "editor", "f2");
  const calls = ctx.setTabs.mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  const update = calls[calls.length - 1][0];
  const next =
    typeof update === "function" ? update([tab]) : (update as WorkspaceTab[]);
  expect(next[0].editorPanes[0].files.map((entry) => entry.id)).toEqual(["f2"]);
});
