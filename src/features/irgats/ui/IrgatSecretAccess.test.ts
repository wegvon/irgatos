// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createIrgat, findIrgat, updateIrgat } from "../model/irgat";
import { IrgatSecretAccess, secretAccessFor } from "./IrgatSecretAccess";

const invoke = vi.hoisted(() =>
  vi.fn(async (command: string) =>
    command === "secrets_list"
      ? [
          { name: "OVH_TOKEN", sessionId: null },
          { name: "STRIPE_KEY", sessionId: null },
          { name: "CHAT_ONLY", sessionId: "chat-1" },
        ]
      : [],
  ),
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
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  irgatId = createIrgat(["/w/infra"]).id;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const render = () =>
  act(async () => root.render(createElement(IrgatSecretAccess, { irgatId })));

/** Updates the Irgat and lets `listSecrets` settle, both inside act. */
const update = (change: Parameters<typeof updateIrgat>[1]) =>
  act(async () => {
    updateIrgat(irgatId, change);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

const mode = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="radio"]')].find((entry) =>
    entry.textContent?.startsWith(label),
  )!;

const switchFor = (label: string) =>
  document.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`);

it("stores each mode as the access Rust reads", () => {
  expect(secretAccessFor("default", ["X"])).toBeUndefined();
  expect(secretAccessFor("all")).toBe("all");
  expect(secretAccessFor("none")).toBe("none");
  expect(secretAccessFor("selected", ["X"])).toEqual(["X"]);
});

it("switches modes and ticks Vault secrets without case", async () => {
  await render();
  expect(mode("Same as server tools").getAttribute("aria-checked")).toBe("true");
  await act(async () => mode("No Vault secrets").click());
  expect(findIrgat(irgatId)?.secretAccess).toBe("none");
  await act(async () => {
    mode("Selected secrets").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(findIrgat(irgatId)?.secretAccess).toEqual([]);
  // Only the Vault's own secrets, not one saved in a chat.
  expect(switchFor("OVH_TOKEN")).not.toBeNull();
  expect(switchFor("CHAT_ONLY")).toBeNull();
  await act(async () => switchFor("OVH_TOKEN")!.click());
  expect(findIrgat(irgatId)?.secretAccess).toEqual(["OVH_TOKEN"]);
  // A name stored in another case is the same secret.
  await update((irgat) => ({ ...irgat, secretAccess: ["ovh_token", "GONE"] }));
  expect(switchFor("OVH_TOKEN")?.getAttribute("aria-checked")).toBe("true");
  // Gone from the Vault, still listed so it can be unticked.
  expect(switchFor("GONE")?.getAttribute("aria-checked")).toBe("true");
  await act(async () => switchFor("OVH_TOKEN")!.click());
  expect(findIrgat(irgatId)?.secretAccess).toEqual(["GONE"]);
  // Leaving "Selected" and coming back keeps the ticks.
  await act(async () => mode("Whole Vault").click());
  expect(findIrgat(irgatId)?.secretAccess).toBe("all");
  await act(async () => mode("Selected secrets").click());
  expect(findIrgat(irgatId)?.secretAccess).toEqual(["GONE"]);
  await act(async () => mode("Same as server tools").click());
  expect(findIrgat(irgatId)).not.toHaveProperty("secretAccess");
});

it("defaults 1Password to the server tools switch until it is set", async () => {
  await render();
  // A project specialist has no server tools, so no 1Password either.
  expect(switchFor("1Password logins")?.getAttribute("aria-checked")).toBe("false");
  await update((irgat) => ({ ...irgat, allowTools: true }));
  expect(switchFor("1Password logins")?.getAttribute("aria-checked")).toBe("true");
  await act(async () => switchFor("1Password logins")!.click());
  expect(findIrgat(irgatId)?.allowOnePassword).toBe(false);
});
