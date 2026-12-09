import { describe, expect, it, vi } from "vitest";
import {
  appendNoteReference,
  composeNoteMessage,
  injectNotePrompt,
  isNoteMentionPath,
  noteCardMeta,
  noteMentionLabel,
  notePreview,
  noteSourceProject,
  noteSlugsInText,
  notesAsProjectFiles,
  normalizeNoteTags,
  noteTitle,
  rankNoteFiles,
  resolveNotePromptAssets,
  type Note,
} from "./notes";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke,
}));

function note(
  partial: Partial<Note> & Pick<Note, "id" | "slug" | "title">,
): Note {
  return {
    body: "",
    tags: [],
    slugPending: false,
    createdAt: 1,
    updatedAt: 1,
    ...partial,
  };
}

describe("noteTitle", () => {
  it("uses the first heading", () => {
    expect(noteTitle("intro\n# Auth approach\n\nbody")).toBe("Auth approach");
  });

  it("falls back to the first prose line", () => {
    expect(noteTitle("Ship the notes overlay first.")).toBe(
      "Ship the notes overlay first.",
    );
  });

  it("returns Untitled when empty", () => {
    expect(noteTitle("   \n```\ncode\n```\n")).toBe("Untitled");
  });
});

describe("normalizeNoteTags", () => {
  it("normalizes, deduplicates, and drops empty tags", () => {
    expect(
      normalizeNoteTags([" Ideas ", "#Project Docs", "ideas", "###"]),
    ).toEqual(["ideas", "project-docs"]);
  });
});

describe("notePreview", () => {
  it("skips the title heading", () => {
    expect(notePreview("# Auth\n\nKeep it global.", "Auth")).toBe(
      "Keep it global.",
    );
  });
});

describe("noteSourceProject", () => {
  it("uses the folder name", () => {
    expect(noteSourceProject("/Users/me/code/agent-terminal")).toBe(
      "agent-terminal",
    );
  });

  it("returns null when there is no project", () => {
    expect(noteSourceProject(undefined)).toBeNull();
    expect(noteSourceProject("~")).toBeNull();
    expect(noteSourceProject("/")).toBeNull();
  });
});

describe("note mentions", () => {
  it("collects unique @note/slug tokens", () => {
    expect(
      noteSlugsInText("See @note/auth and @note/auth plus @note/plan-2."),
    ).toEqual(["auth", "plan-2"]);
  });

  it("reads a mention that follows punctuation, not one inside a word", () => {
    expect(
      noteSlugsInText('(@note/auth), "@note/plan-2", [@note/ideas] “@note/finance”'),
    ).toEqual(["auth", "plan-2", "ideas", "finance"]);
    expect(noteSlugsInText("mail@note/auth and x@note/plan")).toEqual([]);
  });

  it("injects referenced bodies after the prompt", () => {
    expect(
      injectNotePrompt("Use this.", [
        note({
          id: "n1",
          slug: "auth",
          title: "Auth",
          body: "Use a cookie.",
        }),
      ]),
    ).toBe('Use this.\n\n---\nReferenced note "Auth":\n\nUse a cookie.');
  });

  it("maps notes to mention files", () => {
    const files = notesAsProjectFiles([
      note({ id: "abc", slug: "auth", title: "Auth" }),
    ]);
    expect(files[0]).toEqual({
      name: "Auth",
      path: "note:abc",
      relative: "note/auth",
    });
    expect(isNoteMentionPath(files[0]!.path)).toBe(true);
    expect(
      noteMentionLabel(note({ id: "abc", slug: "auth", title: "Auth" })),
    ).toBe("note/auth");
  });
});

describe("composeNoteMessage", () => {
  const card = {
    id: "n1",
    slug: "auth",
    title: "Auth",
    body: "Use a cookie.",
  };

  it("sends a lead-in plus the note when the textarea is empty", () => {
    expect(composeNoteMessage(card, "  ")).toBe(
      'Use this note.\n\n---\nReferenced note "Auth":\n\nUse a cookie.',
    );
  });

  it("keeps the user's message and appends the note", () => {
    expect(composeNoteMessage(card, "Start with the cookie.")).toBe(
      'Start with the cookie.\n\n---\nReferenced note "Auth":\n\nUse a cookie.',
    );
  });

  it("passes the draft through when there is no card", () => {
    expect(composeNoteMessage(undefined, " hello ")).toBe("hello");
  });
});

describe("noteCardMeta", () => {
  it("drops the body so the thread chip can persist without the prompt dump", () => {
    expect(
      noteCardMeta({
        id: "n1",
        slug: "overview",
        title: "Overview",
        body: "long secret body",
        sourceCwd: "/tmp/project",
      }),
    ).toEqual({
      id: "n1",
      slug: "overview",
      title: "Overview",
      sourceCwd: "/tmp/project",
    });
  });
});

describe("appendNoteReference", () => {
  it("separates from existing draft text", () => {
    expect(appendNoteReference("hello", "Auth", "Use a cookie.")).toBe(
      "hello\n\nNote: Auth\n\nUse a cookie.\n\n",
    );
    expect(appendNoteReference("", "Auth", "Use a cookie.")).toBe(
      "Note: Auth\n\nUse a cookie.\n\n",
    );
  });
});

describe("rankNoteFiles", () => {
  const notes = [
    note({ id: "a", slug: "alpha", title: "Alpha", updatedAt: 2 }),
    note({ id: "b", slug: "beta", title: "Beta plan", updatedAt: 3 }),
  ];

  it("keeps recency order without a query", () => {
    expect(rankNoteFiles(notes, "").map((file) => file.path)).toEqual([
      "note:b",
      "note:a",
    ]);
  });

  it("fuzzy-matches titles", () => {
    expect(rankNoteFiles(notes, "plan").map((file) => file.path)).toEqual([
      "note:b",
    ]);
  });

  it("fuzzy-matches tags", () => {
    const tagged = [
      note({
        id: "a",
        slug: "reference",
        title: "Reference",
        tags: ["important-links"],
      }),
    ];
    expect(rankNoteFiles(tagged, "important").map((file) => file.path)).toEqual(
      ["note:a"],
    );
  });
});

describe("noteMentionLabel", () => {
  it("prefixes the slug", () => {
    expect(
      noteMentionLabel(note({ id: "n", slug: "auth", title: "Auth" })),
    ).toBe("note/auth");
  });
});

describe("resolveNotePromptAssets", () => {
  it("swaps a note image reference for the file an Irgat can open", async () => {
    invoke.mockReset();
    invoke.mockResolvedValue(
      "/Users/turel/Library/Application Support/irgatos/note-assets/n1/shot.png",
    );
    const text = "Look at this:\n\n![shot](/note-assets/n1/shot.png)";

    await expect(resolveNotePromptAssets(text)).resolves.toBe(
      "Look at this:\n\n![shot](/Users/turel/Library/Application Support/irgatos/note-assets/n1/shot.png)",
    );
    expect(invoke).toHaveBeenCalledWith("notes_image_path", {
      asset: "/note-assets/n1/shot.png",
    });
  });

  it("keeps a reference whose image was deleted with its note", async () => {
    invoke.mockReset();
    invoke.mockRejectedValue(new Error("missing"));
    const text = "![gone](/note-assets/n1/gone.png)";

    await expect(resolveNotePromptAssets(text)).resolves.toBe(text);
  });

  it("leaves a note without images alone", async () => {
    invoke.mockReset();

    await expect(resolveNotePromptAssets("Just words.")).resolves.toBe(
      "Just words.",
    );
    expect(invoke).not.toHaveBeenCalled();
  });
});
