// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn(async (_command: string) => []));

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async () => () => undefined,
}));

const { MailDraftsSection } = await import("./MailDraftsSection");

const draft = {
  draftId: "d1",
  account: "work@x.com",
  threadId: "t1",
  to: "ayse@example.com",
  cc: "bob@example.com",
  subject: "Fatura hakkında",
  body: "Merhaba Ayşe,\n\nFaturayı ekte bulabilirsin.",
  note: "Faturayı gönderdim",
  sessionId: "s1",
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_060_000,
};

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  localStorage.clear();
  invoke.mockClear();
  invoke.mockImplementation(async (command: string) => {
    if (command === "mail_pending_agent_drafts") return [draft];
    return null;
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const render = async (onOpenMail?: (target: {
  account: string;
  threadId?: string;
}) => void) => {
  await act(async () => {
    root.render(
      createElement(MailDraftsSection, { now: Date.now(), onOpenMail }),
    );
    await Promise.resolve();
  });
  return container;
};

const button = (text: string) =>
  [...container.querySelectorAll("button")].find((entry) =>
    entry.textContent?.includes(text),
  );

it("shows the drafts Irgats wrote, with who wrote them and who they go to", async () => {
  await render();
  const text = container.textContent ?? "";
  expect(text).toContain("Mail drafts ready");
  expect(text).toContain("Mail agent");
  expect(text).toContain("work@x.com");
  expect(text).toContain("ayse@example.com");
  expect(text).toContain("bob@example.com");
  expect(text).toContain("Fatura hakkında");
  expect(text).toContain("Faturayı gönderdim");
  expect(text).toContain("Faturayı ekte bulabilirsin.");
});

it("shows nothing at all when no draft waits", async () => {
  invoke.mockImplementation(async () => []);
  await render();
  expect(container.querySelector("[data-fleet-mail-drafts]")).toBeNull();
  expect(container.textContent).toBe("");
});

it("sends only after the second click, and logs it as done outside", async () => {
  const { loadOutsideActions } = await import(
    "../../irgats/model/outsideActions"
  );
  await render();
  await act(async () => button("Approve & Send")?.click());
  expect(invoke).not.toHaveBeenCalledWith(
    "mail_send_draft",
    expect.anything(),
  );
  expect(container.textContent).toContain("Send to ayse@example.com?");

  await act(async () => button("Confirm send")?.click());
  expect(invoke).toHaveBeenCalledWith("mail_send_draft", {
    account: "work@x.com",
    draftId: "d1",
  });
  expect(loadOutsideActions(Date.now()).map((action) => action.what)).toContain(
    "Sent email to ayse@example.com",
  );
});

it("opens the draft in Mail", async () => {
  const open = vi.fn();
  await render(open);
  await act(async () => button("Open in Mail")?.click());
  expect(open).toHaveBeenCalledWith({
    account: "work@x.com",
    threadId: "t1",
  });
});

it("opens a draft with no thread on the Drafts folder", async () => {
  const open = vi.fn();
  invoke.mockImplementation(async (command: string) => {
    if (command === "mail_pending_agent_drafts")
      return [{ ...draft, threadId: "" }];
    return null;
  });
  await render(open);
  await act(async () => button("Open in Mail")?.click());
  expect(open).toHaveBeenCalledWith({
    account: "work@x.com",
    threadId: undefined,
  });
});

it("discards a draft from Gmail only after asking", async () => {
  await render();
  await act(async () => button("Discard")?.click());
  expect(invoke).not.toHaveBeenCalledWith(
    "mail_delete_draft",
    expect.anything(),
  );
  expect(container.textContent).toContain("Delete this draft from Gmail?");
  const confirm = [...container.querySelectorAll("button")].find(
    (entry) => entry.textContent === "Discard",
  );
  await act(async () => confirm?.click());
  expect(invoke).toHaveBeenCalledWith("mail_delete_draft", {
    account: "work@x.com",
    draftId: "d1",
  });
});

it("hides a draft from Home without touching Gmail", async () => {
  await render();
  const hide = container.querySelector<HTMLButtonElement>(
    "button[aria-label='Hide this draft']",
  );
  await act(async () => hide?.click());
  expect(invoke).toHaveBeenCalledWith("mail_dismiss_agent_draft", {
    draftId: "d1",
  });
  expect(invoke).not.toHaveBeenCalledWith(
    "mail_delete_draft",
    expect.anything(),
  );
});
