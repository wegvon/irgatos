// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { copyProjectToRemote, copyResultText, parentFromProjects } from "./remoteProjectCopy";
import { PROJECT_SYNC_CHANGED } from "./remoteSync";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

it("defaults to the folder most known projects share", () => {
  expect(
    parentFromProjects([
      "/home/boss/Documents/GitHub/a",
      "/home/boss/Documents/GitHub/b/",
      "/home/boss/other/c",
    ]),
  ).toBe("/home/boss/Documents/GitHub");
  expect(parentFromProjects(["/root"])).toBeUndefined();
  expect(parentFromProjects([])).toBeUndefined();
});

it("describes finished copies, including ones left unchanged", () => {
  const project = { id: "p", cwd: "/home/boss/app", name: "app" };
  expect(copyResultText("boa", { project, outcome: "cloned", message: null, via: "host" })).toBe(
    "Cloned on boa · Added to sidebar.",
  );
  expect(
    copyResultText("boa", { project, outcome: "updated", message: "Not pushed.", via: "host" }),
  ).toBe("Updated on boa · Added to sidebar. Not pushed.");
  expect(
    copyResultText("boa", { project, outcome: "dirty", message: "Has changes.", via: "ssh" }),
  ).toBe("boa: Has changes. Added to sidebar.");
});

it("re-checks the rail's sync badges once the copy and its link are saved", async () => {
  const project = { id: "p", cwd: "/home/boss/app", name: "app" };
  vi.mocked(invoke).mockImplementation(async (command) =>
    command === "remote_copy_project"
      ? { project, outcome: "cloned", message: null, via: "host" }
      : undefined,
  );
  const heard = new Promise<string>((resolve) =>
    window.addEventListener(PROJECT_SYNC_CHANGED, () => resolve("heard"), { once: true }),
  );
  const machine = { id: "boa", name: "boa", environmentId: "env", endpoint: "ssh://boa" };
  await copyProjectToRemote({ machine, path: "/Users/me/app", parentDir: "/home/boss" });
  await expect(heard).resolves.toBe("heard");
  expect(invoke).toHaveBeenCalledWith("remote_deploy_link_save", expect.anything());
});
