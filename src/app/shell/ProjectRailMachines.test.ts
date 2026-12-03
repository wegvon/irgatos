// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { savePinnedProjects } from "../../features/projects/model/recents";
import { rememberRemoteProject } from "../../features/connections/model/remoteProjects";
import { ProjectRail } from "./ProjectRail";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (command: string) =>
    command === "remote_machines"
      ? [{ id: "m-gulce", name: "claude-gulce", environmentId: "env-gulce" }]
      : null,
  ),
  convertFileSrc: (path: string) => path,
}));
vi.mock("../../features/source-control/hooks/useProjectDiffStats", () => ({
  useProjectDiffStats: vi.fn(() => null),
}));

let container: HTMLDivElement;
let root: Root;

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
  vi.unstubAllGlobals();
});

/** Saves a remote folder the way adding it does; returns its rail path. */
function remote(environmentId: string, cwd: string): string {
  return rememberRemoteProject(environmentId, { id: cwd, cwd } as never).key;
}

async function renderRail(paths: string[]) {
  await act(async () =>
    root.render(
      createElement(ProjectRail, {
        visible: true,
        cwd: "/work/local-a",
        recents: paths.map((path, index) => ({ path, openedAt: index + 1 })),
        onSelectProject: vi.fn(),
        onOpenProject: vi.fn(),
      }),
    ),
  );
}

/** Each section's header, with the names of the projects listed under it. */
function sections(): [string, string[]][] {
  const list = container.querySelector("[data-projects-list]")!;
  return [...list.children].map((section) => [
    section.firstElementChild?.querySelector("span")?.textContent ?? "",
    [...section.querySelectorAll(".project-reorder-item")].map(
      (row) => row.querySelector("button")?.textContent ?? "",
    ),
  ]);
}

it("keeps one Projects section while every project is local", async () => {
  await renderRail(["/work/local-a", "/work/local-b"]);
  expect(sections().map(([label]) => label)).toEqual(["Projects"]);
});

it("lists each machine's projects under that machine's name", async () => {
  await renderRail([
    "/work/local-a",
    remote("env-gulce", "/home/g/serverhopapp"),
    "/work/local-b",
    remote("env-unknown", "/home/u/elsewhere"),
    remote("env-gulce", "/home/g/ulaq"),
  ]);
  const shown = sections();
  expect(shown.map(([label]) => label)).toEqual([
    "Local",
    "claude-gulce",
    "Another machine",
  ]);
  const byLabel = new Map(shown);
  expect([...byLabel.get("Local")!].sort()).toEqual(["local-a", "local-b"]);
  // The machine's name is the header, so its rows show the project alone.
  expect([...byLabel.get("claude-gulce")!].sort()).toEqual([
    "serverhopapp",
    "ulaq",
  ]);
  expect(byLabel.get("Another machine")).toEqual(["elsewhere"]);
});

it("still names the machine on a pinned remote project", async () => {
  const ulaq = remote("env-gulce", "/home/g/ulaq");
  savePinnedProjects([ulaq]);
  await renderRail(["/work/local-a", ulaq]);
  expect(sections()).toEqual([
    ["Pinned", ["ulaqclaude-gulce"]],
    ["Projects", ["local-a"]],
  ]);
});
