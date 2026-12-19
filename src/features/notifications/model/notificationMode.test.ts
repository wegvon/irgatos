// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  allowsGlobalNotification,
  clearFocusSummary,
  FOCUS_HELD_MAX,
  focusSummaryLine,
  formatFocusRemaining,
  isFocusActive,
  loadNotificationModeState,
  recordFocusSuppressed,
  setNotificationMode,
  startFocusMode,
  stopFocusMode,
  subscribeNotificationMode,
} from "./notificationMode";
import type { NotificationSubject } from "./notificationPreferences";
import {
  announceSessionFinished,
  notifyProjectActivity,
  notifySession,
  setWindowFocused,
} from "./notifications";
import { newSession } from "../../sessions/model/session";
import { recordStaffChat } from "../../team-portal/model/teamPortalSessionStore";
import {
  announceUpdateAvailable,
  playCue,
  resetSoundCues,
} from "../../settings/model/sounds";

const { invoke, play, main } = vi.hoisted(() => ({
  invoke: vi.fn(),
  play: vi.fn(),
  main: { id: undefined as string | undefined },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("cuelume", () => ({ play, setEnabled: vi.fn(), setVolume: vi.fn() }));
vi.mock("../../irgats/model/mainIrgat", () => ({
  mainIrgatId: () => main.id,
}));

const subject = (
  category: NotificationSubject["category"],
  projectId = "local:/work/app",
): NotificationSubject => ({ projectId, category });

const banners = () =>
  invoke.mock.calls.filter(([command]) => command === "show_notification");
const pushes = () =>
  invoke.mock.calls.filter(([command]) => command === "web_push_send");

beforeEach(() => {
  localStorage.clear();
  invoke.mockReset();
  invoke.mockResolvedValue(undefined);
  play.mockClear();
  main.id = undefined;
  setWindowFocused(false);
});

describe("global mode", () => {
  it("is quiet by default: only decisions and reminders get through", () => {
    expect(loadNotificationModeState().mode).toBe("needs_you");
    expect(allowsGlobalNotification(subject("agentInput"))).toBe(true);
    expect(allowsGlobalNotification(subject("reminders"))).toBe(true);
    for (const category of ["agentFinished", "pullRequests", "issues"] as const)
      expect(allowsGlobalNotification(subject(category))).toBe(false);
  });

  it("lets only Irgats and reminders through in irgats_only", () => {
    setNotificationMode("irgats_only");
    expect(allowsGlobalNotification(subject("agentFinished", "irgat:a"))).toBe(
      true,
    );
    expect(allowsGlobalNotification(subject("agentInput"))).toBe(false);
    expect(allowsGlobalNotification(subject("reminders"))).toBe(true);
  });

  it("defers to project preferences in all", () => {
    setNotificationMode("all");
    expect(allowsGlobalNotification(subject("pullRequests"))).toBe(true);
  });

  it("keeps a stable snapshot and tells subscribers about changes", () => {
    const first = loadNotificationModeState();
    expect(loadNotificationModeState()).toBe(first);
    const onChange = vi.fn();
    const stop = subscribeNotificationMode(onChange);
    setNotificationMode("all");
    stop();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(loadNotificationModeState()).not.toBe(first);
  });

  it("keeps existing installs on all and saves that choice", () => {
    localStorage.setItem("irgat.recentProjects", "[]");
    expect(loadNotificationModeState().mode).toBe("all");
    expect(localStorage.getItem("irgat.notificationMode.v1")).toContain(
      '"all"',
    );
    setNotificationMode("needs_you");
    expect(loadNotificationModeState().mode).toBe("needs_you");
  });

  it("falls back to defaults on bad storage", () => {
    localStorage.setItem(
      "irgat.notificationMode.v1",
      JSON.stringify({ mode: "loud", focus: { until: "x" } }),
    );
    expect(loadNotificationModeState()).toEqual({
      mode: "needs_you",
      focus: null,
      suppressed: null,
    });
  });
});

describe("focus", () => {
  it("silences everything until turned off", () => {
    setNotificationMode("all");
    startFocusMode(null, {}, 1000);
    const state = loadNotificationModeState();
    expect(isFocusActive(state, 10 ** 12)).toBe(true);
    expect(allowsGlobalNotification(subject("agentInput"), 2000)).toBe(false);
    expect(allowsGlobalNotification(subject("reminders"), 2000)).toBe(false);
    stopFocusMode();
    expect(allowsGlobalNotification(subject("agentFinished"), 2000)).toBe(true);
  });

  it("ends a timed focus on its own", () => {
    startFocusMode(3_600_000, {}, 0);
    expect(allowsGlobalNotification(subject("agentInput"), 3_599_999)).toBe(
      false,
    );
    expect(allowsGlobalNotification(subject("agentInput"), 3_600_000)).toBe(
      true,
    );
    expect(formatFocusRemaining(3_600_000, 0)).toBe("1h");
    expect(formatFocusRemaining(3_600_000, 3_600_000 - 54 * 60_000)).toBe(
      "54m",
    );
  });

  it("lets the main Irgat's questions through only when allowed", () => {
    main.id = "boss";
    startFocusMode(null, { allowMainIrgat: true });
    expect(allowsGlobalNotification(subject("agentInput", "irgat:boss"))).toBe(
      true,
    );
    expect(
      allowsGlobalNotification(subject("agentFinished", "irgat:boss")),
    ).toBe(false);
    expect(allowsGlobalNotification(subject("agentInput", "irgat:other"))).toBe(
      false,
    );
    startFocusMode(null);
    expect(allowsGlobalNotification(subject("agentInput", "irgat:boss"))).toBe(
      false,
    );
  });

  it("keeps one catch-up entry per chat and kind, capped, until dismissed", () => {
    startFocusMode(null);
    recordFocusSuppressed({
      sessionId: "a",
      title: "A",
      kind: "finished",
      at: 1,
    });
    recordFocusSuppressed({
      sessionId: "a",
      title: "A",
      kind: "finished",
      at: 2,
    });
    recordFocusSuppressed({ sessionId: "a", title: "A", kind: "input", at: 3 });
    recordFocusSuppressed({
      sessionId: "b",
      title: "B",
      kind: "finished",
      at: 4,
    });
    stopFocusMode();
    const summary = loadNotificationModeState().suppressed;
    expect(focusSummaryLine(summary)).toBe("2 finished · 1 waiting on you");
    for (let i = 0; i < FOCUS_HELD_MAX + 5; i++)
      recordFocusSuppressed({
        sessionId: `s${i}`,
        title: "",
        kind: "finished",
        at: i,
      });
    expect(loadNotificationModeState().suppressed?.items).toHaveLength(
      FOCUS_HELD_MAX,
    );
    clearFocusSummary();
    expect(loadNotificationModeState().suppressed).toBeNull();
  });
});

describe("delivery", () => {
  it("drops finished banners, pushes and cues in needs_you but sends approvals", async () => {
    const session = newSession("claude", "/work/app");
    await announceSessionFinished(session, false);
    expect(banners()).toEqual([]);
    expect(pushes()).toEqual([]);
    expect(play).not.toHaveBeenCalled();
    expect(
      await notifySession(session, { kind: "approval", requestId: 1 }, false),
    ).toBe(true);
  });

  it("holds everything during focus and lists it for catch-up", async () => {
    setNotificationMode("all");
    startFocusMode(3_600_000);
    const session = newSession("claude", "/work/app");
    await announceSessionFinished(session, false);
    await notifySession(session, { kind: "question", requestId: 2 }, false);
    expect(banners()).toEqual([]);
    expect(pushes()).toEqual([]);
    expect(play).not.toHaveBeenCalled();
    expect(focusSummaryLine(loadNotificationModeState().suppressed)).toBe(
      "1 finished · 1 waiting on you",
    );
  });

  it("does not count what the user is already looking at", async () => {
    setNotificationMode("all");
    startFocusMode(null);
    setWindowFocused(true);
    await notifySession(newSession("claude", "/work/app"), "finished", true);
    expect(loadNotificationModeState().suppressed).toBeNull();
  });

  it("keeps Team Portal staff chats silent when a turn finishes", async () => {
    setNotificationMode("all");
    const session = newSession("claude", "/work/app");
    recordStaffChat(session.id, {
      memberId: "m1",
      memberName: "Ali",
      irgatId: "i1",
      accessLevel: "standard",
      approvalPolicy: "ask_boss",
      createdAt: 0,
    });
    await announceSessionFinished(session, false);
    expect(await notifySession(session, "finished", false)).toBe(false);
    expect(banners()).toEqual([]);
    expect(pushes()).toEqual([]);
    expect(play).not.toHaveBeenCalled();
  });

  it("silences project sound cues but not UI sounds during focus", () => {
    setNotificationMode("all");
    startFocusMode(null);
    expect(playCue("turnFinished", subject("agentFinished"))).toBe(false);
    expect(playCue("switch")).toBe(true);
  });

  it("routes Code Pipeline banners through the mode and Focus", async () => {
    expect(
      await notifyProjectActivity(
        "s1",
        "/work/app",
        "finished",
        {
          title: "PR #1 Hazır",
          subtitle: "Review geçti",
          body: "ok",
        },
        "pipeline:1",
      ),
    ).toBe(false);
    expect(
      await notifyProjectActivity(
        "s1",
        "/work/app",
        "input",
        {
          title: "Code Pipeline",
          subtitle: "Müdahale gerekiyor",
          body: "x",
        },
        "pipeline:1",
      ),
    ).toBe(true);
    invoke.mockClear();
    startFocusMode(null);
    await notifyProjectActivity(
      "s2",
      "/work/app",
      "input",
      {
        title: "Code Pipeline",
        subtitle: "Müdahale gerekiyor",
        body: "x",
      },
      "pipeline:2",
    );
    expect(banners()).toEqual([]);
    expect(play).not.toHaveBeenCalled();
    expect(focusSummaryLine(loadNotificationModeState().suppressed)).toBe(
      "1 waiting on you",
    );
  });

  it("keeps the update sound quiet during focus", () => {
    resetSoundCues();
    startFocusMode(null);
    announceUpdateAvailable("9.9.9");
    expect(play).not.toHaveBeenCalled();
    stopFocusMode();
    announceUpdateAvailable("9.9.10");
    expect(play).toHaveBeenCalledTimes(1);
  });
});
