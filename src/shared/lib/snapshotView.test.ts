import { describe, expect, it } from "vitest";
import { keyedSnapshotView, snapshotView } from "./snapshotView";

describe("snapshotView", () => {
  it("rereads only when the snapshot changes", () => {
    let snapshot = "a";
    let reads = 0;
    const view = snapshotView(
      () => snapshot,
      () => ({ read: ++reads }),
    );
    const first = view();
    expect(view()).toBe(first);
    snapshot = "b";
    const second = view();
    expect(second).not.toBe(first);
    expect(second).toEqual({ read: 2 });
    expect(view()).toBe(second);
  });

  it("keeps one value per id", () => {
    const snapshots = new Map([
      ["x", "1"],
      ["y", "1"],
    ]);
    const view = keyedSnapshotView(
      (id) => snapshots.get(id) ?? "",
      (id) => ({ id }),
    );
    const x = view("x");
    const y = view("y");
    expect(view("x")).toBe(x);
    snapshots.set("y", "2");
    expect(view("x")).toBe(x);
    expect(view("y")).not.toBe(y);
  });
});
