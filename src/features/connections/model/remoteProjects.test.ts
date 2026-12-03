// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { projectsByMachine, remotePath, remoteProjectFor } from "./remoteProjects";

it("finds a saved UNC project through its corrected remote path", () => {
  const legacyKey = "remote://env/server/share/repo";
  const project = {
    key: legacyKey,
    environmentId: "env",
    projectId: "project",
    cwd: "\\\\server\\share\\repo",
  };
  localStorage.setItem("irgat.remote-projects.v2", JSON.stringify({ [legacyKey]: project }));
  expect(remoteProjectFor(remotePath("env", project.cwd))).toEqual(project);
  localStorage.removeItem("irgat.remote-projects.v2");
});

it("splits rail projects by the machine they live on", () => {
  const item = (path: string) => ({ path });
  const split = projectsByMachine([
    item("/Users/me/local-a"),
    item("remote://env-b/home/b/one"),
    item("remote://env-a/home/a/one"),
    item("/Users/me/local-b"),
    item("remote://env-b/home/b/two"),
  ]);
  expect(split.local.map((entry) => entry.path)).toEqual([
    "/Users/me/local-a",
    "/Users/me/local-b",
  ]);
  expect(split.machines).toEqual([
    {
      environmentId: "env-b",
      items: [item("remote://env-b/home/b/one"), item("remote://env-b/home/b/two")],
    },
    { environmentId: "env-a", items: [item("remote://env-a/home/a/one")] },
  ]);
});
