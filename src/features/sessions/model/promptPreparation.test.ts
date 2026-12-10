import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  applyFileMentionsToTurn: vi.fn(),
  applyNotesToTurn: vi.fn(),
  applySkillsToTurn: vi.fn(),
  applySessionReferencesToTurn: vi.fn(),
  events: [] as string[],
  warmNativeSkills: vi.fn(),
}));

vi.mock("../../files/model/fileMentions", () => ({
  applyFileMentionsToTurn: mocks.applyFileMentionsToTurn,
}));

vi.mock("../../notes", () => ({
  applyNotesToTurn: mocks.applyNotesToTurn,
}));

vi.mock("../../skills/model/skills", () => ({
  applySkillsToTurn: mocks.applySkillsToTurn,
  warmNativeSkills: mocks.warmNativeSkills,
  isNativeCommandPrompt: (text: string, harness: string) =>
    harness === "omp" && text.startsWith("/"),
}));

vi.mock("../data/sessionReferenceDirectory", () => ({
  applySessionReferencesToTurn: mocks.applySessionReferencesToTurn,
}));

import { INTERACTIVE_QUESTION_RULES } from "./interactiveQuestion";

import { preparePrompt } from "./promptPreparation";
import {
  markSilentAutoReview,
  unmarkSilentAutoReview,
} from "../../code-pipeline/model/silentAutoReview";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

beforeEach(() => {
  mocks.events.length = 0;
  mocks.applyFileMentionsToTurn.mockReset();
  mocks.applyNotesToTurn.mockReset();
  mocks.applyNotesToTurn.mockImplementation(async (text: string) => text);
  mocks.applySkillsToTurn.mockReset();
  mocks.applySessionReferencesToTurn.mockReset();
  mocks.applySessionReferencesToTurn.mockImplementation(
    async (_typed: string, prepared: string) => prepared,
  );
  mocks.warmNativeSkills.mockReset();
  mocks.warmNativeSkills.mockImplementation(() => {
    mocks.events.push("warm");
  });
});

describe("preparePrompt", () => {
  it("sends a headless Auto Review's diff prompt without expanding mentions", async () => {
    const diff = "Review this.\n@@ -1,2 +1,3 @@\n+ * @param cwd /review\n";
    markSilentAutoReview("reviewer");
    try {
      await expect(
        preparePrompt(diff, {
          harness: "claude",
          cwd: "/repo",
          sessionId: "reviewer",
        }),
      ).resolves.toBe(diff + INTERACTIVE_QUESTION_RULES);
    } finally {
      unmarkSilentAutoReview("reviewer");
    }
    expect(mocks.warmNativeSkills).not.toHaveBeenCalled();
    expect(mocks.applyFileMentionsToTurn).not.toHaveBeenCalled();
    expect(mocks.applyNotesToTurn).not.toHaveBeenCalled();
    expect(mocks.applySkillsToTurn).not.toHaveBeenCalled();
    expect(mocks.applySessionReferencesToTurn).not.toHaveBeenCalled();
  });
  it.each([
    "/workflow foo @README.md",
    "/Review_Code a:b",
    "/omp:compact custom instructions",
  ])("preserves native command arguments: %s", async (text) => {
    await expect(
      preparePrompt(text, { harness: "omp", cwd: "/repo" }),
    ).resolves.toBe(text.replace("/omp:compact", "/compact"));
    expect(mocks.applyFileMentionsToTurn).not.toHaveBeenCalled();
    expect(mocks.applyNotesToTurn).not.toHaveBeenCalled();
    expect(mocks.applySkillsToTurn).not.toHaveBeenCalled();
    expect(mocks.applySessionReferencesToTurn).not.toHaveBeenCalled();
  });
  it("starts warmup before awaiting file mentions", async () => {
    const files = deferred<string>();
    mocks.applyFileMentionsToTurn.mockImplementation(() => {
      mocks.events.push("files");
      return files.promise;
    });
    mocks.applySkillsToTurn.mockResolvedValue("prepared");

    const preparation = preparePrompt("hello", {
      harness: "pi",
      cwd: "/repo",
    });
    expect(mocks.events).toEqual(["warm", "files"]);

    files.resolve("with files");
    await expect(preparation).resolves.toBe("prepared" + INTERACTIVE_QUESTION_RULES,
    );
    expect(mocks.applyNotesToTurn).toHaveBeenCalledWith("with files");
    expect(mocks.applySkillsToTurn).toHaveBeenCalledWith("with files", {
      harness: "pi",
      cwd: "/repo",
    });
  });

  it("expands session references from the typed text, after skills", async () => {
    mocks.applyFileMentionsToTurn.mockImplementation(
      async (text: string) => `${text} +files`,
    );
    mocks.applySkillsToTurn.mockImplementation(
      async (text: string) => `${text} +skills`,
    );
    mocks.applySessionReferencesToTurn.mockImplementation(
      async (_typed: string, prepared: string) => `${prepared} +sessions`,
    );
    const context = {
      harness: "claude" as const,
      cwd: "/repo",
      sessionId: "s1",
    };

    await expect(
      preparePrompt("see @session/fix-3f2a9c1e", context),
    ).resolves.toBe("see @session/fix-3f2a9c1e +files +skills +sessions" +
        INTERACTIVE_QUESTION_RULES,
    );
    expect(mocks.applySessionReferencesToTurn).toHaveBeenCalledWith(
      "see @session/fix-3f2a9c1e",
      "see @session/fix-3f2a9c1e +files +skills",
      context,
    );
  });
});
