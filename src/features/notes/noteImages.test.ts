import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  insertNoteImagesMarkdown,
  isNoteImagePath,
  noteImageMarkdown,
  savePastedNoteImages,
  type NoteImageAsset,
} from "./noteImages";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke,
}));

beforeEach(() => {
  invoke.mockReset();
});

const image: NoteImageAsset = {
  name: "Architecture [draft].png",
  markdownPath: "/note-assets/note-1/123-architecture-draft.png",
};

describe("note image markdown", () => {
  it("escapes image names used as alt text", () => {
    expect(noteImageMarkdown(image)).toBe(
      "![Architecture \\[draft\\].png](/note-assets/note-1/123-architecture-draft.png)",
    );
  });

  it("inserts images as blocks at the cursor", () => {
    expect(insertNoteImagesMarkdown("BeforeAfter", 6, 6, [image])).toEqual({
      value:
        "Before\n\n![Architecture \\[draft\\].png](/note-assets/note-1/123-architecture-draft.png)\n\nAfter",
      cursor: 85,
    });
  });

  it("replaces the selection and separates multiple images", () => {
    const second = {
      name: "flow.png",
      markdownPath: "/note-assets/note-1/456-flow.png",
    };
    expect(
      insertNoteImagesMarkdown("Top\nreplace\nBottom", 4, 12, [image, second]),
    ).toEqual({
      value: [
        "Top",
        "",
        noteImageMarkdown(image),
        "",
        noteImageMarkdown(second),
        "",
        "Bottom",
      ].join("\n"),
      cursor: 129,
    });
  });

  it("recognizes only note asset references", () => {
    expect(isNoteImagePath(image.markdownPath)).toBe(true);
    expect(isNoteImagePath("https://example.com/image.png")).toBe(false);
  });
});

describe("savePastedNoteImages", () => {
  const pasted = (name: string, type: string) =>
    new File([new Uint8Array([1, 2, 3])], name, { type });

  it("sends a pasted image's bytes to the note's asset folder", async () => {
    invoke.mockImplementation(
      async (_command: string, args: { extension: string; alt?: string }) => ({
        name: args.alt ?? `image.${args.extension}`,
        markdownPath: `/note-assets/note-1/7-shot.${args.extension}`,
      }),
    );

    await expect(
      savePastedNoteImages("note-1", [pasted("shot.png", "image/png")]),
    ).resolves.toEqual([
      {
        name: "shot.png",
        markdownPath: "/note-assets/note-1/7-shot.png",
      },
    ]);
    expect(invoke).toHaveBeenCalledWith("notes_save_image_bytes", {
      noteId: "note-1",
      bytes: [1, 2, 3],
      extension: "png",
      alt: "shot.png",
    });
  });

  it("names a clipboard image from its type when it has no name", async () => {
    invoke.mockResolvedValue({
      name: "image.webp",
      markdownPath: "/note-assets/note-1/8-image.webp",
    });

    await savePastedNoteImages("note-1", [pasted("", "image/webp")]);

    expect(invoke).toHaveBeenCalledWith("notes_save_image_bytes", {
      noteId: "note-1",
      bytes: [1, 2, 3],
      extension: "webp",
    });
  });

  it("keeps what it saved when another pasted image fails", async () => {
    invoke
      .mockResolvedValueOnce({
        name: "good.png",
        markdownPath: "/note-assets/note-1/9-good.png",
      })
      .mockRejectedValueOnce(new Error("Disk full"));

    await expect(
      savePastedNoteImages("note-1", [
        pasted("good.png", "image/png"),
        pasted("bad.png", "image/png"),
      ]),
    ).resolves.toEqual([
      { name: "good.png", markdownPath: "/note-assets/note-1/9-good.png" },
    ]);
  });

  it("refuses a paste with no image in it", async () => {
    await expect(
      savePastedNoteImages("note-1", [pasted("notes.txt", "text/plain")]),
    ).rejects.toThrow("Paste a PNG, JPG, GIF, WebP, or SVG image.");
    expect(invoke).not.toHaveBeenCalled();
  });
});
