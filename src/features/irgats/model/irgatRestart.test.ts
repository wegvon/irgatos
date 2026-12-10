// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { newSession, type Block } from "../../sessions/model/session";
import { irgatContext, irgatTurn, planAgentContext } from "./irgatFiles";
import {
  loadIrgatRotation,
  restartRotation,
  saveIrgatRotation,
} from "./irgatRotation";
import { movedIrgatSession } from "./irgatWorkspace";

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
});
afterEach(() => vi.unstubAllGlobals());

const T0 = new Date(2026, 11, 10, 9).getTime();
const HOURS = 60 * 60 * 1000;
let next = 0;
function turn(user: string, reply: string, at: number): Block[] {
  const id = `u${next++}`;
  return [
    { id, role: "user", text: user, startedAt: at },
    { id: `${id}-tool`, role: "assistant", text: "", tool: { title: "Bash" } },
    { id: `${id}-a`, role: "assistant", text: reply },
  ] as Block[];
}

const files = {
  id: "infra",
  dir: "/data/irgats/infra",
  soul: "# Soul\n\nKeep the servers healthy.",
  soulHash: "s1",
  memory: "- FRVDS is the Frankfurt VDS host",
  memoryHash: "m1",
  memoryPath: "/data/irgats/infra/MEMORY.md",
  topics: [],
};
const look = { name: "Infra", mascot: "skull", color: "#fff", projects: [] };

const history = () => [
  ...turn("Which hosts do we run?", "FRVDS, yuri-01 and yuri-02.", T0),
  ...turn(
    "FRVDS disk durumu?",
    "FRVDS diski %41 dolu, sorun yok.",
    T0 + 60_000,
  ),
];

it("briefs a moved Irgat chat's fresh session on the chat word for word, with its whole soul", () => {
  const before = {
    ...newSession("claude", "/Users/turel"),
    providerSessionId: "old-home-session",
    blocks: history(),
  };
  // Still bound: nothing to brief.
  expect(restartRotation(before, undefined, T0)).toBeUndefined();
  const moved = movedIrgatSession(before, "/data/irgats/infra/workspace", {
    id: "note",
    role: "system",
    text: "This Irgat now works in its own folder.",
  });
  expect(moved.providerSessionId).toBeUndefined();
  const restart = restartRotation(
    moved,
    loadIrgatRotation("chat"),
    T0 + HOURS,
  )!;
  expect(restart.rotation.reason).toBe("restart");
  saveIrgatRotation("chat", restart.rotation);
  expect(loadIrgatRotation("chat")?.afterBlockId).toBe("note");

  const brief = restart.brief("chat");
  expect(brief).toMatch(/^<previous_conversation>/);
  expect(brief).toContain("could not be resumed");
  expect(brief).toContain("FRVDS disk durumu?\n\nYou:\nFRVDS diski %41 dolu");
  expect(brief).toContain('app sessions.read {"sessionId":"chat"}');
  expect(brief).not.toContain("This Irgat now works in its own folder");

  // A session with no provider id is handed the soul, memory and state.
  const plan = planAgentContext("chat", moved.providerSessionId, files);
  expect(plan).toEqual({ soul: true, memory: true, state: true });
  const text = irgatTurn("Hangi VM en çok kaynak tüketiyor?", [
    brief,
    irgatContext(look, files, plan),
  ]);
  expect(text).toContain("<previous_conversation>");
  expect(text).toContain("Keep the servers healthy.");
  expect(text).toContain("FRVDS is the Frankfurt VDS host");
  expect(text.endsWith("Hangi VM en çok kaynak tüketiyor?")).toBe(true);
});

it("briefs any unbound Irgat chat with history, and only one with history", () => {
  const fresh = { providerSessionId: undefined, blocks: [] as Block[] };
  expect(restartRotation(fresh, undefined, T0)).toBeUndefined();
  const reset = { providerSessionId: undefined, blocks: history() };
  expect(restartRotation(reset, undefined, T0)?.brief()).toContain(
    "FRVDS diski %41 dolu",
  );
  // A brief without a chat id leaves out the app CLI, which a plain chat lacks.
  expect(restartRotation(reset, undefined, T0)?.brief()).not.toContain(
    "sessions.read",
  );
});

it("keeps earlier briefed lines when nothing new was said since", () => {
  const blocks = history();
  const first = restartRotation({ blocks }, undefined, T0)!;
  saveIrgatRotation("chat", first.rotation);
  const again = restartRotation({ blocks }, loadIrgatRotation("chat"), T0 + 1);
  expect(again?.brief("chat")).toContain("FRVDS diski %41 dolu");
});
