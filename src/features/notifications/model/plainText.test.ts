import { expect, it } from "vitest";
import { clipWords, plainParagraph, shortBranch } from "./plainText";

it("strips Markdown marks, links and inline code", () => {
  expect(
    plainParagraph(
      "## Done\n\n**Committed** `b30cc884` on _main_, see [the PR](https://x.y/1) and *notes*.",
    ),
  ).toBe("Committed b30cc884 on main, see the PR and notes.");
  expect(plainParagraph("# Only a heading")).toBe("Only a heading");
  expect(
    plainParagraph(
      "> **Committed** `b30cc884` on __main__, see [the PR](https://x.y/1) and *notes*.",
    ),
  ).toBe("Committed b30cc884 on main, see the PR and notes.");
});

it("drops fenced code, agent XML blocks, table separators and list markers", () => {
  expect(
    plainParagraph(
      "<criteria_check>\n- [met] a\n</criteria_check>\n\n```ts\nconst a = 1;\n```\n\n|---|---|\n\n- Fixed the login form",
    ),
  ).toBe("Fixed the login form");
  expect(plainParagraph("Stray </known_limitations> tag")).toBe("Stray tag");
});

it("leaves code-like text alone and returns nothing for an all-code reply", () => {
  expect(plainParagraph("rm *.log *.tmp and snake_case_name")).toBe(
    "rm *.log *.tmp and snake_case_name",
  );
  expect(plainParagraph("```\nnpm test\n```")).toBe("");
});

it("cuts on a word boundary", () => {
  const text = "Committed on the branch this worktree is on, it was renamed while the session ran";
  const clipped = clipWords(text, 60);
  expect(clipped).toBe("Committed on the branch this worktree is on, it was…");
  expect(clipped.length).toBeLessThanOrEqual(60);
  expect(clipWords("short", 60)).toBe("short");
});

it("shortens noisy branch names", () => {
  expect(shortBranch("irgat/irgat-isolation-scope-faz2")).toBe("isolation-scope-faz2");
  expect(shortBranch("fix/login")).toBe("login");
  expect(shortBranch("feat/a-very-long-branch-name-that-keeps-going")).toBe(
    "a-very-long-branch-name…",
  );
});
