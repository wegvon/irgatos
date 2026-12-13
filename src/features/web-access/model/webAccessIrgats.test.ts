// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createIrgat,
  findIrgat,
  updateIrgat,
  type Irgat,
} from "../../irgats/model/irgat";
import {
  clearIrgatStoredTitlesForTest,
  storedIrgatSessionTitle,
} from "../../irgats/model/irgatStoredTitles";
import {
  shouldPersistSession,
  type SessionSummary,
} from "../../sessions/data/sessionStore";
import { newSession, type Session } from "../../sessions/model/session";
import type { WebIrgats, WebSession } from "./protocol";
import {
  handleWebAccess,
  webAccessDefaults,
  type WebAccessDeps,
} from "./webAccess";

function stored(id: string, patch: Partial<Session> = {}): Session {
  return { ...newSession("claude", "/Users/me"), id, title: "", ...patch };
}

/**
 * A Mac with these chats open, these saved but not loaded yet, and these
 * saved but too old for recent history (found only by id).
 */
function mac(open: Session[], saved: Session[] = [], older: Session[] = []) {
  const summary = (entry: Session) =>
    ({ ...entry, createdAt: 0, updatedAt: 1_000 }) as SessionSummary;
  const sessions = [...open];
  const deps: WebAccessDeps = {
    ...webAccessDefaults,
    sessions: () => sessions,
    // Saved chats, as the Mac's history lists them.
    history: vi.fn(async () => saved.map(summary)),
    // Like session_list_recent with an idPrefix.
    historyById: vi.fn(async (id: string) =>
      [...saved, ...older]
        .filter((entry) => entry.id.startsWith(id))
        .slice(0, 1)
        .map(summary),
    ),
    submit: vi.fn(() => true),
    approve: vi.fn(),
    answerSecretApproval: vi.fn(async () => undefined),
    answer: vi.fn(),
    stop: vi.fn(),
    launch: vi.fn(async () => {}),
    irgatHost: {
      home: async () => "/Users/me",
      load: vi.fn(async (id: string) => {
        const found =
          sessions.find((entry) => entry.id === id) ??
          saved.find((entry) => entry.id === id);
        if (found && !sessions.includes(found)) sessions.push(found);
        return found ?? null;
      }),
      create: (cwd) => newSession("claude", cwd),
      add: vi.fn((session: Session) => void sessions.push(session)),
    },
    irgatsEnabled: () => true,
    saveSession: vi.fn(async (session: Session) => ({ id: session.id })),
    rename: vi.fn(async () => {}),
    remove: vi.fn(async (id: string) => {
      const index = sessions.findIndex((entry) => entry.id === id);
      if (index >= 0) sessions.splice(index, 1);
      return true;
    }),
  };
  return { deps, sessions };
}

function irgat(patch: Partial<Irgat> = {}): Irgat {
  const created = createIrgat(["/Users/me/code/shop"]);
  updateIrgat(created.id, (current) => ({ ...current, ...patch }));
  return findIrgat(created.id)!;
}

beforeEach(() => {
  localStorage.clear();
  clearIrgatStoredTitlesForTest();
});

describe("Irgats on the web page", () => {
  it("lists each Irgat with its look, projects and most pressing chat", async () => {
    const crab = irgat({
      name: "Crab",
      sessionId: "main",
      childSessionIds: ["c1", "c2"],
    });
    const working = stored("main", { busy: true });
    const waiting = stored("c1", {
      title: "Release notes",
      pendingQuestion: {
        requestId: 1,
        questions: [
          {
            id: "q",
            prompt: "Ship today?",
            multiSelect: false,
            allowCustom: true,
            options: [],
          },
        ],
      },
    });
    const { deps } = mac([working, waiting]);

    const result = (await handleWebAccess(deps, "irgats", {})) as WebIrgats;

    expect(result.enabled).toBe(true);
    expect(result.irgats).toEqual([
      {
        id: crab.id,
        name: "Crab",
        mascot: { name: crab.mascot, color: crab.color },
        projects: ["shop"],
        status: "needs-you",
        activity: "Ship today?",
        // Still untitled: named after the Irgat.
        mainChat: { sessionId: "main", title: "Crab", status: "working" },
        chats: [
          { sessionId: "c1", title: "Release notes", status: "needs-you" },
          // Not loaded on the Mac yet: named as the desktop rail names it.
          { sessionId: "c2", title: "Chat 2", status: "idle" },
        ],
      },
    ]);
  });

  it("shows nothing while Irgats are turned off on the Mac", async () => {
    irgat();
    const { deps } = mac([]);
    deps.irgatsEnabled = () => false;

    expect(await handleWebAccess(deps, "irgats", {})).toEqual({
      enabled: false,
      irgats: [],
    });
    await expect(
      handleWebAccess(deps, "irgatOpen", { irgatId: "x" }),
    ).rejects.toThrow("Irgats are turned off on your Mac.");
  });

  it("opens an Irgat's main chat, starting it the first time", async () => {
    const fresh = irgat();
    const { deps, sessions } = mac([]);

    const { sessionId } = (await handleWebAccess(deps, "irgatOpen", {
      irgatId: fresh.id,
    })) as { sessionId: string };

    expect(findIrgat(fresh.id)?.sessionId).toBe(sessionId);
    expect(sessions.map((entry) => entry.id)).toEqual([sessionId]);
    expect(sessions[0]).toMatchObject({
      cwd: "/Users/me",
      runtimeMode: "auto",
    });
  });

  it("loads a saved Irgat chat on demand and shows it with the mascot", async () => {
    const crab = irgat({
      name: "Crab",
      sessionId: "main",
      childSessionIds: ["c1"],
    });
    const { deps } = mac(
      [],
      [stored("main"), stored("c1", { title: "Notes" })],
    );

    expect(
      await handleWebAccess(deps, "irgatOpen", {
        irgatId: crab.id,
        sessionId: "c1",
      }),
    ).toEqual({ sessionId: "c1" });
    // After a restart the page still has the chat open: it loads again.
    const view = (await handleWebAccess(deps, "session", {
      id: "main",
    })) as WebSession;
    expect(view).toMatchObject({
      irgat: "Crab",
      mascot: { name: crab.mascot, color: crab.color },
    });
    await expect(
      handleWebAccess(deps, "irgatOpen", {
        irgatId: crab.id,
        sessionId: "someone-else",
      }),
    ).rejects.toThrow("That chat no longer belongs to this Irgat.");
  });

  it("starts a new chat with an Irgat and keeps it only once it is saved", async () => {
    const crab = irgat({ sessionId: "main" });
    const { deps, sessions } = mac([stored("main")]);

    const { sessionId } = (await handleWebAccess(deps, "irgatNewChat", {
      irgatId: crab.id,
    })) as { sessionId: string };

    expect(findIrgat(crab.id)?.childSessionIds).toEqual([sessionId]);
    expect(deps.saveSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: sessionId, title: "Chat 1" }),
    );
    expect(sessions.map((entry) => entry.id)).toEqual(["main", sessionId]);
    // Still blank, yet the Mac stores it, so the row opens after a restart.
    expect(shouldPersistSession(sessions[1])).toBe(true);

    deps.saveSession = vi.fn(async () => {
      throw new Error("Disk full");
    });
    await expect(
      handleWebAccess(deps, "irgatNewChat", { irgatId: crab.id }),
    ).rejects.toThrow("Disk full");
    deps.saveSession = vi.fn(async () => null);
    await expect(
      handleWebAccess(deps, "irgatNewChat", { irgatId: crab.id }),
    ).rejects.toThrow("Irgatos could not save the new chat.");
    expect(findIrgat(crab.id)?.childSessionIds).toEqual([sessionId]);
    expect(sessions).toHaveLength(2);
  });
  it("lists the main chat by its saved title and marks a paused Irgat", async () => {
    irgat({ name: "LocalAI", sessionId: "main", paused: true });
    const { deps } = mac([], [stored("main", { title: "Rerank setup" })]);

    const result = (await handleWebAccess(deps, "irgats", {})) as WebIrgats;

    expect(result.irgats[0]).toMatchObject({
      paused: true,
      mainChat: { sessionId: "main", title: "Rerank setup", status: "idle" },
    });
    // Without a main chat or a pause, neither field is sent.
    localStorage.clear();
    irgat();
    const fresh = (await handleWebAccess(deps, "irgats", {})) as WebIrgats;
    expect(fresh.irgats[0]).not.toHaveProperty("mainChat");
    expect(fresh.irgats[0]).not.toHaveProperty("paused");
  });

  it("names a new chat by the title it is given", async () => {
    const crab = irgat({ sessionId: "main" });
    const { deps } = mac([stored("main")]);

    const named = await handleWebAccess(deps, "irgatNewChat", {
      irgatId: crab.id,
      title: "  Rerank\n  benchmarks  ",
    });
    expect(named).toEqual({
      sessionId: expect.any(String),
      title: "Rerank benchmarks",
    });
    const { sessionId } = named as { sessionId: string };
    expect(deps.saveSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: sessionId, title: "Rerank benchmarks" }),
    );
    expect(storedIrgatSessionTitle(sessionId)).toBe("Rerank benchmarks");

    const long = (await handleWebAccess(deps, "irgatNewChat", {
      irgatId: crab.id,
      title: "x".repeat(300),
    })) as { title: string };
    expect(long.title).toHaveLength(120);
    // A blank title falls back to the numbered name.
    expect(
      await handleWebAccess(deps, "irgatNewChat", { irgatId: crab.id, title: "  " }),
    ).toMatchObject({ title: "Chat 3" });
  });

  it("names chats not loaded on the Mac by their saved titles", async () => {
    irgat({ sessionId: "main", childSessionIds: ["c1", "c2", "c3"] });
    const { deps } = mac(
      [stored("main")],
      [stored("c1", { title: "Release notes" }), stored("c2", { title: "Deploy" })],
    );

    const result = (await handleWebAccess(deps, "irgats", {})) as WebIrgats;

    expect(result.irgats[0].chats.map((chat) => chat.title)).toEqual([
      "Release notes",
      "Deploy",
      // Never saved: named as the desktop rail names it.
      "Chat 3",
    ]);
    expect(deps.history).toHaveBeenCalledTimes(1);

    // Polling again reads nothing more: c3 was looked up and has no row.
    await handleWebAccess(deps, "irgats", {});
    expect(deps.history).toHaveBeenCalledTimes(1);
    expect(deps.historyById).toHaveBeenCalledTimes(1);
  });

  it("finds chats too old for recent history by id", async () => {
    irgat({ sessionId: "main", childSessionIds: ["c1"] });
    const { deps } = mac([stored("main")], [], [stored("c1", { title: "Q3 audit" })]);

    const result = (await handleWebAccess(deps, "irgats", {})) as WebIrgats;

    expect(result.irgats[0].chats[0].title).toBe("Q3 audit");
    expect(deps.historyById).toHaveBeenCalledWith("c1");
  });

  it("tries a failed lookup again on the next poll", async () => {
    irgat({ sessionId: "main", childSessionIds: ["c1"] });
    const { deps } = mac([stored("main")], [], [stored("c1", { title: "Q3 audit" })]);
    const lookup = deps.historyById;
    deps.historyById = vi.fn(async () => {
      throw new Error("busy");
    });
    let result = (await handleWebAccess(deps, "irgats", {})) as WebIrgats;
    expect(result.irgats[0].chats[0].title).toBe("Chat 1");

    deps.historyById = lookup;
    result = (await handleWebAccess(deps, "irgats", {})) as WebIrgats;
    expect(result.irgats[0].chats[0].title).toBe("Q3 audit");
  });

  it("skips chat numbers still held by chats not loaded on the Mac", async () => {
    const crab = irgat({
      sessionId: "main",
      childSessionIds: ["c1"],
      archivedChildSessionIds: ["c0"],
    });
    // The archived chat is older than recent history: found by id.
    const { deps } = mac(
      [stored("main", { title: "Crab" })],
      [stored("c1", { title: "Chat 2" })],
      [stored("c0", { title: "Chat 3" })],
    );

    const { sessionId } = (await handleWebAccess(deps, "irgatNewChat", {
      irgatId: crab.id,
    })) as { sessionId: string };

    expect(deps.saveSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: sessionId, title: "Chat 4" }),
    );
    expect(storedIrgatSessionTitle(sessionId)).toBe("Chat 4");
  });

  it("deletes an Irgat's other chats but leaves its own to the Mac", async () => {
    const crab = irgat({
      sessionId: "main",
      childSessionIds: ["plan", "notes"],
    });
    const { deps, sessions } = mac([
      stored("main"),
      stored("plan", { title: "claude · Plan the launch" }),
      stored("notes"),
    ]);

    const listed = (await handleWebAccess(deps, "irgats", {})) as WebIrgats;
    expect(listed.irgats[0]?.chats[0]?.title).toBe("Plan the launch");

    const main = (await handleWebAccess(deps, "session", {
      id: "main",
    })) as WebSession;
    expect(main.deletable).toBe(false);
    await expect(
      handleWebAccess(deps, "deleteChat", { sessionId: "main" }),
    ).rejects.toThrow("Delete the Irgat on your Mac.");

    expect(
      await handleWebAccess(deps, "deleteChat", { sessionId: "plan" }),
    ).toEqual({ deleted: true });
    expect(deps.remove).toHaveBeenCalledWith("plan");
    expect(deps.remove).toHaveBeenCalledTimes(1);
    expect(findIrgat(crab.id)?.childSessionIds).toEqual(["notes"]);
    expect(sessions.map((entry) => entry.id)).toEqual(["main", "notes"]);

    // Storage refused: the chat stays listed under its Irgat.
    deps.remove = vi.fn(async () => false);
    await expect(
      handleWebAccess(deps, "deleteChat", { sessionId: "notes" }),
    ).rejects.toThrow("could not delete");
    expect(findIrgat(crab.id)?.childSessionIds).toEqual(["notes"]);
  });
});
