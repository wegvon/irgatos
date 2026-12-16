import { describe, expect, it } from "vitest";
import type { WebProject } from "../../model/protocol";
import { byMachine, shownPath } from "./VigilProjects";

const project = (label: string, machine?: string): WebProject => ({
  path: machine ? `remote://env/${label}` : `/Users/me/${label}`,
  label,
  choice: { harness: "claude", title: "Claude", model: "opus", modelName: "Opus" },
  ...(machine ? { machine } : {}),
});

describe("byMachine", () => {
  it("puts this Mac first, then machines by name", () => {
    const groups = byMachine([project("a", "Zed"), project("b"), project("c", "Mini")]);
    expect(groups.map(([machine, items]) => [machine, items.length])).toEqual([
      ["This Mac", 1],
      ["Mini", 1],
      ["Zed", 1],
    ]);
  });

  it("shows a remote path as its machine sees it", () => {
    expect(shownPath("remote://env1/home/me/app")).toBe("/home/me/app");
    expect(shownPath("/Users/me/app")).toBe("/Users/me/app");
  });
});
