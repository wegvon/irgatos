import { describe, expect, it, vi } from "vitest";
import {
  handleWebProjects,
  parentFolder,
  type WebProjectsDeps,
} from "./webAccessProjects";

const machine = {
  id: "m1",
  name: "Mini",
  endpoint: "http://127.0.0.1:1",
  environmentId: "env1",
};

function deps(over: Partial<WebProjectsDeps> = {}) {
  return {
    projects: () => ["/Users/me/app", "remote://env1/home/me/api"],
    machines: async () => [machine],
    home: async () => "/Users/me",
    folders: vi.fn(async (path: string) => [{ name: "app", path: `${path}/app` }]),
    remote: vi.fn(async (_id: string, method: string) =>
      method === "projects.open"
        ? { id: "p1", cwd: "/home/me/api", name: "api" }
        : { path: "/home/me", parent: "/home", entries: [] },
    ) as WebProjectsDeps["remote"],
    add: vi.fn(),
    remoteKey: (env: string, project: { cwd: string }) => `remote://${env}${project.cwd}`,
    archive: vi.fn(),
    ...over,
  } satisfies WebProjectsDeps;
}

describe("web projects", () => {
  it("browses this Mac from home and a machine through its host", async () => {
    const d = deps();
    await expect(handleWebProjects(d, "projectBrowse", {})).resolves.toEqual({
      path: "/Users/me",
      parent: "/Users",
      entries: [{ name: "app", path: "/Users/me/app" }],
      machines: [{ id: "m1", name: "Mini" }],
    });
    const remote = (await handleWebProjects(d, "projectBrowse", { machine: "m1" })) as {
      path: string;
    };
    expect(remote.path).toBe("/home/me");
    await expect(handleWebProjects(d, "projectBrowse", { machine: "gone" })).rejects.toThrow(
      "no longer connected",
    );
    await expect(handleWebProjects(d, "projectBrowse", { path: "rel" })).rejects.toThrow();
  });

  it("adds a Mac folder only once it can be read, and a machine folder by its key", async () => {
    const d = deps();
    await handleWebProjects(d, "projectAdd", { path: "/Users/me/app" });
    expect(d.add).toHaveBeenCalledWith("/Users/me/app");
    await expect(
      handleWebProjects(deps({ folders: async () => Promise.reject(new Error("No such folder")) }), "projectAdd", {
        path: "/nope",
      }),
    ).rejects.toThrow("No such folder");
    await expect(
      handleWebProjects(d, "projectAdd", { machine: "m1", path: "/home/me/api" }),
    ).resolves.toEqual({ path: "remote://env1/home/me/api" });
    expect(d.add).toHaveBeenLastCalledWith("remote://env1/home/me/api");
  });

  it("archives only projects on the list", async () => {
    const d = deps();
    await handleWebProjects(d, "projectRemove", { path: "/Users/me/app" });
    expect(d.archive).toHaveBeenCalledWith("/Users/me/app");
    await expect(handleWebProjects(d, "projectRemove", { path: "/etc" })).rejects.toThrow();
    expect(d.archive).toHaveBeenCalledTimes(1);
  });

  it("walks up to the root", () => {
    expect(parentFolder("/Users/me/")).toBe("/Users");
    expect(parentFolder("/Users")).toBe("/");
    expect(parentFolder("/")).toBeNull();
  });
});
