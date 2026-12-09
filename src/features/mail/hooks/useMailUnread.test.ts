// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { refreshMailUnread, useMailUnread } from "./useMailUnread";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const call = vi.mocked(invoke);

let container: HTMLDivElement;
let root: Root;

/** What the badge shows, as the rail would read it. */
function Badge() {
  return createElement("span", { "data-badge": true }, String(useMailUnread()));
}

const badge = () => container.querySelector("[data-badge]")?.textContent;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  call.mockReset();
  call.mockImplementation(async () => ({ total: 3, byAccount: { imap: 3 } }));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function render() {
  await act(async () => root.render(createElement(Badge)));
}

it("counts shortly after mount, then every few minutes", async () => {
  await render();
  // Startup stays instant: nothing is asked straight away.
  expect(call).not.toHaveBeenCalled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(4_000);
  });
  expect(call).toHaveBeenCalledWith("mail_unread_summary", { fresh: false });
  expect(badge()).toBe("3");

  call.mockImplementation(async () => ({ total: 5, byAccount: {} }));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3 * 60_000);
  });
  expect(call).toHaveBeenCalledTimes(2);
  expect(badge()).toBe("5");
});

it("counts again when Mail closes or a thread changes, and on a focus a minute apart", async () => {
  await render();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(4_000);
  });
  expect(call).toHaveBeenCalledTimes(1);

  // A focus straight after a count is a docked window, not new mail.
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(call).toHaveBeenCalledTimes(1);

  await act(async () => {
    refreshMailUnread();
  });
  expect(call).toHaveBeenCalledTimes(2);
  expect(call).toHaveBeenLastCalledWith("mail_unread_summary", { fresh: true });

  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
    window.dispatchEvent(new Event("focus"));
  });
  expect(call).toHaveBeenCalledTimes(3);
});

it("shows nothing and says nothing when Mail cannot answer", async () => {
  call.mockImplementation(async () => {
    throw new Error("executor down");
  });
  await render();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(4_000);
  });
  expect(call).toHaveBeenCalledTimes(1);
  expect(badge()).toBe("0");
});
