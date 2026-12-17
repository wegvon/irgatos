// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newSession, type Session } from "../../sessions/model/session";

const invoke = vi.hoisted(() => vi.fn(async () => null));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));
vi.mock("../../irgats/model/irgatHabits", async (original) => ({
  ...(await original<typeof import("../../irgats/model/irgatHabits")>()),
  loadHabits: async () => [],
}));

const { HomeView } = await import("./HomeView");
const { applyInterfaceStyle } = await import("../../settings/model/appearance");
const { friendlyLimitName, machineDetail } = await import("../../abotix/model/machines");
const { reviewBadge } = await import("../hooks/useHomeDigest");
const { recentSessions } = await import("./AbotixHomeDigest");
const { setCachedRateLimits, clearCachedRateLimits } = await import("../../providers/model/rateLimitsCache");
const { errorRateLimits } = await import("../../providers/model/rateLimits");
const { rememberRemoteProject } = await import("../../connections/model/remoteProjects");
const { rememberProject } = await import("../../projects/model/recents");
const { OPEN_SURFACE_EVENT } = await import("../../abotix/model/navigation");

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  applyInterfaceStyle("classic");
  clearCachedRateLimits();
  invoke.mockImplementation(async () => null);
  vi.unstubAllGlobals();
});

function sessions(): Session[] {
  const asking: Session = {
    ...newSession("claude", "/p/app"),
    id: "ask",
    title: "Fix login",
    blocks: [
      { id: "t", role: "tool", text: "Run a command", tool: { kind: "execute", status: "pending", title: "npm test" }, approval: { requestId: 1 } },
    ],
  };
  const busy: Session = { ...newSession("claude", "/p/app"), id: "busy", title: "Refactor", busy: true, blocks: [] };
  const done: Session = { ...newSession("claude", "/p/site"), id: "done", title: "Write docs", blocks: [] };
  return [asking, busy, done];
}

async function render(props: Partial<Parameters<typeof HomeView>[0]> = {}) {
  await act(async () => {
    root.render(
      createElement(HomeView, {
        sessions: sessions(),
        unseenFinishedIds: new Set(["done"]),
        now: Date.now(),
        onOpenSession: vi.fn(),
        ...props,
      }),
    );
  });
}

it("keeps the Classic Home in every look but Abotix", async () => {
  for (const look of ["classic", "v2", "studio"] as const) {
    applyInterfaceStyle(look);
    await render();
    expect(container.querySelector("[data-abotix-home]")).toBeNull();
    expect(container.textContent).toContain("1 thing waits on you · 1 agent working");
  }
});

it("draws the Abotix Home from live sessions and answers from it", async () => {
  applyInterfaceStyle("abotix");
  const approve = vi.fn();
  const open = vi.fn();
  await render({ onApproval: approve, onOpenSession: open });
  expect(container.querySelector("[data-abotix-home]")).not.toBeNull();
  const kpi = (label: string) => container.querySelector(`[data-kpi-value="${label}"]`)?.textContent;
  expect(kpi("Waiting on you")).toBe("1");
  expect(kpi("Working now")).toBe("1of 3 chats");
  const text = container.textContent ?? "";
  expect(text).toContain("1 thing waits on you");
  expect(text).toContain("1 finished since you looked");
  expect(text).toContain("System & service health");
  expect(container.querySelector("#abx-finished")?.textContent).toContain("Write docs");

  const decision = container.querySelector('[data-abx-decision="approval"]')!;
  expect(decision.textContent).toContain("Approval");
  const button = (label: string) =>
    [...decision.querySelectorAll("button")].find((item) => item.textContent?.includes(label))!;
  act(() => button("Allow").click());
  expect(approve).toHaveBeenCalledWith("ask", 1, "allow");
  act(() => button("Open").click());
  expect(open).toHaveBeenCalledWith("ask");
});

it("switches layout live when the look changes", async () => {
  applyInterfaceStyle("classic");
  await render();
  expect(container.querySelector("[data-abotix-home]")).toBeNull();
  await act(async () => {
    applyInterfaceStyle("abotix");
  });
  expect(container.querySelector("[data-abotix-home]")).not.toBeNull();
});

it("names usage limits and machines the way a person reads them", () => {
  const machines = [{ id: "m-ekin", name: "claude-ekin", endpoint: "ws://x", environmentId: "env-ekin" }];
  expect(friendlyLimitName("claude:default", machines)).toBe("Claude");
  expect(friendlyLimitName("claude:remote:env-ekin", machines)).toBe("Claude · claude-ekin");
  expect(friendlyLimitName("claude:remote:gone", machines)).toBe("Claude · remote machine");
  expect(friendlyLimitName("antigravity:work", machines)).toBe("Antigravity · work");
  expect(machineDetail(1, true)).toBe("1 project · connected");
  expect(machineDetail(3, false)).toBe("3 projects · not reachable");
  expect(reviewBadge(undefined, true)).toEqual({ label: "Working", tone: "accent" });
  expect(reviewBadge({ state: "approved", round: 1, summary: "", score: 92, reviewerHarness: "claude", reviewerModel: "" }, false))
    .toEqual({ label: "Review passed · 92", tone: "ok" });
});

it("shows remote machines by name, with Mail, Notes and recent sessions from the live stores", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  rememberProject(rememberRemoteProject("env-ekin", { id: "/srv/api", cwd: "/srv/api" } as never).key);
  setCachedRateLimits("claude", "remote:env-ekin", errorRateLimits("claude", "offline"));
  const noteAt = Date.now() - 60_000;
  invoke.mockImplementation((async (command: string) => {
    if (command === "remote_machines") return [{ id: "m-ekin", name: "claude-ekin", endpoint: "ws://x", environmentId: "env-ekin" }];
    if (command === "mail_unread_summary") return { total: 5, byAccount: { "google_gmail.user.work.": 5 } };
    if (command === "mail_pending_agent_drafts")
      return [{ draftId: "d1", account: "acc", threadId: "t1", to: "ali@x.com", cc: "", subject: "Invoice reply", body: "", note: "", sessionId: "s", createdAt: noteAt, updatedAt: noteAt }];
    if (command === "notes_list")
      return [
        { id: "n1", slug: "a", title: "Old idea", body: "", tags: [], slugPending: false, createdAt: 1, updatedAt: 1 },
        { id: "n2", slug: "b", title: "Pinned plan", body: "Ship the sidebar", tags: [], pinned: true, slugPending: false, createdAt: 1, updatedAt: 2 },
      ];
    return null;
  }) as never);
  applyInterfaceStyle("abotix");
  const open = vi.fn();
  const openDraft = vi.fn();
  const started = Date.now() - 5 * 60_000;
  const recent: Session = {
    ...newSession("claude", "/p/app"),
    id: "recent",
    title: "Ship sidebar",
    blocks: [{ id: "u", role: "user", text: "go", startedAt: started }],
  };
  await render({ sessions: [...sessions(), recent], onOpenSession: open, onOpenMailDraft: openDraft });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  const health = container.querySelector("[data-abx-health-list]")!.textContent ?? "";
  expect(health).toContain("Claude · claude-ekin");
  expect(health).not.toContain("remote:");
  const machine = container.querySelector('[data-abx-health="claude-ekin"]')!.textContent ?? "";
  expect(machine).toContain("1 project · ");
  expect(machine.match(/claude-ekin/g)).toHaveLength(1);

  const mail = container.querySelector("[data-abx-mail]")!;
  expect(mail.textContent).toContain("work");
  expect(mail.textContent).toContain("5 unread");
  act(() => mail.querySelector<HTMLButtonElement>('[data-abx-mail-draft="d1"]')!.click());
  expect(openDraft).toHaveBeenCalledWith({ account: "acc", threadId: "t1" });

  const notes = [...container.querySelectorAll("[data-abx-note]")].map((row) => row.getAttribute("data-abx-note"));
  expect(notes).toEqual(["n2", "n1"]);
  const opened: string[] = [];
  const listener = (event: Event) => opened.push((event as CustomEvent<{ surface: string }>).detail.surface);
  window.addEventListener(OPEN_SURFACE_EVENT, listener);
  act(() => container.querySelector<HTMLButtonElement>('[data-abx-note="n2"]')!.click());
  window.removeEventListener(OPEN_SURFACE_EVENT, listener);
  expect(opened).toEqual(["notes"]);

  const row = container.querySelector<HTMLButtonElement>('[data-abx-recent-session="recent"]')!;
  expect(row.querySelector("[data-abx-review]")!.textContent).toBe("No review");
  act(() => row.click());
  expect(open).toHaveBeenCalledWith("recent");
});

it("orders recent sessions by their latest activity and keeps untimed ones", () => {
  const at = (id: string, times: number[], busy = false): Session => ({
    ...newSession("claude", "/p/app"),
    id,
    busy,
    blocks: times.map((startedAt, index) => ({ id: `${id}${index}`, role: "user", text: "", startedAt })),
  });
  const order = recentSessions([at("untimed", []), at("old", [10, 20]), at("new", [5, 30]), at("running", [1], true)], 100)
    .map(({ session }) => session.id);
  expect(order).toEqual(["running", "new", "old", "untimed"]);
});

it("shows Auto Review states that changed while Home was closed", async () => {
  const autoReview = await import("../../code-pipeline/model/autoReview");
  applyInterfaceStyle("abotix");
  const started = Date.now() - 60_000;
  const recent: Session = { ...newSession("claude", "/p/app"), id: "rev", title: "Reviewed", blocks: [{ id: "u", role: "user", text: "go", startedAt: started }] };
  await render({ sessions: [recent] });
  const badge = () => container.querySelector('[data-abx-recent-session="rev"] [data-abx-review]')?.textContent;
  expect(badge()).toBe("No review");
  act(() => root.unmount());
  // A review finishes while Home is closed: nothing listens.
  const spy = vi.spyOn(autoReview, "listAutoReviewStatuses").mockReturnValue({
    rev: { state: "approved", round: 1, summary: "", reviewerHarness: "claude", reviewerModel: "" },
  });
  root = createRoot(container);
  await render({ sessions: [recent] });
  expect(badge()).toBe("Review passed");
  spy.mockRestore();
});
