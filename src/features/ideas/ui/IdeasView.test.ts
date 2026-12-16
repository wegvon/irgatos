// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { IdeaCard, IdeaSearchResult, IdeasState } from "../model/ideas";
import { IdeasView } from "./IdeasView";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke,
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    isMaximized: async () => false,
    onResized: async () => () => {},
  }),
}));

let root: Root;
let container: HTMLDivElement;
let ideas: IdeasState;
let search: IdeaSearchResult;
let calls: { command: string; args: Record<string, unknown> }[];

const card = (id: string, listId: string, title: string, extra: Partial<IdeaCard> = {}): IdeaCard => ({
  id,
  listId,
  title,
  description: "",
  labelIds: [],
  project: null,
  tasks: [],
  dueAt: null,
  createdAt: 1,
  updatedAt: 1,
  sourceType: null,
  sourceUrl: null,
  sourceAuthor: null,
  assignedIrgatId: null,
  sessionId: null,
  archived: false,
  ...extra,
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  ideas = {
    boards: [
      {
        id: "b1",
        title: "Ideas",
        createdAt: 1,
        labels: [{ id: "l1", name: "voice", color: "blue" }],
        lists: [
          {
            id: "inbox",
            title: "Inbox",
            cards: [
              card("c1", "inbox", "Read summaries aloud", {
                labelIds: ["l1"],
                project: "/work/irgatos",
                tasks: [
                  { id: "t1", text: "try Kahya", done: true },
                  { id: "t2", text: "ship", done: false },
                ],
              }),
              card("c2", "inbox", "Coffee subscription"),
            ],
          },
          { id: "next", title: "Next up", cards: [] },
        ],
      },
      { id: "b2", title: "Personal", createdAt: 2, labels: [], lists: [{ id: "p", title: "Inbox", cards: [] }] },
    ],
  };
  search = { hits: [], semantic: "off", note: null };
  calls = [];
  invoke.mockReset();
  invoke.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
    calls.push({ command, args });
    if (command === "ideas_load") return structuredClone(ideas);
    if (command === "ideas_search") return search;
    if (command === "ideas_card_create") {
      const input = args.card as IdeaCard;
      return { ...input, listId: args.listId, createdAt: 2, updatedAt: 2 };
    }
    if (command === "ideas_card_update") {
      const input = args.card as IdeaCard;
      return { ...card(input.id, "inbox", input.title), ...input, updatedAt: 3 };
    }
    if (command === "notes_upsert") return { ...(args.note as object), slug: "n" };
    if (command.startsWith("ideas_")) return null;
    if (command.startsWith("plugin:event|")) return 1;
    throw new Error(`Unexpected command: ${command}`);
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function render(props: Partial<Parameters<typeof IdeasView>[0]> = {}) {
  await act(async () =>
    root.render(createElement(IdeasView, { recents: [], onClose: () => {}, ...props })),
  );
  await act(async () => {});
}

const writes = (command: string) =>
  calls.filter((call) => call.command === command).map((call) => call.args);

function cardIds(listId: string) {
  return [
    ...container.querySelectorAll<HTMLElement>(`[data-idea-list="${listId}"] [data-idea-card]`),
  ].map((element) => element.dataset.ideaCard);
}

function button(text: string, scope: ParentNode = document) {
  return [...scope.querySelectorAll<HTMLButtonElement>("button")].find(
    (element) => element.textContent?.trim() === text,
  )!;
}

async function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = Object.getPrototypeOf(element);
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  await act(async () => {
    setter.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function press(element: Element, key: string) {
  await act(async () => {
    element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
}

it("shows the board's lists and cards with labels, project and checklist", async () => {
  await render();
  expect(cardIds("inbox")).toEqual(["c1", "c2"]);
  const first = container.querySelector('[data-idea-card="c1"]')!;
  expect(first.textContent).toContain("voice");
  expect(first.textContent).toContain("irgatos");
  expect(first.textContent).toContain("1/2");
  expect(container.textContent).toContain("2 ideas");
});

it("quick-adds an idea with a #label taken out of the title", async () => {
  await render();
  const list = container.querySelector('[data-idea-list="next"]')!;
  await act(async () => button("Add idea", list).click());
  const box = list.querySelector("textarea")!;
  await type(box, "Podcast mode #voice");
  await press(box, "Enter");
  const [created] = writes("ideas_card_create");
  expect(created.listId).toBe("next");
  expect(created.card).toMatchObject({ title: "Podcast mode", labelIds: ["l1"], project: null });
  expect(cardIds("next")).toHaveLength(1);
});

it("filters cards by label", async () => {
  await render();
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Filter"]')!.click());
  await act(async () => button("voice", container).click());
  expect(cardIds("inbox")).toEqual(["c1"]);
  await act(async () => button("Clear filter", container).click());
  expect(cardIds("inbox")).toEqual(["c1", "c2"]);
});

it("opens a card and saves checklist changes", async () => {
  await render();
  await act(async () => container.querySelector<HTMLElement>('[data-idea-card="c1"]')!.click());
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.querySelector<HTMLTextAreaElement>('[aria-label="Idea title"]')!.value).toBe(
    "Read summaries aloud",
  );
  await act(async () =>
    dialog.querySelector<HTMLButtonElement>('[role="checkbox"][aria-label="ship"]')!.click(),
  );
  const [update] = writes("ideas_card_update");
  expect((update.card as IdeaCard).tasks.map((task) => task.done)).toEqual([true, true]);
});

it("deletes a card from its dialog and brings it back with undo", async () => {
  await render();
  await act(async () => container.querySelector<HTMLElement>('[data-idea-card="c2"]')!.click());
  await act(async () => button("Delete").click());
  await act(async () => button("Delete idea").click());
  expect(writes("ideas_card_delete")).toEqual([{ id: "c2" }]);
  expect(cardIds("inbox")).toEqual(["c1"]);
  await act(async () => button("Undo").click());
  await act(async () => {});
  expect(writes("ideas_card_restore")[0]).toMatchObject({ index: 1, card: { id: "c2" } });
});

it("searches by words and meaning and opens a hit on another board", async () => {
  vi.useFakeTimers();
  ideas.boards[1].lists[0].cards = [card("c9", "p", "Morning pages journal")];
  search = {
    hits: [
      { cardId: "c9", score: 0.03, semanticOnly: true },
      { cardId: "c2", score: 0.02, semanticOnly: false },
    ],
    semantic: "on",
    note: null,
  };
  await render();
  const input = container.querySelector<HTMLInputElement>('[aria-label="Search ideas"]')!;
  await type(input, "writing habit");
  await act(async () => {
    vi.advanceTimersByTime(300);
  });
  await act(async () => {});
  expect(writes("ideas_search")).toEqual([{ query: "writing habit", limit: 20 }]);
  const options = [...container.querySelectorAll('[role="option"]')];
  expect(options).toHaveLength(2);
  expect(options[0].textContent).toContain("Morning pages journal");
  expect(options[0].textContent).toContain("meaning");
  expect(options[0].textContent).toContain("Personal · Inbox");
  expect(container.textContent).toContain("Words and meaning");
  await press(input, "Enter");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Personal");
  expect(container.querySelector('[role="tab"][aria-selected="true"]')!.textContent).toBe("Personal");
});

it("points to settings when search by meaning is off", async () => {
  vi.useFakeTimers();
  const onOpenSettings = vi.fn();
  search = { hits: [{ cardId: "c2", score: 1, semanticOnly: false }], semantic: "off", note: null };
  await render({ onOpenSettings });
  await type(container.querySelector<HTMLInputElement>('[aria-label="Search ideas"]')!, "coffee");
  await act(async () => {
    vi.advanceTimersByTime(300);
  });
  await act(async () => {});
  expect(container.textContent).toContain("Matching words only");
  await act(async () => button("Open settings", container).click());
  expect(onOpenSettings).toHaveBeenCalled();
});

it("shows no date until a due date is added", async () => {
  await render();
  await act(async () => container.querySelector<HTMLElement>('[data-idea-card="c2"]')!.click());
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.querySelector('[aria-label="Due date"]')).toBeNull();
  await act(async () => button("Add a due date", dialog).click());
  const input = dialog.querySelector<HTMLInputElement>('[aria-label="Due date"]')!;
  expect(input.value).toBe("");
  await type(input, "2026-10-20");
  const [update] = writes("ideas_card_update");
  expect((update.card as IdeaCard).dueAt).not.toBeNull();
});

async function openDialog(id: string) {
  await act(async () => container.querySelector<HTMLElement>(`[data-idea-card="${id}"]`)!.click());
  return document.querySelector('[role="dialog"]')!;
}

const lastUpdate = () => writes("ideas_card_update").at(-1)!.card as IdeaCard;

it("keeps a new title when the dialog closes with other edits pending", async () => {
  await render();
  const dialog = await openDialog("c2");
  await act(async () => button("voice", dialog).click());
  const title = dialog.querySelector<HTMLTextAreaElement>('[aria-label="Idea title"]')!;
  await type(title, "Coffee club");
  await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
  const saved = lastUpdate();
  expect(saved.title).toBe("Coffee club");
  // The label toggled before is not lost by the closing save.
  expect(saved.labelIds).toEqual(["l1"]);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("lets Escape cancel a description edit without closing the dialog", async () => {
  await render();
  const dialog = await openDialog("c2");
  const box = dialog.querySelector<HTMLTextAreaElement>('[aria-label="Description"]')!;
  await type(box, "half a thought");
  await press(box, "Escape");
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  expect(box.value).toBe("");
  expect(writes("ideas_card_update")).toHaveLength(0);
});

it("keeps a save error on screen, inside the open dialog", async () => {
  const base = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    if (command === "ideas_card_update") throw new Error("Disk is full.");
    return base(command, args);
  });
  await render();
  const dialog = await openDialog("c1");
  await act(async () =>
    dialog.querySelector<HTMLButtonElement>('[role="checkbox"][aria-label="ship"]')!.click(),
  );
  await act(async () => {});
  expect(dialog.querySelector('[role="alert"]')?.textContent).toContain("Disk is full.");
});

it("adds a list once, even when its field blurs after Enter", async () => {
  await render();
  await act(async () => button("Add list", container).click());
  const input = container.querySelector<HTMLInputElement>('[aria-label="List name"]')!;
  await type(input, "Later");
  await press(input, "Enter");
  await act(async () => input.dispatchEvent(new FocusEvent("blur")));
  expect(writes("ideas_list_create")).toHaveLength(1);
});

it("closes the board menu on a second click of its button", async () => {
  await render();
  const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Board options"]')!;
  await act(async () => toggle.click());
  expect(container.querySelector('[role="menu"]')).not.toBeNull();
  await act(async () => {
    toggle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    toggle.click();
  });
  expect(container.querySelector('[role="menu"]')).toBeNull();
});

it("drops a label filter once the label is gone", async () => {
  await render();
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Filter"]')!.click());
  await act(async () => button("voice", container).click());
  expect(cardIds("inbox")).toEqual(["c1"]);
  // Deleted elsewhere: the next load no longer has the label.
  ideas.boards[0].labels = [{ id: "l2", name: "later", color: "red" }];
  ideas.boards[0].lists[0].cards[0].labelIds = [];
  const dialog = await openDialog("c1");
  await act(async () => button("Edit labels", dialog).click());
  await type(dialog.querySelector<HTMLInputElement>('[aria-label="New label name"]')!, "later");
  await act(async () => button("Add", dialog).click());
  await act(async () => {});
  expect(cardIds("inbox")).toEqual(["c1", "c2"]);
});

it("archives an idea and brings it back with Cmd+Z", async () => {
  await render();
  const dialog = await openDialog("c2");
  await act(async () => button("Archive", dialog).click());
  expect(lastUpdate().archived).toBe(true);
  expect(cardIds("inbox")).toEqual(["c1"]);
  expect(container.textContent).toContain("Idea archived.");
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true }));
  });
  expect(lastUpdate().archived).toBe(false);
  expect(cardIds("inbox")).toEqual(["c1", "c2"]);
});

it("commits a typed label name when Done is pressed", async () => {
  await render();
  const dialog = await openDialog("c2");
  await act(async () => button("Edit labels", dialog).click());
  await type(dialog.querySelector<HTMLInputElement>('[aria-label="New label name"]')!, "later");
  await act(async () => button("Done", dialog).click());
  await act(async () => {});
  expect(writes("ideas_label_save")[0]).toMatchObject({ label: { name: "later" } });
});

it("hides its own title bar when docked", async () => {
  await render({ docked: true });
  expect(container.querySelector("[data-tauri-drag-region]")).toBeNull();
  expect(container.querySelector('[aria-label="Search ideas"]')).not.toBeNull();
});

it("saves an idea as a note and starts a research chat", async () => {
  localStorage.setItem("irgat:irgat-roster", JSON.stringify([{ id: "infra", name: "Infra" }]));
  const onResearchIdea = vi.fn(async () => "chat-1");
  await render({ onResearchIdea });
  const dialog = await openDialog("c1");
  await act(async () => button("Save as Note", dialog).click());
  await act(async () => {});
  const [note] = writes("notes_upsert");
  expect(note.note).toMatchObject({ title: "Read summaries aloud", tags: ["idea"] });
  expect((note.note as { body: string }).body).toContain("- [x] try Kahya");
  expect(dialog.textContent).toContain("Saved as a note.");
  await act(async () => button("Research with Irgat", dialog).click());
  await act(async () => button("Infra", dialog).click());
  await act(async () => {});
  expect(onResearchIdea).toHaveBeenCalledWith(
    "infra",
    "Idea: Read summaries aloud",
    expect.stringContaining("try Kahya"),
  );
  expect(lastUpdate()).toMatchObject({ assignedIrgatId: "infra", sessionId: "chat-1" });
  expect(dialog.textContent).toContain("Infra is looking into it.");
});

it("shows a quick-added idea even while the Archived filter is on", async () => {
  ideas.boards[0].lists[1].cards = [card("old", "next", "Old idea", { archived: true })];
  await render();
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Filter"]')!.click());
  await act(async () => button("Archived", container).click());
  expect(cardIds("next")).toEqual(["old"]);
  expect(container.querySelector('[data-idea-list="next"]')!.textContent).toContain("1/1");
  const list = container.querySelector('[data-idea-list="next"]')!;
  await act(async () => button("Add idea", list).click());
  const box = list.querySelector("textarea")!;
  await type(box, "Fresh idea");
  await press(box, "Enter");
  const [created] = writes("ideas_card_create");
  expect(cardIds("next")).toEqual([(created.card as IdeaCard).id]);
});

it("never undoes an older delete after a later edit", async () => {
  await render();
  await act(async () => container.querySelector<HTMLElement>('[data-idea-card="c2"]')!.click());
  await act(async () => button("Delete").click());
  await act(async () => button("Delete idea").click());
  const dialog = await openDialog("c1");
  await act(async () => button("voice", dialog).click());
  await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true }));
  });
  expect(writes("ideas_card_restore")).toHaveLength(0);
  expect(writes("ideas_card_move")).toHaveLength(0);
});

it("marks archived ideas in search results", async () => {
  vi.useFakeTimers();
  ideas.boards[0].lists[0].cards[1].archived = true;
  search = { hits: [{ cardId: "c2", score: 1, semanticOnly: false }], semantic: "off", note: null };
  await render();
  await type(container.querySelector<HTMLInputElement>('[aria-label="Search ideas"]')!, "coffee");
  await act(async () => {
    vi.advanceTimersByTime(300);
  });
  await act(async () => {});
  expect(container.querySelector('[role="option"]')!.textContent).toContain("· archived");
});
