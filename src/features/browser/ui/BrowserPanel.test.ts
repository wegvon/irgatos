// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { BrowserPanel } from "./BrowserPanel";
import { runBrowserTabCommand } from "../model/browserTabCommands";
import { browserTabControl, currentBrowserTabs } from "../model/browserTabs";
import type {
  PageSelection,
  PickerPoll,
} from "../../../platform/tauri/browserPicker";
import {
  SEND_TO_CHAT_EVENT,
  type SendToChatRequest,
} from "../../sessions/model/sendToChat";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const listeners: Array<(event: { payload: unknown }) => void> = [];
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({
    listen: vi.fn(
      (_: string, handler: (event: { payload: unknown }) => void) => {
        listeners.push(handler);
        return Promise.resolve(() => undefined);
      },
    ),
  }),
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ setFocus: vi.fn(() => Promise.resolve()) }),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("../../sessions/model/attachments", () => ({
  attachmentsFromFiles: vi.fn(async (files: File[]) =>
    files.map((file) => ({
      id: "shot",
      name: file.name,
      mimeType: file.type,
      kind: "image",
      size: file.size,
      data: "iVBORw0KGgo=",
    })),
  ),
  revokeAttachment: vi.fn(),
}));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(invoke).mockResolvedValue(undefined);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
    x: 600,
    y: 40,
    left: 600,
    top: 40,
    right: 1160,
    bottom: 800,
    width: 560,
    height: 760,
    toJSON: () => ({}),
  } as DOMRect);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.innerHTML = "";
});

function setInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

it("opens a typed address in the native view and hides it with the panel", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (visible: boolean) =>
    act(() =>
      root.render(createElement(BrowserPanel, { visible, onClose: vi.fn() })),
    );
  try {
    render(true);
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Address"]',
    )!;
    act(() => setInput(input, "example.com"));
    act(() =>
      container
        .querySelector("form")!
        .dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        ),
    );
    await flush();

    expect(invoke).toHaveBeenCalledWith("browser_open", {
      id: "main",
      url: "https://example.com/",
      bounds: expect.objectContaining({ width: 560, height: 760 }),
      seq: expect.any(Number),
    });
    expect(input.value).toBe("https://example.com");

    vi.mocked(invoke).mockClear();
    render(false);
    await flush();
    expect(invoke).toHaveBeenCalledWith("browser_set_bounds", {
      id: "main",
      bounds: null,
      seq: expect.any(Number),
    });
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it("steps aside for a menu that covers it", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        createElement(BrowserPanel, { visible: true, onClose: vi.fn() }),
      ),
    );
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Address"]',
    )!;
    act(() => setInput(input, "https://example.com"));
    act(() =>
      container
        .querySelector("form")!
        .dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        ),
    );
    await flush();
    vi.mocked(invoke).mockClear();

    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    document.body.append(menu);
    await flush();

    expect(invoke).toHaveBeenCalledWith("browser_set_bounds", {
      id: "main",
      bounds: null,
      seq: expect.any(Number),
    });
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it("rejects addresses that aren't on the web", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        createElement(BrowserPanel, { visible: true, onClose: vi.fn() }),
      ),
    );
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Address"]',
    )!;
    act(() => setInput(input, "file:///etc/passwd"));
    act(() =>
      container
        .querySelector("form")!
        .dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        ),
    );
    await flush();

    expect(invoke).not.toHaveBeenCalledWith("browser_open", expect.anything());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Only web addresses",
    );
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

const picked: PageSelection = {
  kind: "element",
  url: "https://example.com/pricing",
  title: "Pricing",
  viewport: { width: 560, height: 760 },
  rect: { x: 20, y: 100, width: 240, height: 40 },
  element: {
    label: "button.cta",
    selector: "main > button.cta",
    tag: "button",
    text: "Get started",
    rect: { x: 20, y: 100, width: 240, height: 40 },
    attributes: [],
    styles: [["display", "inline-flex"]],
    parent: null,
  },
  container: null,
  elements: [],
};

function setTextArea(textarea: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value",
  )!.set!;
  setter.call(textarea, value);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

async function wait(ms: number) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function openPage(container: HTMLElement) {
  const input = container.querySelector<HTMLInputElement>(
    'input[aria-label="Address"]',
  )!;
  act(() => setInput(input, "https://example.com/pricing"));
  act(() =>
    container
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
  await flush();
}

function pickerButton(container: HTMLElement) {
  return container.querySelector<HTMLButtonElement>(
    'button[aria-label="Select Part of the Page"], button[aria-label="Cancel Selection (Esc)"]',
  )!;
}

function mockPicker(polls: PickerPoll[]) {
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "browser_picker_poll") {
      return polls.length > 1 ? polls.shift() : polls[0];
    }
    if (command === "browser_capture") return "iVBORw0KGgo=";
    return undefined;
  });
}

it("sends a picked element, its screenshot and a note to the chat", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const requests: SendToChatRequest[] = [];
  const onSend = (event: Event) => {
    const request = (event as CustomEvent<SendToChatRequest>).detail;
    requests.push(request);
    request.delivery = {
      status: "sent",
      sessionId: "s1",
      title: "Fix the hero",
      droppedAttachments: 0,
    };
  };
  window.addEventListener(SEND_TO_CHAT_EVENT, onSend);
  try {
    act(() =>
      root.render(
        createElement(BrowserPanel, { visible: true, onClose: vi.fn() }),
      ),
    );
    await openPage(container);
    mockPicker([{ state: "active" }, { state: "picked", selection: picked }]);

    act(() => pickerButton(container).click());
    await flush();
    expect(invoke).toHaveBeenCalledWith("browser_picker_start", {
      id: "main",
    });
    expect(container.textContent).toContain(
      "Click an element or drag across an area",
    );
    expect(pickerButton(container).getAttribute("aria-pressed")).toBe("true");

    await wait(400);
    expect(invoke).toHaveBeenCalledWith("browser_capture", {
      id: "main",
      rect: { x: 12, y: 92, width: 256, height: 56, viewportWidth: 560 },
    });
    const card = container.querySelector<HTMLFormElement>(
      'form[aria-label="Send selection to agent"]',
    )!;
    expect(card.textContent).toContain("button.cta");
    expect(card.textContent).toContain("240 × 40");
    expect(card.querySelector("img")?.getAttribute("src")).toBe(
      "data:image/png;base64,iVBORw0KGgo=",
    );

    const note = card.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Note for the agent"]',
    )!;
    act(() => setTextArea(note, "Make this button bigger"));
    act(() =>
      card.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      ),
    );
    await flush();

    expect(requests).toHaveLength(1);
    expect(requests[0].text).toMatch(/^Make this button bigger\n\n/);
    expect(requests[0].text).toContain("Selector: main > button.cta");
    expect(requests[0].attachments).toEqual([
      expect.objectContaining({
        name: "example-com-button-cta.png",
        mimeType: "image/png",
      }),
    ]);
    expect(
      container.querySelector('form[aria-label="Send selection to agent"]'),
    ).toBeNull();
    const status = [...container.querySelectorAll('[role="status"]')].find(
      (node) => node.textContent?.includes("Sent"),
    );
    expect(status?.textContent).toContain("Sent button.cta to Fix the hero");
    expect(status?.textContent).toContain("screenshot, selector, text");
  } finally {
    window.removeEventListener(SEND_TO_CHAT_EVENT, onSend);
    act(() => root.unmount());
    container.remove();
  }
});

it("cancels selection mode with Escape", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        createElement(BrowserPanel, { visible: true, onClose: vi.fn() }),
      ),
    );
    await openPage(container);
    mockPicker([{ state: "active" }]);
    act(() => pickerButton(container).click());
    await flush();

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    await flush();

    expect(invoke).toHaveBeenCalledWith("browser_picker_stop", { id: "main" });
    expect(container.textContent).not.toContain("Click an element");
    expect(pickerButton(container).getAttribute("aria-pressed")).not.toBe(
      "true",
    );
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it("keeps the page's size unchanged until the screenshot is taken", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let finishCapture: (image: string) => void = () => undefined;
  try {
    act(() =>
      root.render(
        createElement(BrowserPanel, { visible: true, onClose: vi.fn() }),
      ),
    );
    await openPage(container);
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "browser_picker_poll")
        return { state: "picked", selection: picked };
      if (command === "browser_capture")
        return new Promise<string>((resolve) => (finishCapture = resolve));
      return undefined;
    });
    act(() => pickerButton(container).click());
    await flush();
    await wait(300);

    expect(invoke).toHaveBeenCalledWith("browser_capture", expect.anything());
    expect(container.textContent).toContain(
      "Taking a screenshot of the selection",
    );
    expect(
      container.querySelector('form[aria-label="Send selection to agent"]'),
    ).toBeNull();

    await act(async () => finishCapture("iVBORw0KGgo="));
    expect(container.textContent).not.toContain("Taking a screenshot");
    expect(
      container.querySelector('form[aria-label="Send selection to agent"]'),
    ).not.toBeNull();
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it("keeps the selection when no chat is open to take it", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        createElement(BrowserPanel, { visible: true, onClose: vi.fn() }),
      ),
    );
    await openPage(container);
    mockPicker([{ state: "picked", selection: picked }]);
    act(() => pickerButton(container).click());
    await flush();
    await wait(300);

    const card = container.querySelector<HTMLFormElement>(
      'form[aria-label="Send selection to agent"]',
    )!;
    act(() =>
      card.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      ),
    );
    await flush();

    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Open an agent chat to send this selection to.",
    );
    expect(
      container.querySelector('form[aria-label="Send selection to agent"]'),
    ).not.toBeNull();
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it("imports only after the user selects a Chrome profile", async () => {
  vi.mocked(invoke).mockImplementation((command) => {
    if (command === "browser_chrome_profiles") {
      return Promise.resolve([{ id: "Default", name: "Personal" }]);
    }
    if (command === "browser_import_chrome_profile") {
      return Promise.resolve({
        importedCookies: 3,
        skippedCookies: 0,
        bookmarks: [{ name: "Example", url: "https://example.com" }],
        history: [],
      });
    }
    return Promise.resolve(undefined);
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        createElement(BrowserPanel, { visible: true, onClose: vi.fn() }),
      ),
    );
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          'button[title="Import a Chrome profile"]',
        )!
        .click(),
    );
    await flush();
    expect(container.querySelector("select")?.value).toBe("Default");
    expect(invoke).not.toHaveBeenCalledWith(
      "browser_import_chrome_profile",
      expect.anything(),
    );

    act(() =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Import profile")!
        .click(),
    );
    await flush();
    expect(invoke).toHaveBeenCalledWith("browser_prepare", {
      id: "main",
      bounds: expect.objectContaining({ width: 560, height: 760 }),
    });
    expect(invoke).toHaveBeenCalledWith("browser_import_chrome_profile", {
      id: "main",
      profileId: "Default",
    });
    expect(container.textContent).toContain("Imported 3 cookies");
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it("explains when macOS blocks Chrome profile discovery", async () => {
  vi.mocked(invoke).mockImplementation((command) => {
    if (command === "browser_chrome_profiles") {
      return Promise.reject(
        new Error(
          "No Chrome profiles are accessible. Grant Irgatos Full Disk Access in System Settings > Privacy & Security, then restart Irgatos.",
        ),
      );
    }
    return Promise.resolve(undefined);
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        createElement(BrowserPanel, { visible: true, onClose: vi.fn() }),
      ),
    );
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          'button[title="Import a Chrome profile"]',
        )!
        .click(),
    );
    await flush();

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Grant Irgatos Full Disk Access",
    );
    expect(
      [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "Import profile",
      )?.disabled,
    ).toBe(true);
    act(() =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Try again")!
        .click(),
    );
    await flush();
    expect(
      vi
        .mocked(invoke)
        .mock.calls.filter(
          ([command]) => command === "browser_chrome_profiles",
        ),
    ).toHaveLength(2);
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it("hides the page and ends selection while the Chrome import dialog is open", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        createElement(BrowserPanel, { visible: true, onClose: vi.fn() }),
      ),
    );
    await openPage(container);
    mockPicker([{ state: "active" }]);
    act(() => pickerButton(container).click());
    await flush();
    vi.mocked(invoke).mockClear();

    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          'button[title="Import a Chrome profile"]',
        )!
        .click(),
    );
    await flush();

    expect(
      container.querySelector('[aria-labelledby="chrome-import-title"]'),
    ).not.toBeNull();
    expect(invoke).toHaveBeenCalledWith("browser_set_bounds", {
      id: "main",
      bounds: null,
      seq: expect.any(Number),
    });
    expect(invoke).toHaveBeenCalledWith("browser_picker_stop", { id: "main" });

    vi.mocked(invoke).mockClear();
    act(() =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Cancel")!
        .click(),
    );
    await flush();
    expect(invoke).toHaveBeenCalledWith("browser_set_bounds", {
      id: "main",
      bounds: expect.objectContaining({ width: 560, height: 760 }),
      seq: expect.any(Number),
    });
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it("explains persistent sessions and the passkey fallback before browsing", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        createElement(BrowserPanel, { visible: true, onClose: vi.fn() }),
      ),
    );
    expect(container.textContent).toContain("persistent store");
    expect(container.textContent).toContain("Open in Default Browser");
    expect(container.textContent).toContain("passkey");
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

function renderPanel(onClose = vi.fn()) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() =>
    root.render(createElement(BrowserPanel, { visible: true, onClose })),
  );
  return {
    container,
    onClose,
    tabs: () =>
      [...container.querySelectorAll<HTMLElement>('[role="tab"]')].map(
        (tab) => tab.textContent,
      ),
    async open(address: string) {
      const input = container.querySelector<HTMLInputElement>(
        'input[aria-label="Address"]',
      )!;
      act(() => setInput(input, address));
      act(() =>
        container
          .querySelector("form")!
          .dispatchEvent(
            new Event("submit", { bubbles: true, cancelable: true }),
          ),
      );
      await flush();
    },
    click(selector: string) {
      act(() =>
        container
          .querySelector<HTMLElement>(selector)!
          .dispatchEvent(new MouseEvent("click", { bubbles: true })),
      );
    },
    unmount() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

function idsOf(command: string) {
  return vi
    .mocked(invoke)
    .mock.calls.filter(([name]) => name === command)
    .map(([, args]) => (args as { id: string }).id);
}

it("opens pages in separate tabs that keep their views", async () => {
  const panel = renderPanel();
  try {
    await panel.open("a.example");
    panel.click('button[aria-label="New Tab"]');
    await flush();
    expect(panel.tabs()).toEqual(["a.example", "New Tab"]);
    // The first tab's page is hidden, not closed.
    expect(invoke).toHaveBeenCalledWith("browser_set_bounds", {
      id: "main",
      bounds: null,
      seq: expect.any(Number),
    });
    expect(idsOf("browser_close")).toEqual([]);

    await panel.open("b.example");
    const second = idsOf("browser_open").at(-1)!;
    expect(second).not.toBe("main");
    expect(panel.tabs()).toEqual(["a.example", "b.example"]);

    vi.mocked(invoke).mockClear();
    panel.click('[role="tab"]');
    await flush();
    expect(invoke).toHaveBeenCalledWith("browser_set_bounds", {
      id: second,
      bounds: null,
      seq: expect.any(Number),
    });
    expect(invoke).toHaveBeenCalledWith("browser_set_bounds", {
      id: "main",
      bounds: expect.objectContaining({ width: 560 }),
      seq: expect.any(Number),
    });
    expect(
      panel.container.querySelector<HTMLInputElement>(
        'input[aria-label="Address"]',
      )!.value,
    ).toBe("https://a.example");
    expect(idsOf("browser_open")).toEqual([]);
  } finally {
    panel.unmount();
  }
});

it("closes a tab's view, and Browser with its last tab", async () => {
  const panel = renderPanel();
  try {
    await panel.open("a.example");
    panel.click('button[aria-label="New Tab"]');
    await panel.open("b.example");
    const second = idsOf("browser_open").at(-1)!;

    panel.click('button[aria-label="Close b.example"]');
    await flush();
    expect(idsOf("browser_close")).toEqual([second]);
    expect(panel.tabs()).toEqual(["a.example"]);
    expect(panel.onClose).not.toHaveBeenCalled();

    panel.click('button[aria-label="Close a.example"]');
    await flush();
    expect(idsOf("browser_close")).toEqual([second, "main"]);
    expect(panel.tabs()).toEqual(["New Tab"]);
    expect(panel.onClose).toHaveBeenCalledOnce();
  } finally {
    panel.unmount();
  }
});

it("takes tab shortcuts only while Browser has focus", async () => {
  const panel = renderPanel();
  try {
    await panel.open("a.example");
    document.body.focus();
    expect(runBrowserTabCommand("new")).toBe(false);

    panel.container
      .querySelector<HTMLInputElement>('input[aria-label="Address"]')!
      .focus();
    act(() => {
      expect(runBrowserTabCommand("new")).toBe(true);
    });
    expect(panel.tabs()).toEqual(["a.example", "New Tab"]);
    act(() => {
      expect(runBrowserTabCommand("prev")).toBe(true);
    });
    expect(
      panel.container.querySelector('[aria-selected="true"]')!.textContent,
    ).toBe("a.example");
    act(() => {
      expect(runBrowserTabCommand("close")).toBe(true);
    });
    expect(panel.tabs()).toEqual(["New Tab"]);
    expect(runBrowserTabCommand("split-right")).toBe(false);
  } finally {
    panel.unmount();
  }
});

it("opens links that ask for a new window in a new tab", async () => {
  const panel = renderPanel();
  try {
    await panel.open("a.example");
    const emit = listeners.at(-1)!;
    act(() =>
      emit({
        payload: { id: "main", kind: "popup", url: "https://b.example/" },
      }),
    );
    await flush();
    expect(panel.tabs()).toEqual(["a.example", "b.example"]);
    expect(invoke).toHaveBeenCalledWith(
      "browser_open",
      expect.objectContaining({ url: "https://b.example/" }),
    );
  } finally {
    panel.unmount();
  }
});

it("asks before trusting a self-signed server, and trusts only it", async () => {
  const trusted: string[] = [];
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "browser_trusted_certs") return [...trusted];
    if (command === "browser_trust_cert") {
      trusted.push("185.98.60.9:8007");
      expect(args).toEqual({ originOrUrl: "185.98.60.9:8007" });
      return "185.98.60.9:8007";
    }
    return undefined;
  });
  const panel = renderPanel();
  try {
    await panel.open("https://185.98.60.9:8007/");
    const emit = listeners.at(-1)!;
    vi.mocked(invoke).mockClear();
    act(() =>
      emit({
        payload: { id: "main", kind: "cert-error", url: "185.98.60.9:8007" },
      }),
    );
    await flush();
    const card = panel.container.querySelector('[role="alertdialog"]')!;
    expect(card.textContent).toContain(
      "This server uses a self-signed or unverifiable security certificate (185.98.60.9:8007)",
    );
    // The native view would cover the notice, so it is hidden.
    expect(invoke).toHaveBeenCalledWith("browser_set_bounds", {
      id: "main",
      bounds: null,
      seq: expect.any(Number),
    });
    expect(invoke).not.toHaveBeenCalledWith(
      "browser_trust_cert",
      expect.anything(),
    );

    const trust = [...card.querySelectorAll("button")].find(
      (button) => button.textContent === "Trust & Continue",
    )!;
    act(() => trust.click());
    await flush();
    expect(invoke).toHaveBeenCalledWith("browser_trust_cert", {
      originOrUrl: "185.98.60.9:8007",
    });
    expect(invoke).toHaveBeenCalledWith("browser_action", {
      id: "main",
      action: { navigate: "https://185.98.60.9:8007/" },
    });
    expect(panel.container.querySelector('[role="alertdialog"]')).toBeNull();
    const shield = panel.container.querySelector<HTMLElement>(
      '[aria-label^="Stop trusting the self-signed certificate"]',
    )!;
    expect(shield).not.toBeNull();

    // Removing trust reloads the page, which WebKit accepted at load time.
    vi.mocked(invoke).mockClear();
    act(() => shield.click());
    await flush();
    expect(invoke).toHaveBeenCalledWith("browser_untrust_cert", {
      originOrUrl: "185.98.60.9:8007",
    });
    expect(invoke).toHaveBeenCalledWith("browser_action", {
      id: "main",
      action: "reload",
    });
    expect(
      panel.container.querySelector(
        '[aria-label^="Stop trusting the self-signed certificate"]',
      ),
    ).toBeNull();
  } finally {
    panel.unmount();
  }
});

it("dismisses a certificate notice back to the last loaded page", async () => {
  const panel = renderPanel();
  try {
    await panel.open("a.example");
    const emit = listeners.at(-1)!;
    act(() =>
      emit({
        payload: { id: "main", kind: "loaded", url: "https://a.example/" },
      }),
    );
    await panel.open("https://185.98.60.9:8007/");
    act(() =>
      emit({
        payload: { id: "main", kind: "cert-error", url: "185.98.60.9:8007" },
      }),
    );
    await flush();
    const dismiss = [
      ...panel.container.querySelectorAll('[role="alertdialog"] button'),
    ].find((button) => button.textContent === "Dismiss") as HTMLElement;
    act(() => dismiss.click());
    await flush();
    expect(panel.container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(
      panel.container.querySelector<HTMLInputElement>(
        'input[aria-label="Address"]',
      )!.value,
    ).toBe("https://a.example");
    expect(invoke).not.toHaveBeenCalledWith(
      "browser_trust_cert",
      expect.anything(),
    );
  } finally {
    panel.unmount();
  }
});

it("lets other features open, switch and close tabs", async () => {
  const panel = renderPanel();
  try {
    await panel.open("a.example");
    const control = browserTabControl()!;
    let id = "";
    act(() => {
      id = control.open("https://b.example/");
    });
    await flush();
    expect(currentBrowserTabs().activeId).toBe(id);
    expect(panel.tabs()).toEqual(["a.example", "b.example"]);
    act(() => control.activate("main"));
    expect(currentBrowserTabs().activeId).toBe("main");
    act(() => control.close(id));
    expect(panel.tabs()).toEqual(["a.example"]);
  } finally {
    panel.unmount();
  }
  expect(browserTabControl()).toBeNull();
});

it("passes over DOM changes that are not overlays", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        createElement(BrowserPanel, { visible: true, onClose: vi.fn() }),
      ),
    );
    await openPage(container);
    vi.mocked(invoke).mockClear();
    const scans = vi.spyOn(document, "querySelectorAll");

    // Streamed chat text and terminal rows elsewhere in the app.
    const chat = document.createElement("section");
    document.body.append(chat);
    await flush();
    for (let i = 0; i < 20; i += 1) {
      chat.append(document.createTextNode(`token ${i} `));
      const row = document.createElement("div");
      row.textContent = `line ${i}`;
      chat.append(row);
    }
    chat.setAttribute("data-state", "open");
    await flush();

    expect(
      scans.mock.calls.filter(([selector]) => selector.includes("role")),
    ).toHaveLength(0);
    expect(invoke).not.toHaveBeenCalledWith(
      "browser_set_bounds",
      expect.anything(),
    );

    // A menu shown by an attribute still makes the page step aside.
    const menu = document.createElement("div");
    menu.hidden = true;
    chat.append(menu);
    await flush();
    act(() => menu.setAttribute("role", "menu"));
    await flush();
    expect(invoke).toHaveBeenCalledWith("browser_set_bounds", {
      id: "main",
      bounds: null,
      seq: expect.any(Number),
    });
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it("follows addresses the page sets itself and ends loading that never finishes", async () => {
  const panel = renderPanel();
  try {
    await panel.open("a.example");
    const emit = listeners.at(-1)!;
    const address = panel.container.querySelector<HTMLInputElement>(
      'input[aria-label="Address"]',
    )!;
    const spinning = () =>
      panel.container.querySelector(".animate-spin") !== null;

    act(() =>
      emit({
        payload: { id: "main", kind: "url", url: "https://a.example/inbox/2" },
      }),
    );
    expect(address.value).toBe("https://a.example/inbox/2");

    act(() =>
      emit({
        payload: { id: "main", kind: "loading", url: "https://a.example/x" },
      }),
    );
    expect(spinning()).toBe(true);
    act(() => emit({ payload: { id: "main", kind: "stopped", url: "" } }));
    await flush();
    expect(spinning()).toBe(true);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(spinning()).toBe(false);
    expect(currentBrowserTabs().tabs[0].loadFailed).toBe(true);

    // A load that reports its page right after stopping is not a failure.
    act(() =>
      emit({
        payload: { id: "main", kind: "loading", url: "https://a.example/z" },
      }),
    );
    act(() => emit({ payload: { id: "main", kind: "stopped", url: "" } }));
    act(() =>
      emit({
        payload: { id: "main", kind: "loaded", url: "https://a.example/z" },
      }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(spinning()).toBe(false);
    expect(currentBrowserTabs().tabs[0].loadFailed).toBe(false);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      act(() =>
        emit({
          payload: { id: "main", kind: "loading", url: "https://a.example/y" },
        }),
      );
      expect(spinning()).toBe(true);
      act(() => vi.advanceTimersByTime(45_000));
      expect(spinning()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  } finally {
    panel.unmount();
  }
});
