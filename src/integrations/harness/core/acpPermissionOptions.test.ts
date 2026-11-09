import { describe, expect, it } from "vitest";
import { choosePermissionOption, permissionShapeNote, readPermissionOptions } from "./acpPermissionOptions";

describe("ACP permission options", () => {
  it("reads optionId, option_id and id", () => {
    expect(readPermissionOptions([
      { optionId: "a", kind: "allow_once" }, { option_id: "b" }, { id: "c", kind: "reject_once" }, "x",
    ])).toEqual({ ids: ["a", "b", "c"], kinds: { a: "allow_once", c: "reject_once" } });
  });

  it("prefers kind, then known ids, then wording", () => {
    const opts = { ids: ["x", "y"], kinds: { x: "reject_once", y: "allow_once" } };
    expect(choosePermissionOption("allow", opts)).toBe("y");
    expect(choosePermissionOption("deny", opts)).toBe("x");
    expect(choosePermissionOption("allow", { ids: ["reject-once", "allow-always"], kinds: {} })).toBe("allow-always");
    expect(choosePermissionOption("allow", { ids: ["cancel", "proceed"], kinds: {} })).toBe("proceed");
    expect(choosePermissionOption("allow", { ids: ["cancel"], kinds: {} })).toBeNull();
  });

  it("describes the shape an agent sent despite Full access", () => {
    const opts = { ids: ["a", "b"], kinds: { a: "allow_once" } };
    expect(permissionShapeNote("Cursor", "edit", opts)).toBe(
      "Cursor asked despite Full access (kind edit; options a:allow_once, b:?).",
    );
    expect(permissionShapeNote("Antigravity", undefined, { ids: [], kinds: {} }, "modes yolo")).toBe(
      "Antigravity asked despite Full access (kind ?; options none; modes yolo).",
    );
  });
});
