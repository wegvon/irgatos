// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetKanbanBoards, type KanbanBoard, type KanbanCard } from "../model/kanban";
import { KanbanView } from "./KanbanView";
import { labelTone } from "./KanbanCardItem";
import { columnDropSide } from "./useColumnDrag";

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

const PROJECT = "/work/Edefyn";
let root: Root;
let container: HTMLDivElement;
let board: KanbanBoard;
let calls: { command: string; args: Record<string, unknown> }[];

function card(id: string, columnId: string, title: string, labels: string[] = []): KanbanCard {
  return { id, columnId, title, notes: "", labels, createdAt: 1, updatedAt: 1 };
}

function seedBoard(withCards = true): KanbanBoard {
  const column = (id: string, title: string, cards: KanbanCard[] = []) => ({
    id,
    title,
    cards,
    createdAt: 1,
    updatedAt: 1,
  });
  return {
    id: "board-1",
    project: PROJECT,
    createdAt: 1,
    columns: [
      column(
        "backlog",
        "Backlog",
        withCards
          ? [card("c1", "backlog", "Write release notes"), card("c2", "backlog", "Fix login", ["bug"])]
          : [],
      ),
      column("doing", "In progress", withCards ? [card("c3", "doing", "Ship board")] : []),
      column("review", "Review"),
      column("done", "Done"),
    ],
  };
}

beforeEach(() => {
  forgetKanbanBoards();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  board = seedBoard();
  calls = [];
  invoke.mockReset();
  invoke.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
    calls.push({ command, args });
    if (command === "kanban_board") return structuredClone(board);
    if (command === "kanban_card_create") {
      const input = args.card as KanbanCard;
      return { ...input, columnId: args.columnId, createdAt: 2, updatedAt: 2 };
    }
    if (command.startsWith("kanban_card_restore")) return args.card;
    if (command === "kanban_card_link_session") {
      const found = board.columns.flatMap((column) => column.cards).find((item) => item.id === args.id)!;
      return {
        ...found,
        session: args.sessionId
          ? { id: args.sessionId, status: "finished", title: "Picked session", harness: "codex", saved: true }
          : null,
      };
    }
    if (command === "session_list_by_project") {
      return [{ id: "s9", cwd: PROJECT, harness: "codex", title: "Picked session", updatedAt: 5 }];
    }
    if (command.startsWith("kanban_")) return null;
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

type ViewProps = Partial<Parameters<typeof KanbanView>[0]>;

async function render(cwd = PROJECT, props: ViewProps = {}) {
  await act(async () =>
    root.render(
      createElement(KanbanView, {
        cwd,
        recents: [{ path: PROJECT, openedAt: 1 }],
        onClose: () => {},
        ...props,
      }),
    ),
  );
  await act(async () => {});
}

function writes(command: string) {
  return calls.filter((call) => call.command === command).map((call) => call.args);
}

function cardElement(id: string) {
  return container.querySelector<HTMLElement>(`[data-kanban-card="${id}"]`)!;
}

function columnCards(columnId: string) {
  return [
    ...container.querySelectorAll<HTMLElement>(
      `[data-kanban-column="${columnId}"] [data-kanban-card]`,
    ),
  ].map((element) => element.dataset.kanbanCard);
}

async function press(target: Element, key: string, init: KeyboardEventInit = {}) {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  });
}

function typeInto(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype =
    field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

function button(label: string) {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (element) => element.textContent?.trim().startsWith(label) || element.getAttribute("aria-label") === label,
  );
}

it("shows every project's work when the active folder is not a project", async () => {
  await render("~");
  expect(container.querySelector("[data-kanban-all]")).not.toBeNull();
  expect(writes("kanban_board")).toEqual([{ project: PROJECT }]);
});

describe("all projects", () => {
  it("opens on every board at once, naming each card's project", async () => {
    await render(PROJECT, { openOnAllProjects: true });
    const columns = [...container.querySelectorAll("[data-kanban-all-column]")].map(
      (column) => column.getAttribute("aria-label"),
    );
    expect(columns).toEqual(["Backlog", "In progress", "Review", "Done"]);
    expect(container.querySelector("[data-kanban-card-project]")?.textContent).toBe("Edefyn");
    expect(container.textContent).toContain("Nothing waiting on you");
  });

  it("completes a card into Done and hands a card without a session to the main Irgat", async () => {
    const onAskMainIrgat = vi.fn(async () => {});
    await render(PROJECT, { openOnAllProjects: true, onAskMainIrgat });
    const actions = container.querySelector<HTMLElement>('[data-card-actions="c3"]')!;
    const byText = (text: string) =>
      [...actions.querySelectorAll("button")].find((entry) => entry.textContent === text)!;
    await act(async () => byText("Let AI finish").click());
    expect(onAskMainIrgat).toHaveBeenCalledWith(expect.stringContaining('"Ship board" (card id c3)'));
    await act(async () => byText("Complete").click());
    expect(writes("kanban_card_move")).toEqual([{ id: "c3", columnId: "done", index: 0 }]);
    const done = container.querySelector('[data-kanban-all-column="done"]')!;
    expect(done.textContent).toContain("Ship board");
  });

  it("continues a card's stopped session from the board", async () => {
    board.columns[1]!.cards[0]!.session = {
      id: "s1",
      status: "stopped",
      title: "Ship it",
      harness: "codex",
      saved: true,
    };
    const onSendToSession = vi.fn(async () => {});
    await render(PROJECT, { openOnAllProjects: true, onSendToSession });
    const actions = container.querySelector<HTMLElement>('[data-card-actions="c3"]')!;
    const continueButton = [...actions.querySelectorAll("button")].find(
      (entry) => entry.textContent === "Continue",
    )!;
    await act(async () => continueButton.click());
    expect(onSendToSession).toHaveBeenCalledWith("s1", "Continue where you left off.");
  });

  it("opens a card where it is seen, and on its project's board when asked", async () => {
    await render(PROJECT, { openOnAllProjects: true });
    await act(async () => cardElement("c1").click());
    // The card opens over the board it was seen on, without leaving it.
    expect(container.querySelector("[data-kanban-all]")).not.toBeNull();
    expect(document.querySelector("[data-kanban-card-dialog]")).not.toBeNull();
    await act(async () => button("Open on its board")!.click());
    expect(container.querySelector("[data-kanban-all]")).toBeNull();
    expect(container.querySelector("[data-kanban-column]")).not.toBeNull();
  });
});

it("shows the empty board hint and files quick-add tags as labels", async () => {
  board = seedBoard(false);
  await render();
  expect(container.textContent).toContain("Nothing on the Edefyn board yet");
  expect(
    [...container.querySelectorAll("[data-kanban-column] h3")].map((title) => title.textContent),
  ).toEqual(["Backlog", "In progress", "Review", "Done"]);

  await act(async () => button("Add card to Backlog")!.click());
  const field = container.querySelector<HTMLTextAreaElement>('[aria-label="New card title"]')!;
  await act(async () => typeInto(field, "Fix login redirect #bug"));
  await press(field, "Enter");

  expect(writes("kanban_card_create")).toEqual([
    {
      columnId: "backlog",
      card: { id: expect.any(String), title: "Fix login redirect", notes: "", labels: ["bug"] },
      index: null,
    },
  ]);
  expect(columnCards("backlog")).toHaveLength(1);
  expect(container.textContent).not.toContain("Nothing on the Edefyn board yet");
});

it("moves a card with Alt+Arrow and with a Space lift", async () => {
  await render();
  await act(async () => cardElement("c1").focus());
  await press(cardElement("c1"), "ArrowRight", { altKey: true });
  expect(columnCards("doing")).toEqual(["c1", "c3"]);
  expect(writes("kanban_card_move")).toEqual([{ id: "c1", columnId: "doing", index: 0 }]);
  expect(document.activeElement).toBe(cardElement("c1"));

  await press(cardElement("c2"), " ");
  await press(cardElement("c2"), "ArrowRight");
  await press(cardElement("c2"), "ArrowRight");
  await press(cardElement("c2"), "ArrowDown");
  expect(columnCards("review")).toEqual(["c2"]);
  expect(writes("kanban_card_move")).toHaveLength(1);
  await press(cardElement("c2"), " ");
  expect(writes("kanban_card_move")[1]).toEqual({ id: "c2", columnId: "review", index: 0 });
});

it("puts a lifted card back on Escape without saving", async () => {
  await render();
  await press(cardElement("c1"), " ");
  await press(cardElement("c1"), "ArrowRight");
  expect(columnCards("doing")).toContain("c1");
  await press(cardElement("c1"), "Escape");
  expect(columnCards("backlog")).toEqual(["c1", "c2"]);
  expect(writes("kanban_card_move")).toHaveLength(0);
});

it("moves focus between cards with the arrow keys", async () => {
  await render();
  await act(async () => cardElement("c1").focus());
  await press(cardElement("c1"), "ArrowDown");
  expect(document.activeElement).toBe(cardElement("c2"));
  await press(cardElement("c2"), "ArrowRight");
  expect(document.activeElement).toBe(cardElement("c3"));
  expect(cardElement("c3").tabIndex).toBe(0);
  expect(cardElement("c1").tabIndex).toBe(-1);
});

it("undoes a card delete from the toast and with the shortcut", async () => {
  await render();
  await press(cardElement("c1"), "Delete");
  expect(columnCards("backlog")).toEqual(["c2"]);
  expect(writes("kanban_card_delete")).toEqual([{ id: "c1" }]);
  expect(container.querySelector("[data-kanban-toast='undo']")?.textContent).toContain(
    "Deleted “Write release notes”",
  );

  await act(async () => button("Undo")!.click());
  expect(columnCards("backlog")).toEqual(["c1", "c2"]);
  expect(writes("kanban_card_restore")).toEqual([
    { card: expect.objectContaining({ id: "c1" }), index: 0 },
  ]);

  await press(cardElement("c2"), "Delete");
  await press(container.querySelector("[data-kanban-board]")!, "z", { ctrlKey: true });
  expect(columnCards("backlog")).toEqual(["c1", "c2"]);
  expect(writes("kanban_card_restore")).toHaveLength(2);
});

it("confirms before deleting a column that still has cards", async () => {
  await render();
  await act(async () => button("Backlog column actions")!.click());
  const remove = [...document.querySelectorAll<HTMLElement>("[role='menuitem']")].find(
    (item) => item.textContent?.includes("Delete column"),
  )!;
  await act(async () => remove.click());
  expect(document.body.textContent).toContain("The column and its 2 cards will be deleted.");
  expect(writes("kanban_column_delete")).toHaveLength(0);

  await act(async () => button("Delete column")!.click());
  expect(writes("kanban_column_delete")).toEqual([{ id: "backlog" }]);
  expect(container.querySelector("[data-kanban-column='backlog']")).toBeNull();

  await act(async () => button("Undo")!.click());
  expect(columnCards("backlog")).toEqual(["c1", "c2"]);
  expect(writes("kanban_column_restore")).toEqual([
    { boardId: "board-1", column: expect.objectContaining({ id: "backlog" }), index: 0 },
  ]);
});

it("deletes an empty column straight away with undo", async () => {
  await render();
  await act(async () => button("Done column actions")!.click());
  const remove = [...document.querySelectorAll<HTMLElement>("[role='menuitem']")].find(
    (item) => item.textContent?.includes("Delete column"),
  )!;
  await act(async () => remove.click());
  expect(writes("kanban_column_delete")).toEqual([{ id: "done" }]);
  expect(container.querySelector("[data-kanban-toast='undo']")?.textContent).toContain(
    "Deleted “Done”",
  );
});

it("filters by label and says when nothing matches", async () => {
  await render();
  const filter = container.querySelector<HTMLInputElement>('[aria-label="Filter cards"]')!;
  await act(async () => typeInto(filter, "#bug"));
  expect(columnCards("backlog")).toEqual(["c2"]);
  expect(columnCards("doing")).toEqual([]);
  expect(container.querySelector("[data-kanban-column='doing']")?.textContent).toContain(
    "No matching cards",
  );

  await act(async () => typeInto(filter, "nothing-like-this"));
  expect(container.textContent).toContain("No cards match “nothing-like-this”.");
  await act(async () => button("Clear filter")!.click());
  expect(columnCards("backlog")).toEqual(["c1", "c2"]);
});

it("offers a retry when the board can't be read", async () => {
  invoke.mockImplementation(async (command: string) => {
    if (command === "kanban_board") throw new Error("database is locked");
    return 1;
  });
  await render();
  expect(container.textContent).toContain("This board couldn't be opened");
  expect(container.textContent).toContain("database is locked");
  expect(button("Try again")).toBeTruthy();
});

function sessionState(cardId: string) {
  return cardElement(cardId)
    .querySelector("[data-card-session-state]")
    ?.getAttribute("data-card-session-state");
}

it("shows each card's session state and opens the session from its chip", async () => {
  const [first, second] = board.columns[0]!.cards;
  first!.session = { id: "s1", status: "failed", title: "Fix flaky test", harness: "claude", saved: true };
  second!.session = { id: "s2", status: "running", saved: true };
  board.columns[1]!.cards[0]!.session = { id: "s3", status: "finished", saved: true };
  const opened: string[] = [];
  await render(PROJECT, {
    liveSessions: new Map([["s3", { status: "running", title: "Ship board", harness: "codex" }]]),
    onOpenSession: (sessionId) => {
      opened.push(sessionId);
    },
  });
  expect(sessionState("c1")).toBe("failed");
  expect(sessionState("c2")).toBe("interrupted");
  expect(sessionState("c3")).toBe("running");

  await act(async () => cardElement("c1").querySelector<HTMLButtonElement>("button[data-no-drag]")!.click());
  expect(opened).toEqual(["s1"]);
  expect(document.querySelector("[data-card-session]")).toBeNull();
});

it("files the project's past chats when asked, leaving live ones to report themselves", async () => {
  invoke.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
    calls.push({ command, args });
    if (command === "kanban_board") return structuredClone(board);
    if (command === "session_list_by_project") {
      return [
        { id: "old", cwd: PROJECT, harness: "codex", title: "codex · Old work", updatedAt: 1 },
        { id: "new", cwd: PROJECT, harness: "codex", title: "New work", updatedAt: 9 },
        { id: "live", cwd: PROJECT, harness: "codex", title: "Live", updatedAt: 10 },
        { id: "gone", cwd: PROJECT, harness: "codex", title: "Archived", updatedAt: 11, archived: true },
        { id: "hidden", cwd: PROJECT, harness: "codex", title: "Hidden", updatedAt: 12, sidebarHidden: true },
      ];
    }
    if (command === "kanban_sync_sessions") {
      board.columns[3]!.cards.push({
        ...card("auto", "done", "New work"),
        session: { id: "new", status: "finished", saved: true },
        autoTitle: "New work",
      });
      return [PROJECT];
    }
    if (command.startsWith("kanban_")) return null;
    if (command.startsWith("plugin:event|")) return 1;
    throw new Error(`Unexpected command: ${command}`);
  });
  await render(PROJECT, {
    liveSessions: new Map([["live", { status: "running", title: "Live", harness: "codex" }]]),
  });
  // A board no longer fills itself with old chats on every open: it would bury
  // the work the user came to see.
  expect(writes("kanban_sync_sessions")).toEqual([]);
  await act(async () => container.querySelector<HTMLButtonElement>("[data-kanban-boards]")!.click());
  await act(async () =>
    document.querySelector<HTMLButtonElement>("[data-kanban-import]")!.click(),
  );
  await act(async () => {});
  expect(writes("kanban_sync_sessions")).toEqual([
    {
      project: PROJECT,
      sessions: [
        { sessionId: "old", title: "Old work", backfill: true },
        { sessionId: "new", title: "New work", backfill: true },
      ],
    },
  ]);
  expect(columnCards("done")).toEqual(["auto"]);
});

it("marks cards whose session waits on the user and names why", async () => {
  board.columns[2]!.cards = [
    { ...card("ask", "review", "Pick a library"), session: { id: "s-ask", status: "needs-input", saved: true } },
    { ...card("perm", "review", "Delete build"), session: { id: "s-perm", status: "needs-input", saved: true } },
  ];
  await render(PROJECT, {
    liveSessions: new Map([
      ["s-ask", { status: "needs-input", title: "Pick", harness: "claude", attention: "question" }],
      ["s-perm", { status: "needs-input", title: "Delete", harness: "codex", attention: "approval" }],
    ]),
  });
  expect(cardElement("ask").dataset.kanbanAttention).toBe("true");
  expect(cardElement("perm").dataset.kanbanAttention).toBe("true");
  expect(cardElement("c1").dataset.kanbanAttention).toBeUndefined();
  expect(cardElement("ask").textContent).toContain("Waiting for answers");
  expect(cardElement("perm").textContent).toContain("Need approval");
});

it("points at other projects with sessions waiting or running", async () => {
  await render(PROJECT, {
    recents: [
      { path: PROJECT, openedAt: 1 },
      { path: "/work/api", openedAt: 2 },
    ],
    liveSessions: new Map([
      ["here", { status: "needs-input", title: "Here", harness: "codex", project: PROJECT }],
      ["api-1", { status: "running", title: "One", harness: "codex", project: "/work/api" }],
      ["api-2", { status: "needs-input", title: "Two", harness: "codex", project: "/work/api" }],
      ["web", { status: "finished", title: "Done", harness: "codex", project: "/work/web" }],
    ]),
  });
  const strip = container.querySelector<HTMLElement>("[data-kanban-elsewhere]")!;
  const buttons = [...strip.querySelectorAll("button")];
  expect(buttons.map((button) => button.textContent)).toEqual(["api1 waiting on you1 running"]);
  await act(async () => buttons[0]!.click());
  await act(async () => {});
  expect(writes("kanban_board").at(-1)).toEqual({ project: "/work/api" });
  expect(
    [...container.querySelectorAll("[data-kanban-elsewhere] button")].map((button) => button.textContent),
  ).toEqual(["Edefyn1 waiting on you"]);
});

it("says so when a linked session can't be opened", async () => {
  board.columns[0]!.cards[0]!.session = { id: "s1", status: "finished", saved: true };
  await render(PROJECT, {
    onOpenSession: async () => {
      throw new Error("This conversation is no longer available.");
    },
  });
  await act(async () => cardElement("c1").querySelector<HTMLButtonElement>("button[data-no-drag]")!.click());
  expect(container.querySelector("[data-kanban-toast='error']")?.textContent).toContain(
    "This conversation is no longer available.",
  );
});

it("starts a session from the card dialog", async () => {
  const started: [string, string][] = [];
  await render(PROJECT, { onStartSession: (item, project) => started.push([item.id, project]) });
  await act(async () => cardElement("c1").click());
  expect(document.querySelector("[data-card-session]")?.textContent).toContain(
    "Start an agent on this card",
  );
  await act(async () => button("Start session")!.click());
  expect(started).toEqual([["c1", PROJECT]]);
  expect(document.querySelector("[data-card-session]")).toBeNull();
});

it("unlinks a session from the card dialog", async () => {
  board.columns[1]!.cards[0]!.session = { id: "s3", status: "stopped", title: "Ship it", saved: true };
  await render(PROJECT, { onOpenSession: () => {} });
  await act(async () => cardElement("c3").click());
  const section = document.querySelector("[data-card-session]")!;
  expect(section.textContent).toContain("Ship it");
  expect(section.querySelector("[data-card-session-state]")?.textContent).toBe("Stopped");

  await act(async () => button("Unlink session")!.click());
  expect(writes("kanban_card_link_session")).toEqual([{ id: "c3", sessionId: null }]);
  expect(document.querySelector("[data-card-session]")?.textContent).toContain(
    "Start an agent on this card",
  );
  expect(sessionState("c3")).toBeUndefined();
});

it("focuses and highlights the card a session points to", async () => {
  await render(PROJECT, { focusRequest: { project: PROJECT, cardId: "c3", token: 1 } });
  expect(document.activeElement).toBe(cardElement("c3"));
  expect(cardElement("c3").dataset.kanbanHighlighted).toBe("true");
});

it("keeps label colours stable", () => {
  expect(labelTone("bug")).toBe(labelTone("bug"));
  expect(labelTone("bug")).toMatch(/^bg-/);
});

it("draws the column drop line where the column will land", () => {
  const ids = ["a", "b", "c", "d"];
  expect(ids.map((_, index) => columnDropSide({ columnId: "a", slot: 2 }, ids, index))).toEqual([
    null,
    null,
    null,
    "before",
  ]);
  expect(ids.map((_, index) => columnDropSide({ columnId: "a", slot: 3 }, ids, index))).toEqual([
    null,
    null,
    null,
    "after",
  ]);
  expect(ids.map((_, index) => columnDropSide({ columnId: "c", slot: 0 }, ids, index))).toEqual([
    "before",
    null,
    null,
    null,
  ]);
  expect(columnDropSide({ columnId: "b", slot: 1 }, ids, 2)).toBeNull();
});

it("switches to the Chats board and labels chat cards", async () => {
  const SCRATCH = "/Users/me/.irgatos/scratch";
  board.columns[0]!.cards[0]!.session = { id: "chat-1", status: "running", saved: true };
  board.columns[1]!.cards[0]!.session = { id: "old-chat", status: "finished", saved: true };
  await render(PROJECT, {
    chatBoard: SCRATCH,
    liveSessions: new Map([
      ["chat-1", { status: "running", title: "Explain monads", harness: "claude", chat: true, project: SCRATCH }],
    ]),
  });
  const toggle = container.querySelector<HTMLButtonElement>("[data-kanban-chats-toggle]")!;
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  expect(cardElement("c1").querySelector("[data-card-chat]")).not.toBeNull();
  expect(cardElement("c2").querySelector("[data-card-chat]")).toBeNull();
  expect(cardElement("c3").querySelector("[data-card-chat]")).toBeNull();

  await act(async () => toggle.click());
  await act(async () => {});
  expect(toggle.getAttribute("aria-pressed")).toBe("true");
  expect(container.querySelector("[data-kanban-chats-title]")?.textContent).toBe("Chats");
  expect(writes("kanban_board").some((args) => args.project === SCRATCH)).toBe(true);
  // Every linked card on the Chats board is a chat, loaded or not.
  expect(cardElement("c3").querySelector("[data-card-chat]")).not.toBeNull();

  await act(async () => toggle.click());
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  expect(container.querySelector("[data-kanban-chats-title]")).toBeNull();
});

it("names the Chats board in the other-projects strip", async () => {
  await render(PROJECT, {
    liveSessions: new Map([
      ["chat-1", { status: "needs-input", title: "Explain", harness: "claude", chat: true, project: "/Users/me/.irgatos/scratch" }],
    ]),
  });
  const strip = container.querySelector("[data-kanban-elsewhere]")!;
  expect(strip.textContent).toContain("Chats");
  expect(strip.textContent).not.toContain("scratch");
});

it("allows or denies a waiting permission from the card", async () => {
  board.columns[0]!.cards[0]!.session = { id: "s1", status: "needs-input", saved: true };
  const answers: unknown[] = [];
  await render(PROJECT, {
    liveSessions: new Map([
      [
        "s1",
        {
          status: "needs-input",
          title: "Fix",
          harness: "claude",
          attention: "approval",
          approval: { requestId: 4, label: "Run npm test" },
        },
      ],
    ]),
    onApproval: (...args) => {
      answers.push(args);
    },
  });
  const approval = cardElement("c1").querySelector<HTMLElement>("[data-card-approval]")!;
  expect(approval.textContent).toContain("Run npm test");
  await act(async () =>
    approval.querySelector<HTMLButtonElement>('button[aria-label^="Allow"]')!.click(),
  );
  expect(answers).toEqual([["s1", 4, "allow"]]);
  // Answering does not open the card.
  expect(document.querySelector("[data-card-session]")).toBeNull();
  expect(cardElement("c2").querySelector("[data-card-approval]")).toBeNull();
});
