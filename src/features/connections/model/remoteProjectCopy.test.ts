// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { copyResultText, parentFromProjects } from "./remoteProjectCopy";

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
