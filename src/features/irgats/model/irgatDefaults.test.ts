// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newSession } from "../../sessions/model/session";
import {
  archiveIrgatChildSession,
  createIrgat,
  findIrgat,
  irgatForSession,
  parseIrgatChoice,
  resolveIrgatChoice,
  saveIrgatDefaultChoice,
  saveIrgatRuntimeMode,
  saveIrgatSessionId,
  unarchiveIrgatChildSession,
  updateIrgat,
} from "./irgat";
import {
  createIrgatChildSession,
  deleteIrgatChildSession,
  ensureIrgatSession,
  resetIrgatSession,
  syncIrgatChildRemoval,
} from "./irgatWorkspace";

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
});
afterEach(() => vi.unstubAllGlobals());

const main = () => ({
  ...newSession("claude", "/home", "sonnet", "auto", { effort: "high" }),
  id: "main",
  providerAccountId: "work",
});

function irgatWithMain(): string {
  const irgat = createIrgat();
  saveIrgatSessionId(irgat.id, "main");
  return irgat.id;
}

describe("default model", () => {
  it("keeps only a valid choice", () => {
    expect(parseIrgatChoice({ harness: "nope", model: "x" })).toBeUndefined();
    expect(parseIrgatChoice({ harness: "codex", model: "  " })).toBeUndefined();
    expect(
      parseIrgatChoice({
        harness: "codex",
        model: "gpt-5",
        modelSettings: { effort: "low", bad: 3 },
        runtimeMode: "bogus",
      }),
    ).toEqual({ harness: "codex", model: "gpt-5", modelSettings: { effort: "low" } });
  });

  it("follows the chat it starts from until a default is set", () => {
    const session = main();
    expect(resolveIrgatChoice(undefined, session)).toEqual({
      harness: session.harness,
      model: session.model,
      modelSettings: session.modelSettings,
      runtimeMode: "auto",
      providerAccountId: "work",
    });
  });

  it("uses its own default, carrying effort and account only when they fit", () => {
    const session = main();
    const other = resolveIrgatChoice(
      { defaultChoice: { harness: "codex", model: "gpt-5" } },
      session,
    );
    expect(other).toEqual({
      harness: "codex",
      model: "gpt-5",
      modelSettings: undefined,
      runtimeMode: "auto",
    });
    const same = resolveIrgatChoice(
      { defaultChoice: { harness: "claude", model: session.model } },
      session,
    );
    expect(same.modelSettings).toEqual(session.modelSettings);
    expect(same.providerAccountId).toBe("work");
  });

  it("saves and clears the default, surviving a reload of the roster", () => {
    const id = irgatWithMain();
    saveIrgatDefaultChoice(id, {
      harness: "codex",
      model: "gpt-5",
      modelSettings: { effort: "medium" },
    });
    expect(findIrgat(id)?.defaultChoice).toEqual({
      harness: "codex",
      model: "gpt-5",
      modelSettings: { effort: "medium" },
    });
    saveIrgatDefaultChoice(id, undefined);
    expect(findIrgat(id)?.defaultChoice).toBeUndefined();
  });

  it("starts new child chats on the Irgat's default, not the main chat's", () => {
    const id = irgatWithMain();
    saveIrgatDefaultChoice(id, { harness: "codex", model: "gpt-5" });
    const child = createIrgatChildSession(id, main());
    expect(child.harness).toBe("codex");
    expect(child.model).toBe("gpt-5");
    expect(child.runtimeMode).toBe("auto");
    expect(child.providerAccountId).toBeUndefined();
  });

  it("keeps the parent's model for an account switch, with a readable title", () => {
    const id = irgatWithMain();
    saveIrgatDefaultChoice(id, { harness: "codex", model: "gpt-5" });
    const child = createIrgatChildSession(id, main(), () => undefined, {
      title: "Coolify (Home)",
      keepParentModel: true,
    });
    expect(child.harness).toBe("claude");
    expect(child.title).toBe("Coolify (Home)");
  });

  it("opens a brand-new main chat on the Irgat's default", async () => {
    const irgat = createIrgat();
    saveIrgatDefaultChoice(irgat.id, { harness: "codex", model: "gpt-5" });
    const session = await ensureIrgatSession(irgat.id, {
      home: async () => "/home",
      load: async () => undefined,
      create: (cwd) => newSession("claude", cwd),
      add: () => {},
    });
    expect(session?.harness).toBe("codex");
    expect(session?.runtimeMode).toBe("auto");
    expect(findIrgat(irgat.id)?.sessionId).toBe(session?.id);
  });
});

describe("archived child chats", () => {
  it("moves a child chat to the archive and back, still the Irgat's", () => {
    const id = irgatWithMain();
    updateIrgat(id, (irgat) => ({ ...irgat, childSessionIds: ["a", "b"] }));
    archiveIrgatChildSession(id, "a");
    expect(findIrgat(id)).toMatchObject({
      childSessionIds: ["b"],
      archivedChildSessionIds: ["a"],
    });
    expect(irgatForSession("a")?.id).toBe(id);
    // The main chat is never archived.
    expect(archiveIrgatChildSession(id, "main")).toBeUndefined();
    unarchiveIrgatChildSession(id, "a");
    expect(findIrgat(id)?.childSessionIds).toEqual(["b", "a"]);
    expect(findIrgat(id)?.archivedChildSessionIds).toBeUndefined();
  });

  it("drops an archived id that is also listed as active", () => {
    const id = irgatWithMain();
    updateIrgat(id, (irgat) => ({
      ...irgat,
      childSessionIds: ["a"],
      archivedChildSessionIds: ["a", "b", "main"],
    }));
    expect(findIrgat(id)?.archivedChildSessionIds).toEqual(["b"]);
  });

  it("deletes an archived chat for good", async () => {
    const id = irgatWithMain();
    updateIrgat(id, (irgat) => ({ ...irgat, childSessionIds: ["a"] }));
    archiveIrgatChildSession(id, "a");
    expect(await deleteIrgatChildSession(id, "a", async () => true)).toBe(true);
    expect(findIrgat(id)?.archivedChildSessionIds).toBeUndefined();
    expect(irgatForSession("a")).toBeUndefined();
  });
});

describe("roster stays in step with the store", () => {
  it("drops or archives a child chat removed from anywhere, never the main chat", () => {
    const id = irgatWithMain();
    updateIrgat(id, (irgat) => ({ ...irgat, childSessionIds: ["a", "b"] }));
    syncIrgatChildRemoval("a", "archive");
    expect(findIrgat(id)).toMatchObject({
      childSessionIds: ["b"],
      archivedChildSessionIds: ["a"],
    });
    syncIrgatChildRemoval("a", "delete");
    syncIrgatChildRemoval("b", "delete");
    expect(findIrgat(id)?.childSessionIds).toEqual([]);
    expect(findIrgat(id)?.archivedChildSessionIds).toBeUndefined();
    syncIrgatChildRemoval("main", "delete");
    syncIrgatChildRemoval("main", "archive");
    expect(findIrgat(id)?.sessionId).toBe("main");
  });

  it("keeps a chat reset after opening it from the archive under its Irgat", async () => {
    const id = irgatWithMain();
    updateIrgat(id, (irgat) => ({ ...irgat, childSessionIds: ["a"] }));
    archiveIrgatChildSession(id, "a");
    const archived = { ...newSession("claude", "/home"), id: "a" };
    const fresh = await resetIrgatSession(archived, {
      stop: async () => undefined,
      remove: async () => {},
      replace: () => {},
    });
    expect(findIrgat(id)?.archivedChildSessionIds).toEqual([fresh.id]);
    expect(irgatForSession(fresh.id)?.id).toBe(id);
  });

  it("numbers a new chat past archived ones, so no title repeats", () => {
    const id = irgatWithMain();
    updateIrgat(id, (irgat) => ({
      ...irgat,
      childSessionIds: ["a"],
      archivedChildSessionIds: ["b"],
    }));
    const titles: Record<string, string> = { a: "Chat 1", b: "Chat 2" };
    const child = createIrgatChildSession(id, main(), (sessionId) => titles[sessionId]);
    expect(child.title).toBe("Chat 3");
  });
});

describe("Permissions picked in Settings", () => {
  it("keep in its default, so what it starts next inherits them", () => {
    const irgat = createIrgat([]);
    // Following its chat: the chat holds the mode, nothing is added.
    expect(saveIrgatRuntimeMode(irgat.id, "full-access")).toBeUndefined();
    expect(findIrgat(irgat.id)?.defaultChoice).toBeUndefined();
    saveIrgatDefaultChoice(irgat.id, { harness: "claude", model: "opus" });
    saveIrgatRuntimeMode(irgat.id, "full-access");
    expect(findIrgat(irgat.id)?.defaultChoice).toEqual({
      harness: "claude",
      model: "opus",
      runtimeMode: "full-access",
    });
    expect(resolveIrgatChoice(findIrgat(irgat.id), main()).runtimeMode).toBe("full-access");
  });

  it("stores Vault and 1Password access and reads entries from before them", () => {
    const irgat = createIrgat(["/w/infra"]);
    expect(findIrgat(irgat.id)).not.toHaveProperty("secretAccess");
    expect(findIrgat(irgat.id)).not.toHaveProperty("allowOnePassword");
    updateIrgat(irgat.id, (entry) => ({
      ...entry,
      secretAccess: ["OVH_TOKEN"],
      allowOnePassword: true,
    }));
    expect(findIrgat(irgat.id)).toMatchObject({
      secretAccess: ["OVH_TOKEN"],
      allowOnePassword: true,
    });
  });
});
