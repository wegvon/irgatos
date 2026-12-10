// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newDefaultSession } from "../../features/sessions/model/session";
import {
  emptyTabVisitHistory,
  recordTabVisit,
} from "../../features/workspace/model/tabVisitHistory";
import { newTab } from "../../features/workspace/model/layout";
import { pathKey } from "../../shared/lib/paths";
import { useTabDeckNavigation } from "./useTabDeckNavigation";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

let root: Root | undefined;

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

const project = "/work/app";
const sessions = [1, 2, 3].map(() => newDefaultSession(project));
const tabs = sessions.map((session) => newTab(session.id));

function render(activeTabId: string, irgatViewId: string | null = null) {
  const activateTab = vi.fn();
  const commitTabVisit = vi.fn();
  let result!: ReturnType<typeof useTabDeckNavigation>;
  let visits = emptyTabVisitHistory(tabs[0].id);
  visits = recordTabVisit(visits, activeTabId);
  function Harness() {
    result = useTabDeckNavigation({
      tabs,
      tabsRef: { current: tabs },
      sessions,
      activeTabId,
      activeTabIdRef: { current: activeTabId },
      projectCwd: project,
      sidebarCwd: project,
      projectWorktree: undefined,
      navigationPins: { map: new Map(), revision: 0 },
      irgatViewIdRef: { current: irgatViewId },
      tabVisitRef: { current: visits },
      tabVisitFromHistoryRef: { current: false },
      commitTabVisit,
      activateTab,
    });
    return null;
  }
  root = createRoot(document.createElement("div"));
  act(() => root!.render(createElement(Harness)));
  return { result, activateTab, commitTabVisit };
}

it("cycles through the project's tabs and wraps at both ends", () => {
  const last = render(tabs[2].id);
  expect(last.result.deckProjectTabs.map((tab) => tab.id)).toEqual(
    tabs.map((tab) => tab.id),
  );
  last.result.onNext();
  expect(last.activateTab).toHaveBeenLastCalledWith(tabs[0].id);
  act(() => root?.unmount());

  const first = render(tabs[0].id);
  first.result.onPrev();
  expect(first.activateTab).toHaveBeenLastCalledWith(tabs[2].id);
  first.result.onActivate(-1);
  expect(first.activateTab).toHaveBeenLastCalledWith(tabs[2].id);
  first.result.onActivate(1);
  expect(first.activateTab).toHaveBeenLastCalledWith(tabs[1].id);
});

it("counts each worktree's open tabs for the switcher", () => {
  const { result } = render(tabs[0].id);
  expect(result.worktreeTabStats.get(pathKey(project))).toEqual({
    tabs: 3,
    busy: false,
  });
});

it("goes back to the tab visited before", () => {
  const { result, activateTab, commitTabVisit } = render(tabs[1].id);
  result.onVisitBack();
  expect(activateTab).toHaveBeenLastCalledWith(tabs[0].id);
  expect(commitTabVisit).toHaveBeenCalledTimes(1);
});

it("only returns to the current tab while an Irgat covers the workspace", () => {
  const { result, activateTab } = render(tabs[1].id, "irgat-session");
  result.onNext();
  result.onVisitBack();
  expect(activateTab.mock.calls).toEqual([[tabs[1].id], [tabs[1].id]]);
});
