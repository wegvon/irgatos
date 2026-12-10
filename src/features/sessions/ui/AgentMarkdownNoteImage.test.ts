// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentMarkdown } from "./AgentMarkdown";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  convertFileSrc: (path: string) => `asset://localhost/${path}`,
}));

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  invoke.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function renderNoteImage(asset: string) {
  await act(async () =>
    root.render(
      createElement(AgentMarkdown, {
        text: `![Diagram](/note-assets/${asset})`,
      }),
    ),
  );
}

it("swaps a note image reference for the file behind it", async () => {
  invoke.mockResolvedValue("/Users/me/notes/note-1/diagram.png");

  await renderNoteImage("note-1/diagram.png");

  const image = container.querySelector<HTMLImageElement>("img")!;
  expect(image.getAttribute("alt")).toBe("Diagram");
  expect(image.getAttribute("src")).toBe(
    "asset://localhost//Users/me/notes/note-1/diagram.png",
  );
  expect(image.dataset.noteImage).toBe("/note-assets/note-1/diagram.png");
  expect(invoke).toHaveBeenCalledWith("notes_image_path", {
    asset: "/note-assets/note-1/diagram.png",
  });
});

it("says so when the note's image is gone instead of showing a broken one", async () => {
  invoke.mockRejectedValue(new Error("missing"));

  await renderNoteImage("note-2/deleted.png");

  expect(container.querySelector("img")).toBeNull();
  expect(container.textContent).toContain("Image unavailable");
});
