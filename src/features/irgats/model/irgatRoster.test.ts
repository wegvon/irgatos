// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  addIrgatProject,
  createIrgat,
  findIrgat,
  listIrgats,
  irgatLook,
  irgatKnownProjects,
  irgatProjectsPhrase,
  irgatForSession,
  isIrgatSession,
  irgatWorksOn,
  removeIrgat,
  removeIrgatProject,
  reorderIrgats,
  setIrgatPaused,
  updateIrgat,
} from "./irgat";
import { irgatBackgroundKey, irgatChatBackground } from "./irgatBackground";
import { saveProjectChatBackgroundSettings } from "../../projects/model/projectChatBackground";
import { rememberProject } from "../../projects/model/recents";

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
});
afterEach(() => vi.unstubAllGlobals());

it("gives each new Irgat a mascot and color the others are not using", () => {
  const first = createIrgat();
  const second = createIrgat();
  expect(second.mascot).not.toBe(first.mascot);
  expect(second.color).not.toBe(first.color);
  expect(irgatLook(first).name).toMatch(/^Irgat[A-Z]/);
  expect(first.projects).toEqual([]);
});

it("adds each project once and takes one away by its path", () => {
  const { id } = createIrgat(["/code/app"]);
  addIrgatProject(id, "/code/site");
  addIrgatProject(id, "/code/app/");
  expect(findIrgat(id)?.projects).toEqual(["/code/app", "/code/site"]);
  expect(irgatWorksOn(findIrgat(id)!, "/code/site/")).toBe(true);
  removeIrgatProject(id, "/code/app/");
  expect(findIrgat(id)?.projects).toEqual(["/code/site"]);
});

it("discovers sidebar and current projects without changing access assignments", () => {
  const irgat = createIrgat(["/code/assigned/"]);
  rememberProject("/code/assigned");
  rememberProject("/code/repguard");
  const projects = irgatKnownProjects(irgat, "/code/current");
  expect(projects).toEqual(["/code/assigned/", "/code/repguard", "/code/current"]);
  expect(irgat.projects).toEqual(["/code/assigned/"]);
  expect(irgatKnownProjects(createIrgat(), "~")).toEqual(["/code/repguard", "/code/assigned"]);
});

it("keeps the rail's order and forgets a removed Irgat", () => {
  const a = createIrgat();
  const b = createIrgat();
  const c = createIrgat();
  reorderIrgats([c.id, a.id, b.id]);
  expect(listIrgats().map((irgat) => irgat.id)).toEqual([c.id, a.id, b.id]);
  removeIrgat(a.id);
  expect(listIrgats().map((irgat) => irgat.id)).toEqual([c.id, b.id]);
});

it("names its projects the way a sentence would", () => {
  const project = (name: string) => ({ path: `/code/${name}`, name });
  expect(irgatProjectsPhrase([])).toBe("");
  expect(irgatProjectsPhrase([project("app")])).toBe("app");
  expect(
    irgatProjectsPhrase([project("app"), project("site"), project("api")]),
  ).toBe("app, site and api");
});

it("forgets its background along with the Irgat", () => {
  const irgat = createIrgat();
  saveProjectChatBackgroundSettings(irgatBackgroundKey(irgat.id), {
    path: "/bg/irgat.png",
    emptyOpacity: 0.24,
    sessionOpacity: 0.24,
    scope: "all",
    effect: "gradient-blur",
  });
  expect(irgatChatBackground(irgat.id)?.path).toBe("/bg/irgat.png");
  removeIrgat(irgat.id);
  expect(irgatChatBackground(irgat.id)).toBeNull();
});

it("pauses and resumes an Irgat, keeping the flag across reads", () => {
  const { id } = createIrgat();
  expect(findIrgat(id)?.paused).toBeUndefined();
  setIrgatPaused(id, true);
  expect(listIrgats().find((irgat) => irgat.id === id)?.paused).toBe(true);
  setIrgatPaused(id, false);
  expect(findIrgat(id)).not.toHaveProperty("paused");
});

it("finds the Irgat owning a chat and follows a roster change", () => {
  const first = createIrgat();
  const second = createIrgat();
  const key = "irgat:irgat-roster";
  const store = (patch: (entries: Record<string, unknown>[]) => void) => {
    const entries = JSON.parse(localStorage.getItem(key)!);
    patch(entries);
    localStorage.setItem(key, JSON.stringify(entries));
  };
  store(([a, b]) => {
    Object.assign(a, {
      sessionId: "a-main",
      childSessionIds: ["a-child", "shared"],
      archivedChildSessionIds: ["a-old"],
    });
    Object.assign(b, { sessionId: "b-main", childSessionIds: ["shared"] });
  });
  expect(irgatForSession("a-main")?.id).toBe(first.id);
  expect(irgatForSession("a-child")?.id).toBe(first.id);
  expect(irgatForSession("a-old")?.id).toBe(first.id);
  expect(irgatForSession("b-main")?.id).toBe(second.id);
  // First in roster order wins, as before.
  expect(irgatForSession("shared")?.id).toBe(first.id);
  expect(isIrgatSession("nobody")).toBe(false);
  // Handing out a copy keeps the cached roster intact.
  irgatForSession("a-main")!.sessionId = "changed";
  expect(irgatForSession("a-main")?.id).toBe(first.id);

  store(([a, b]) => {
    Object.assign(a, { childSessionIds: [] });
    Object.assign(b, { childSessionIds: ["a-child"] });
  });
  expect(irgatForSession("a-child")?.id).toBe(second.id);
  expect(isIrgatSession("shared")).toBe(false);
  expect(irgatForSession("a-old")?.id).toBe(first.id);
});

it("loads an old roster without the MemoryBear choice and keeps one once made", () => {
  localStorage.setItem(
    "irgat:irgat-roster",
    JSON.stringify([
      { id: "old-1", mascot: "crab", color: "red", projects: ["/code/app"] },
    ]),
  );
  expect(findIrgat("old-1")).toEqual({
    id: "old-1",
    mascot: "crab",
    color: "red",
    projects: ["/code/app"],
  });
  updateIrgat("old-1", (irgat) => ({ ...irgat, memoryBear: true }));
  expect(findIrgat("old-1")?.memoryBear).toBe(true);
  updateIrgat("old-1", (irgat) => ({ ...irgat, memoryBear: false }));
  expect(findIrgat("old-1")?.memoryBear).toBe(false);
  expect(JSON.parse(localStorage.getItem("irgat:irgat-roster")!)[0]).toMatchObject({
    memoryBear: false,
  });
});
