// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  type ImapAccountView,
  type MailSettings,
} from "../model/mail";
import { ImapAccountsPanel } from "./ImapAccountsPanel";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const call = vi.mocked(invoke);

let container: HTMLDivElement;
let root: Root;
let onSettingsChanged: ReturnType<typeof vi.fn>;

const serverHop: ImapAccountView = {
  id: "imap:support@serverhop.net",
  label: "Server Hop Support",
  email: "support@serverhop.net",
  username: "support@serverhop.net",
  imapHost: "mail.serverhop.net",
  imapPort: 993,
  imapSecurity: "tls",
  smtpHost: "mail.serverhop.net",
  smtpPort: 465,
  smtpSecurity: "tls",
  smtpUsername: "support@serverhop.net",
  hasPassword: true,
};

/** What Rust answers after a save or a removal. */
const settingsAfter = (accounts: ImapAccountView[]): MailSettings => ({
  endpoint: "",
  hasKey: false,
  backend: accounts.length ? "imap" : "",
  gog: { path: "", accounts: [] },
  imapAccounts: accounts,
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  onSettingsChanged = vi.fn();
  call.mockReset();
  call.mockImplementation(async (command: string) => {
    if (command === "mail_imap_save") return settingsAfter([serverHop]);
    if (command === "mail_imap_remove") return settingsAfter([]);
    if (command === "mail_imap_test")
      return { ok: true, folders: 12, message: "12 folders" };
    throw new Error(`Unexpected command: ${command}`);
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render(accounts: ImapAccountView[]) {
  await act(async () =>
    root.render(
      createElement(ImapAccountsPanel, {
        accounts,
        onSettingsChanged,
      }),
    ),
  );
}

async function fill(label: string, value: string) {
  const field = container.querySelector<HTMLInputElement>(
    `input[aria-label="${label}"]`,
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function choose(label: string, value: string) {
  const field = container.querySelector<HTMLSelectElement>(
    `select[aria-label="${label}"]`,
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLSelectElement.prototype,
      "value",
    )!.set!.call(field, value);
    field.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

const buttonLabel = (label: string) =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

const buttonText = (text: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent?.trim() === text,
  );

async function press(button: HTMLButtonElement | null | undefined) {
  expect(button).toBeTruthy();
  await act(async () => button!.click());
}

/** Opens the form and fills what a working mailbox needs. */
async function openAndFill() {
  await press(buttonText("Add IMAP / SMTP mailbox"));
  await fill("Email address", "support@serverhop.net");
  await fill("Password", "app-password");
  await fill("IMAP host", "mail.serverhop.net");
}

it("adds a mailbox that answers its test and saves it", async () => {
  await render([]);
  expect(container.textContent).toContain("No IMAP / SMTP mailbox yet.");
  await openAndFill();
  await fill("Label", "Server Hop Support");

  await press(buttonText("Test connection"));
  expect(call).toHaveBeenCalledWith("mail_imap_test", {
    account: {
      label: "Server Hop Support",
      email: "support@serverhop.net",
      username: "support@serverhop.net",
      imapHost: "mail.serverhop.net",
      imapPort: 993,
      imapSecurity: "tls",
      smtpHost: "mail.serverhop.net",
      smtpPort: 465,
      smtpSecurity: "tls",
      smtpUsername: "",
      password: "app-password",
    },
  });
  expect(container.textContent).toContain(
    "IMAP connected (12 folders), SMTP ready.",
  );

  await press(buttonText("Save mailbox"));
  expect(call).toHaveBeenCalledWith("mail_imap_save", {
    account: expect.objectContaining({
      email: "support@serverhop.net",
      password: "app-password",
    }),
  });
  expect(onSettingsChanged).toHaveBeenCalledWith(settingsAfter([serverHop]));
  // The form closes once the mailbox is saved.
  expect(container.querySelector("[data-imap-form]")).toBeNull();
});

it("shows a refused SMTP sign-in as an error, not a success", async () => {
  call.mockImplementation(async () => {
    throw new Error("SMTP: connection refused");
  });
  await render([]);
  await openAndFill();
  await press(buttonText("Test connection"));
  expect(container.textContent).toContain("SMTP: connection refused");
  expect(container.textContent).not.toContain("SMTP ready");

  call.mockResolvedValueOnce({
    ok: false,
    folders: 0,
    message: "IMAP: login failed",
  });
  await press(buttonText("Test connection"));
  expect(container.textContent).toContain("IMAP: login failed");
});

it("edits a mailbox and leaves its saved password alone", async () => {
  await render([serverHop]);
  expect(container.textContent).toContain("IMAP mail.serverhop.net:993");
  expect(container.textContent).toContain("SMTP mail.serverhop.net:465");
  expect(container.textContent).toContain("Password in Keychain");

  await press(buttonLabel("Edit Server Hop Support"));
  const password = container.querySelector<HTMLInputElement>(
    'input[aria-label="Password"]',
  )!;
  expect(password.placeholder).toBe(
    "Leave blank to keep saved Keychain password",
  );
  await fill("Label", "Server Hop / Support");

  await press(buttonText("Save mailbox"));
  const saved = call.mock.calls.find(([command]) => command === "mail_imap_save");
  const account = (saved?.[1] as { account: Record<string, unknown> }).account;
  expect(account).toMatchObject({
    id: "imap:support@serverhop.net",
    label: "Server Hop / Support",
  });
  // No password in the input: Rust keeps the one in the Keychain.
  expect(account).not.toHaveProperty("password");
});

it("removes a mailbox only after a second click", async () => {
  await render([serverHop]);
  await press(buttonLabel("Remove Server Hop Support"));
  expect(call).not.toHaveBeenCalledWith("mail_imap_remove", expect.anything());
  expect(buttonLabel("Confirm removing Server Hop Support")).not.toBeNull();

  await press(buttonLabel("Keep Server Hop Support"));
  expect(buttonLabel("Confirm removing Server Hop Support")).toBeNull();
  expect(call).not.toHaveBeenCalledWith("mail_imap_remove", expect.anything());

  await press(buttonLabel("Remove Server Hop Support"));
  await press(buttonLabel("Confirm removing Server Hop Support"));
  expect(call).toHaveBeenCalledWith("mail_imap_remove", {
    account: "imap:support@serverhop.net",
  });
  expect(onSettingsChanged).toHaveBeenCalledWith(settingsAfter([]));
});

it("moves the ports with the security, unless a port was typed", async () => {
  await render([]);
  await press(buttonText("Add IMAP / SMTP mailbox"));
  const port = (label: string) =>
    container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
      .value;
  expect(port("IMAP port")).toBe("993");
  expect(port("SMTP port")).toBe("465");

  await choose("IMAP security", "starttls");
  await choose("SMTP security", "starttls");
  expect(port("IMAP port")).toBe("143");
  expect(port("SMTP port")).toBe("587");

  await fill("IMAP port", "1993");
  await choose("IMAP security", "tls");
  expect(port("IMAP port")).toBe("1993");
  await choose("IMAP security", "starttls");
  expect(port("IMAP port")).toBe("1993");
});
