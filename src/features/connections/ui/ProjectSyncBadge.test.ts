// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProjectSync } from "../model/projectSyncStatus";
import { ProjectSyncBadge } from "./ProjectSyncBadge";
import type { ProjectSyncApi } from "./useProjectSyncStatus";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const api = (status: ProjectSync | undefined) =>
  ({ statusFor: () => status, syncNow: vi.fn(async () => undefined), element: null }) as ProjectSyncApi;

function renderRow(sync: ProjectSyncApi, onSelect = vi.fn()) {
  act(() =>
    root.render(
      createElement("div", { onClick: onSelect }, createElement(ProjectSyncBadge, { path: "/p", sync })),
    ),
  );
  return { badge: container.querySelector("button"), onSelect };
}

it("shows synced and out-of-sync states apart, with their reasons", () => {
  const { badge } = renderRow(api({ state: "synced", title: "In sync with claude-boa (main @ a1b2c3d)" }));
  expect(badge?.dataset.syncState).toBe("synced");
  expect(badge?.className).toContain("text-emerald-500/80");
  expect(badge?.title).toBe("In sync with claude-boa (main @ a1b2c3d)");
  const out = renderRow(api({ state: "out_of_sync", title: "remote has 2 new commits · Click to sync" }));
  expect(out.badge?.dataset.syncState).toBe("out_of_sync");
  expect(out.badge?.className).toContain("text-amber-400");
  expect(out.badge?.getAttribute("aria-label")).toContain("Click to sync");
});

it("spins while syncing and renders nothing without a status", () => {
  const { badge } = renderRow(api({ state: "syncing", title: "Syncing…" }));
  expect(badge?.querySelector("svg")?.getAttribute("class")).toContain("animate-spin");
  renderRow(api(undefined));
  expect(container.querySelector("button")).toBeNull();
});

it("syncs on click without selecting the row", () => {
  const sync = api({ state: "out_of_sync", title: "x" });
  const { badge, onSelect } = renderRow(sync);
  act(() => badge?.click());
  expect(sync.syncNow).toHaveBeenCalledWith("/p");
  expect(onSelect).not.toHaveBeenCalled();
});
