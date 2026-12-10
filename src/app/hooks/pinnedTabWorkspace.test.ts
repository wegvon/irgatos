import { describe, expect, it } from "vitest";
import {
  newSession,
  type Session,
} from "../../features/sessions/model/session";
import type {
  LayoutNode,
  WorkspaceTab,
} from "../../features/workspace/model/layout";
import { pinnedTabWorkspace } from "./pinnedTabWorkspace";

const session = (id: string, fields: Partial<Session> = {}): Session => ({
  ...newSession("claude", "/repo"),
  id,
  ...fields,
});

const tab = (id: string, layout: LayoutNode): WorkspaceTab => ({
  kind: "session",
  id,
  layout,
  focusedId: layout.type === "leaf" ? layout.id : "",
  editorPanes: [],
  terminalPanes: [],
});

const split = (...ids: string[]): LayoutNode => ({
  type: "split",
  id: "split",
  dir: "right",
  children: ids.map((id) => ({ type: "leaf", id })),
  sizes: ids.map(() => 1 / ids.length),
});

describe("pinnedTabWorkspace", () => {
  const sessions = [
    session("main", { cwd: "/repo" }),
    session("feature", { cwd: "/repo", worktreeCwd: "/trees/a" }),
  ];

  it("prefers the workspace the tab itself is pinned to", () => {
    const pins = new Map([
      ["t1", "/pinned/tab"],
      ["main", "/pinned/session"],
    ]);
    expect(pinnedTabWorkspace(pins, tab("t1", split("main")), sessions)).toBe(
      "/pinned/tab",
    );
  });

  it("falls back to the first pinned session in the tab's layout", () => {
    const pins = new Map([["feature", "/pinned/feature"]]);
    expect(
      pinnedTabWorkspace(pins, tab("t1", split("main", "feature")), sessions),
    ).toBe("/pinned/feature");
  });

  it("uses the sessions' worktree when nothing is pinned", () => {
    const pins = new Map<string, string>();
    expect(
      pinnedTabWorkspace(pins, tab("t1", split("feature", "main")), sessions),
    ).toBe("/trees/a");
    expect(
      pinnedTabWorkspace(pins, tab("t2", { type: "leaf", id: "main" }), sessions),
    ).toBe("/repo");
  });

  it("returns null for a tab with no pin and no working copy", () => {
    expect(
      pinnedTabWorkspace(
        new Map(),
        tab("t1", { type: "leaf", id: "missing" }),
        sessions,
      ),
    ).toBeNull();
  });
});
