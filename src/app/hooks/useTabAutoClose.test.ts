// @vitest-environment happy-dom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  newSession,
  type Session,
} from "../../features/sessions/model/session";
import {
  newTab,
  type WorkspaceTab,
} from "../../features/workspace/model/layout";
import { orchestrator } from "../../features/orchestration/model/orchestration";
import { useTabAutoClose } from "./useTabAutoClose";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const DAY = 24 * 60 * 60 * 1000;

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function chat(id: string, ageMs: number | null): Session {
  return {
    ...newSession("cursor", "/alpha"),
    id,
    blocks:
      ageMs == null
        ? []
        : [{ id: `${id}-u`, role: "user", text: id, startedAt: Date.now() - ageMs }],
  };
}

function tabOf(session: Session): WorkspaceTab {
  return { ...newTab(session.id), id: `tab-${session.id}` };
}

function Harness({
  tabs,
  sessions,
  activeTabId,
  onCloseTabs,
}: {
  tabs: WorkspaceTab[];
  sessions: Session[];
  activeTabId: string;
  onCloseTabs: (ids: string[], fallback: string, opts?: object) => void;
}) {
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;
  const openingSessionIds = useRef(new Set<string>());
  const remoteRunningRef = useRef(new Map());
  const notice = useTabAutoClose({
    tabs,
    activeTabId,
    tabsRef,
    sessionsRef,
    activeTabIdRef,
    unseenFinishedIds: new Set(),
    openingSessionIds,
    remoteRunningRef,
    onCloseTabs,
  });
  return notice ?? null;
}

describe("useTabAutoClose", () => {
  it("tidies restored idle tabs at startup without touching the active one", () => {
    const sessions = [chat("old", 3 * DAY), chat("fresh", 60_000), chat("active", 0)];
    const tabs = sessions.map(tabOf);
    const onCloseTabs = vi.fn();
    act(() =>
      root.render(
        createElement(Harness, {
          tabs,
          sessions,
          activeTabId: "tab-active",
          onCloseTabs,
        }),
      ),
    );
    expect(onCloseTabs).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(3000));
    expect(onCloseTabs).toHaveBeenCalledWith(["tab-old"], "tab-active", {
      confirmed: true,
    });
  });

  it("keeps a blank tab created during this run but drops a restored one", () => {
    const sessions = [chat("restored", null), chat("active", 0)];
    const tabs = sessions.map(tabOf);
    const onCloseTabs = vi.fn();
    const render = (nextTabs: WorkspaceTab[], nextSessions: Session[]) =>
      act(() =>
        root.render(
          createElement(Harness, {
            tabs: nextTabs,
            sessions: nextSessions,
            activeTabId: "tab-active",
            onCloseTabs,
          }),
        ),
      );
    localStorage.setItem("irgat.tabAutoClose", "8h");
    render(tabs, sessions);
    const created = chat("created", null);
    render([...tabs, tabOf(created)], [...sessions, created]);
    act(() => vi.advanceTimersByTime(3000));
    expect(onCloseTabs).toHaveBeenCalledWith(["tab-restored"], "tab-active", {
      confirmed: true,
    });
  });

  it("says so when one sweep closes five or more tabs", () => {
    const old = Array.from({ length: 6 }, (_, i) => chat(`o${i}`, 3 * DAY));
    const sessions = [...old, chat("active", 0)];
    act(() =>
      root.render(
        createElement(Harness, {
          tabs: sessions.map(tabOf),
          sessions,
          activeTabId: "tab-active",
          onCloseTabs: vi.fn(),
        }),
      ),
    );
    act(() => vi.advanceTimersByTime(3000));
    expect(document.body.textContent).toContain(
      "Closed 6 idle tabs. Their chats are still in the sidebar.",
    );
  });

  it("says so when a sweep closes a single tab", () => {
    const sessions = [chat("old", 3 * DAY), chat("active", 0)];
    act(() =>
      root.render(
        createElement(Harness, {
          tabs: sessions.map(tabOf),
          sessions,
          activeTabId: "tab-active",
          onCloseTabs: vi.fn(),
        }),
      ),
    );
    act(() => vi.advanceTimersByTime(3000));
    expect(document.body.textContent).toContain(
      "Closed 1 idle tab. Its chat is still in the sidebar.",
    );
  });

  it("keeps the tabs of a running orchestration's workers", () => {
    vi.spyOn(orchestrator, "snapshot").mockReturnValue([
      { status: "active", leadId: "lead", tasks: [{ sessionId: "worker" }] },
    ] as never);
    const sessions = [chat("worker", 3 * DAY), chat("old", 3 * DAY), chat("active", 0)];
    const onCloseTabs = vi.fn();
    act(() =>
      root.render(
        createElement(Harness, {
          tabs: sessions.map(tabOf),
          sessions,
          activeTabId: "tab-active",
          onCloseTabs,
        }),
      ),
    );
    act(() => vi.advanceTimersByTime(3000));
    expect(onCloseTabs).toHaveBeenCalledWith(["tab-old"], "tab-active", {
      confirmed: true,
    });
  });

  it("does nothing when turned off", () => {
    localStorage.setItem("irgat.tabAutoClose", "off");
    const sessions = [chat("old", 30 * DAY), chat("active", 0)];
    const onCloseTabs = vi.fn();
    act(() =>
      root.render(
        createElement(Harness, {
          tabs: sessions.map(tabOf),
          sessions,
          activeTabId: "tab-active",
          onCloseTabs,
        }),
      ),
    );
    act(() => vi.advanceTimersByTime(10 * 60 * 1000));
    expect(onCloseTabs).not.toHaveBeenCalled();
  });
});
