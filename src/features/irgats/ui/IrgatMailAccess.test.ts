// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createIrgat,
  findIrgat,
  irgatMailAccess,
  saveIrgatMailAccess,
} from "../model/irgat";
import { IrgatMailAccess } from "./IrgatMailAccess";

const invoke = vi.hoisted(() =>
  vi.fn(async (command: string) => {
    if (command !== "mail_accounts") return [];
    const accounts: { id: string; email: string; provider?: string }[] = [
      { id: "google.org.work.", email: "work@x.com" },
      { id: "google.org.home.", email: "home@y.com" },
    ];
    return accounts;
  }),
);
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

let container: HTMLDivElement;
let root: Root;
let irgatId: string;

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  invoke.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  irgatId = createIrgat().id;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render() {
  await act(async () =>
    root.render(createElement(IrgatMailAccess, { irgatId })),
  );
}

/** The settings row of one mode, by its label. */
function mode(label: string) {
  return [...document.querySelectorAll<HTMLElement>('[role="radio"]')].find(
    (entry) => entry.textContent?.startsWith(label),
  )!;
}

function switchFor(label: string) {
  return document.querySelector<HTMLButtonElement>(
    `[role="switch"][aria-label="${label}"]`,
  );
}

it("starts on the policy it already has and saves a change of mode", async () => {
  await render();
  expect(mode("All mailboxes").getAttribute("aria-checked")).toBe("true");
  expect(mode("Selected mailboxes").getAttribute("aria-checked")).toBe("false");
  expect(mode("No mail access").getAttribute("aria-checked")).toBe("false");

  await act(async () => mode("No mail access").click());
  expect(irgatMailAccess(findIrgat(irgatId))).toEqual({ mode: "none" });
  expect(mode("No mail access").getAttribute("aria-checked")).toBe("true");
  expect(mode("All mailboxes").getAttribute("aria-checked")).toBe("false");

  await act(async () => mode("All mailboxes").click());
  expect(irgatMailAccess(findIrgat(irgatId))).toEqual({ mode: "all" });
});

it("loads the connected mailboxes once one may be picked", async () => {
  saveIrgatMailAccess(irgatId, { mode: "selected", accounts: [] });
  await render();
  expect(invoke).toHaveBeenCalledWith("mail_accounts", { fresh: false });
  expect(switchFor("work@x.com")).not.toBeNull();
  expect(switchFor("home@y.com")).not.toBeNull();
  expect(switchFor("work@x.com")?.getAttribute("aria-checked")).toBe("false");
  expect(document.body.textContent).toContain("Through work.");
});

it("ticks a mailbox on and off again", async () => {
  saveIrgatMailAccess(irgatId, { mode: "selected", accounts: [] });
  await render();
  await act(async () => switchFor("work@x.com")!.click());
  expect(irgatMailAccess(findIrgat(irgatId))).toEqual({
    mode: "selected",
    accounts: ["google.org.work."],
  });
  expect(switchFor("work@x.com")?.getAttribute("aria-checked")).toBe("true");
  expect(switchFor("home@y.com")?.getAttribute("aria-checked")).toBe("false");

  await act(async () => switchFor("home@y.com")!.click());
  expect(irgatMailAccess(findIrgat(irgatId))).toEqual({
    mode: "selected",
    accounts: ["google.org.work.", "google.org.home."],
  });

  await act(async () => switchFor("work@x.com")!.click());
  expect(irgatMailAccess(findIrgat(irgatId))).toEqual({
    mode: "selected",
    accounts: ["google.org.home."],
  });
});

it("keeps a mailbox picked before it was disconnected, so it can be taken off", async () => {
  saveIrgatMailAccess(irgatId, {
    mode: "selected",
    accounts: ["old@z.com"],
  });
  await render();
  expect(switchFor("old@z.com")?.getAttribute("aria-checked")).toBe("true");
  expect(document.body.textContent).toContain(
    "Not connected to Mail right now. Untick it to take it off.",
  );
  await act(async () => switchFor("old@z.com")!.click());
  expect(irgatMailAccess(findIrgat(irgatId))).toEqual({
    mode: "selected",
    accounts: [],
  });
});

it("lets on no mailbox when the connected ones cannot be read", async () => {
  saveIrgatMailAccess(irgatId, { mode: "selected", accounts: [] });
  invoke.mockRejectedValueOnce(new Error("executor down"));
  await render();
  expect(document.body.textContent).toContain(
    "The mailboxes could not be read. Open Mail once, then come back.",
  );
  expect(irgatMailAccess(findIrgat(irgatId))).toEqual({
    mode: "selected",
    accounts: [],
  });
});

it("tags each mailbox with the backend that reads it", async () => {
  saveIrgatMailAccess(irgatId, { mode: "selected", accounts: [] });
  invoke.mockResolvedValueOnce([
    { id: "work@x.com", email: "work@x.com", provider: "gmail" },
    {
      id: "imap:support@serverhop.net",
      email: "support@serverhop.net",
      provider: "imap",
    },
  ]);
  await render();
  expect(document.body.textContent).toContain("Gmail");
  expect(document.body.textContent).toContain("IMAP");
  expect(document.body.textContent).toContain(
    "Read over IMAP, sent over SMTP.",
  );
  await act(async () => switchFor("support@serverhop.net")!.click());
  expect(irgatMailAccess(findIrgat(irgatId))).toEqual({
    mode: "selected",
    accounts: ["imap:support@serverhop.net"],
  });
});
