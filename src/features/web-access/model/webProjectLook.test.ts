import { afterEach, describe, expect, it } from "vitest";
import { tabGroupColor } from "../../workspace/model/tabGroups";
import { projectLook } from "./webProjectLook";

describe("projectLook", () => {
  afterEach(() => localStorage.clear());

  it("falls back to the color the project's name picks", () => {
    expect(projectLook("/Users/me/ripefy")).toEqual({ color: tabGroupColor("ripefy") });
  });
});
