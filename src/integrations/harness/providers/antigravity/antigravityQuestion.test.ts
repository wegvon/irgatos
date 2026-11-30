import { describe, expect, it } from "vitest";
import { isQuestionToUser } from "./antigravity";

describe("a permission that asks the user something", () => {
  it("is a sentence ending in a question mark on a tool that acts on nothing", () => {
    expect(
      isQuestionToUser({ title: "Bu 4 yaklaşımdan hangisi senin kafandaki hedefe en yakın?" }),
    ).toBe(true);
    expect(isQuestionToUser({ title: "Which plan fits best?", kind: "other" })).toBe(true);
  });

  it("is never a command, an edit or a fetch", () => {
    expect(isQuestionToUser({ title: "Delete these files?", kind: "delete" })).toBe(false);
    expect(isQuestionToUser({ title: "Run the tests now?", kind: "execute" })).toBe(false);
    expect(isQuestionToUser({ title: "ls | wc -l?" })).toBe(false);
    expect(isQuestionToUser({ title: "GH=/opt/homebrew/bin/gh" })).toBe(false);
    expect(isQuestionToUser({ title: "ok?" })).toBe(false);
  });
});
