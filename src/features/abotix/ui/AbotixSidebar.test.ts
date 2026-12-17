// @vitest-environment happy-dom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rememberRemoteProject } from "../../connections/model/remoteProjects";
import { createIrgat, irgatLook, listIrgats } from "../../irgats/model/irgat";
import {
  applyInterfaceStyle,
  applyThemePreference,
  saveThemePreference,
  type InterfaceStyle,
} from "../../settings/model/appearance";
import { toggleProjectPin } from "../../projects/model/recents";
import { FLEET_MODE_KEY } from "../model/navigation";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke: vi.fn(async (command: string) =>
    command === "remote_machines"
      ? [{ id: "m-ekin", name: "claude-ekin", endpoint: "ws://x", environmentId: "env-ekin" }]
      : null,
  ),
}));

// The classic sidebar is heavy; a stub shows which rail props it was given.
const classic = vi.hoisted(() => ({ props: undefined as Record<string, unknown> | undefined }));
vi.mock("../../../app/shell/Sidebar", () => ({
  Sidebar: (props: Record<string, unknown>) => {
    classic.props = props;
    return createElement("div", { "data-classic-sidebar": "" });
  },
}));
vi.mock("../../../app/lazySurfaces", () => ({ FleetView: () => null }));

const { AbotixSidebar, useAbotixWorkspacePanel } = await import("./AbotixSidebar");
const { WorkspaceSidebar } = await import("../../../app/ui/WorkspaceSidebar");

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  classic.props = undefined;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  applyInterfaceStyle("classic");
  vi.unstubAllGlobals();
});

const remotePath = (cwd: string) => rememberRemoteProject("env-ekin", { id: cwd, cwd } as never).key;

function baseProps() {
  return {
    cwd: "/work/app",
    open: false,
    sessions: [],
    busySessionIds: new Set<string>(),
    approvalSessionIds: new Set<string>(),
    status: "idle" as const,
    pending: false,
    onSelectSession: vi.fn(),
    onOpenFile: vi.fn(),
    tab: "sessions" as const,
    onTabChange: vi.fn(),
    filesSearchOpen: false,
    onFilesSearchOpenChange: vi.fn(),
    panel: { open: false, tab: "sessions" as const, onShow: vi.fn() },
  };
}

async function render(extra: Record<string, unknown> = {}) {
  const props = { ...baseProps(), ...extra };
  await act(async () => {
    root.render(createElement(AbotixSidebar, props as Parameters<typeof AbotixSidebar>[0]));
  });
  return props;
}

const q = (selector: string) => container.querySelector<HTMLElement>(selector);
const click = (selector: string) => act(() => q(selector)!.click());

describe("AbotixSidebar", () => {
  it("opens every Workspace page from its menu, Home / Fleet straight on Home", async () => {
    localStorage.setItem(FLEET_MODE_KEY, "goals");
    const open = {
      onOpenFleet: vi.fn(),
      onOpenMail: vi.fn(),
      onOpenNotes: vi.fn(),
      onOpenKanban: vi.fn(),
      onOpenIdeas: vi.fn(),
      onOpenFeed: vi.fn(),
      onOpenAutomations: vi.fn(),
      onOpenArtifacts: vi.fn(),
    };
    await render({ ...open, mailUnreadCount: 4, fleetNeedsYou: 2, fleetActive: true });
    const labels = [...container.querySelectorAll("[data-abx-nav]")].map((item) => item.getAttribute("data-abx-nav"));
    expect(labels).toEqual(["fleet", "mail", "notes", "board", "ideas", "feed", "automations", "reminders", "artifacts"]);
    expect(q('[data-abx-nav="fleet"]')!.getAttribute("aria-current")).toBe("page");
    expect(q('[data-abx-nav="fleet"]')!.textContent).toContain("2");
    expect(q('[data-abx-nav="mail"]')!.textContent).toContain("4");

    click('[data-abx-nav="fleet"]');
    expect(open.onOpenFleet).toHaveBeenCalledOnce();
    expect(localStorage.getItem(FLEET_MODE_KEY)).toBe("home");
    for (const [id, handler] of [
      ["mail", open.onOpenMail],
      ["notes", open.onOpenNotes],
      ["board", open.onOpenKanban],
      ["ideas", open.onOpenIdeas],
      ["feed", open.onOpenFeed],
      ["automations", open.onOpenAutomations],
    ] as const) {
      click(`[data-abx-nav="${id}"]`);
      expect(handler, id).toHaveBeenCalledOnce();
    }
    click('[data-abx-nav="artifacts"]');
    expect(open.onOpenArtifacts).toHaveBeenCalledWith(true);
  });

  it("lists the Irgats with their state and opens one on a click", async () => {
    const first = createIrgat();
    createIrgat();
    const irgats = {
      states: new Map([[first.id, { status: "working" as const }]]),
      onOpen: vi.fn(),
      onCreate: vi.fn(),
    };
    await render({ irgats });
    const rows = container.querySelectorAll("[data-abx-sb-irgat]");
    expect(rows).toHaveLength(2);
    const name = irgatLook(listIrgats()[0]).name;
    expect(rows[0].textContent).toContain(name);
    expect(rows[0].textContent).toContain("Working");
    act(() => rows[0].querySelector<HTMLButtonElement>(".abx-sb-row")!.click());
    expect(irgats.onOpen).toHaveBeenCalledWith(first.id);
    click('[data-abx-sb-section="irgats"] .abx-sb-add');
    expect(irgats.onCreate).toHaveBeenCalledOnce();
    // The options menu is reachable here too, with Delete.
    click(`[data-abx-sb-irgat-menu="${first.id}"]`);
    expect(document.body.querySelector('[role="menu"]')?.textContent).toContain("Delete");
  });

  it("groups local and remote projects per machine and selects one on a click", async () => {
    const remote = remotePath("/home/ekin/api");
    const onSelectProject = vi.fn();
    const props = await render({
      recents: [
        { path: "/work/app", openedAt: 2 },
        { path: remote, openedAt: 1 },
      ],
      onSelectProject,
      onOpenProject: vi.fn(),
      onRemoveProject: vi.fn(),
    });
    await act(async () => {});
    const machines = [...container.querySelectorAll("[data-abx-sb-machine]")].map((group) => group.querySelector(".abx-sb-grp")!.textContent);
    expect(machines[0]).toContain("This Mac");
    expect(machines[1]).toContain("claude-ekin");
    click(`[data-abx-sb-project="${remote}"]`);
    expect(onSelectProject).toHaveBeenCalledWith(remote);
    // The open project offers its Sessions / Explorer panel.
    click('[data-abx-sb-panel="files"]');
    expect(props.panel.onShow).toHaveBeenCalledWith("files");
    // The rail's project menu, with Archive and Delete, opens from the row.
    click('[data-abx-sb-project-menu="/work/app"]');
    const menu = document.body.querySelector('[role="menu"]')?.textContent ?? "";
    expect(menu).toContain("Archive");
    expect(menu).toContain("Delete");
  });

  it("re-orders the projects at once when one is pinned or unpinned", async () => {
    await render({
      recents: [
        { path: "/work/app", openedAt: 3 },
        { path: "/work/one", openedAt: 2 },
        { path: "/work/two", openedAt: 1 },
      ],
      onSelectProject: vi.fn(),
    });
    await act(async () => {});
    const order = () =>
      [...container.querySelectorAll('[data-abx-sb-machine="local"] [data-abx-sb-project]')].map(
        (row) => row.getAttribute("data-abx-sb-project"),
      );
    const before = order();
    expect(before.indexOf("/work/two")).toBeGreaterThan(0);
    await act(async () => toggleProjectPin("/work/two"));
    expect(order()[0]).toBe("/work/two");
    await act(async () => toggleProjectPin("/work/two"));
    expect(order()).toEqual(before);
  });

  it("lists free chats with their rename, pin and delete menu, and starts a new one", async () => {
    const chats = {
      rows: [{ id: "c1", title: "Trip plan", harness: "claude", model: "", pinned: false, updatedAt: 1, state: "idle", blank: false }],
      onSelect: vi.fn(),
      onNew: vi.fn(),
      onRename: vi.fn(),
      onPin: vi.fn(),
      onDelete: vi.fn(),
      onBoard: vi.fn(),
    };
    await render({ chats });
    const row = q('[data-free-chat-row="c1"]')!;
    act(() => row.querySelector("button")!.click());
    expect(chats.onSelect).toHaveBeenCalledWith("c1");
    act(() => {
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 5, clientY: 5 }));
    });
    const item = (label: string) =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((entry) => entry.textContent?.includes(label));
    expect(item("Rename")).toBeTruthy();
    expect(item("Delete")).toBeTruthy();
    act(() => item("Pin")!.click());
    expect(chats.onPin).toHaveBeenCalledWith("c1", true);
    click("[data-abx-sb-new]");
    expect(chats.onNew).toHaveBeenCalledOnce();
  });
});

describe("AbotixSidebar theme switch", () => {
  it("follows a theme chosen in Settings while it stays open", async () => {
    saveThemePreference("light");
    await render();
    expect(q("[data-abx-sb-theme]")!.textContent).toBe("Light");
    // Settings applies first, then saves.
    await act(async () => {
      applyThemePreference("dark");
      saveThemePreference("dark");
      await Promise.resolve();
    });
    expect(q("[data-abx-sb-theme]")!.textContent).toBe("Dark");
    click("[data-abx-sb-theme]");
    await act(async () => Promise.resolve());
    expect(q("[data-abx-sb-theme]")!.textContent).toBe("System");
  });
});

describe("AbotixSidebar title strip", () => {
  it("leaves back / forward to the compact title bar when it sits above", async () => {
    await render({ titleBarAbove: true });
    expect(q("[data-abx-sb-titlebar]")).toBeNull();
    await render({ titleBarAbove: false });
    expect(q("[data-abx-sb-titlebar]")).not.toBeNull();
  });
});

describe("useAbotixWorkspacePanel", () => {
  it("opens the panel on a tab and folds it on a second click of the same tab", async () => {
    let panel: ReturnType<typeof useAbotixWorkspacePanel> | undefined;
    function Probe() {
      const [tab, setTab] = useState<"sessions" | "files" | "changes">("sessions");
      panel = useAbotixWorkspacePanel(tab, setTab as never);
      return null;
    }
    await act(async () => root.render(createElement(Probe)));
    act(() => panel!.onShow("files"));
    expect(panel).toMatchObject({ open: true, tab: "files" });
    act(() => panel!.onShow("sessions"));
    expect(panel).toMatchObject({ open: true, tab: "sessions" });
    act(() => panel!.onShow("sessions"));
    expect(panel!.open).toBe(false);
  });

  it("follows each flip of the app's session-sidebar switch, starting folded", async () => {
    let panel: ReturnType<typeof useAbotixWorkspacePanel> | undefined;
    function Probe({ signal }: { signal: boolean }) {
      panel = useAbotixWorkspacePanel("sessions", () => undefined, signal);
      return null;
    }
    await act(async () => root.render(createElement(Probe, { signal: true })));
    expect(panel!.open).toBe(false);
    await act(async () => root.render(createElement(Probe, { signal: false })));
    expect(panel!.open).toBe(true);
    await act(async () => root.render(createElement(Probe, { signal: true })));
    expect(panel!.open).toBe(false);
  });
});

describe("WorkspaceSidebar", () => {
  function workspaceProps(settingsOpen = false) {
    const fn = () => vi.fn();
    return {
      sidebarCwd: "/work/app",
      sidebarTab: "sessions",
      setSidebarTab: fn(),
      sessionSidebarOpen: true,
      settingsOpen,
      recents: [],
      onSelectProject: fn(),
      pickProject: fn(),
      notesEnabled: true,
      freeChatList: [],
      workspaceNavigation: { pending: null, error: null },
      sessionReminders: { reminders: [], schedule: fn(), cancel: fn() },
      tabVisitNav: { canBack: false, canForward: false },
      kanbanSessions: { linkedIds: new Set() },
      projectArtifacts: { artifacts: [] },
      openSurface: Object.fromEntries(
        ["search", "inbox", "notes", "automations", "kanban", "fleet", "mail", "ideas", "feed", "chat"].map((key) => [key, fn()]),
      ),
      openSettings: fn(),
    } as unknown as Parameters<typeof WorkspaceSidebar>[0];
  }

  async function renderShell(look: InterfaceStyle, settingsOpen = false) {
    applyInterfaceStyle(look);
    await act(async () => {
      root.render(createElement(WorkspaceSidebar, workspaceProps(settingsOpen)));
    });
  }

  it("keeps the classic rail unchanged in Classic, v2 and Studio", async () => {
    for (const look of ["classic", "v2", "studio"] as const) {
      await renderShell(look);
      expect(q("[data-abotix-sidebar]"), look).toBeNull();
      expect(classic.props?.onSelectProject, look).toBeTypeOf("function");
      expect(classic.props?.open, look).toBe(true);
    }
  });

  it("draws the Abotix sidebar alone in Abotix, and the Abotix Settings rail for Settings", async () => {
    await renderShell("abotix");
    expect(q("[data-abotix-sidebar]")).not.toBeNull();
    expect(q("[data-abotix-settings-rail]")).toBeNull();
    // The classic sidebar stays mounted only for its Sessions panel, folded.
    expect(classic.props?.onSelectProject).toBeUndefined();
    expect(classic.props?.open).toBe(false);

    await renderShell("abotix", true);
    expect(q("[data-abotix-sidebar]")).toBeNull();
    expect(q("[data-abotix-settings-rail]")).not.toBeNull();
    // The classic Settings rail stays hidden behind the Abotix one.
    expect(classic.props?.onSelectProject).toBeUndefined();
  });

  it("keeps the classic Settings rail in Classic, v2 and Studio", async () => {
    for (const look of ["classic", "v2", "studio"] as const) {
      await renderShell(look, true);
      expect(q("[data-abotix-settings-rail]"), look).toBeNull();
      expect(classic.props?.onSelectProject, look).toBeTypeOf("function");
    }
  });
});
