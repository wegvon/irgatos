import { afterEach, describe, expect, it } from "vitest";
import { INTERRUPT_MESSAGE, markTurnInterrupted } from "./inFlight";
import {
  prepareTakeover,
  setOrchestratedCheck,
  survivesRestart,
} from "./keptTurns";
import { newSession, type Block, type Session } from "./session";

const block = (id: string, role: Block["role"], extra: Partial<Block> = {}): Block => ({
  id,
  role,
  text: id,
  ...extra,
});

function claude(blocks: Block[] = []): Session {
  return { ...newSession("claude", "/repo"), blocks, busy: true };
}

afterEach(() => setOrchestratedCheck(() => false));

describe("survivesRestart", () => {
  it("keeps ordinary Claude chats and nothing else", () => {
    expect(survivesRestart(claude())).toBe(true);
    expect(survivesRestart({ ...newSession("codex", "/repo"), busy: true })).toBe(false);
    expect(survivesRestart({ ...claude(), ephemeral: true })).toBe(false);
    expect(survivesRestart({ ...claude(), orchestrationLeadId: "lead" })).toBe(false);
  });

  it("leaves orchestration leads out", () => {
    const lead = claude();
    setOrchestratedCheck((id) => id === lead.id);
    expect(survivesRestart(lead)).toBe(false);
  });
});

describe("prepareTakeover", () => {
  it("drops the quit note and the agent's output of the turn, keeping the user's words", () => {
    const quit = markTurnInterrupted(
      claude([
        block("earlier", "user"),
        block("earlier reply", "assistant"),
        block("ask", "user", { startedAt: 1 }),
        block("tool", "tool", { tool: { title: "Read" } }),
        block("partial", "assistant"),
        block("steer", "user", { sentAt: 2 }),
      ]),
    );
    expect(quit.blocks.at(-1)?.text).toBe(INTERRUPT_MESSAGE);
    expect(quit.busy).toBe(false);
    const ready = prepareTakeover(quit);
    expect(ready.blocks.map((b) => b.id)).toEqual([
      "earlier",
      "earlier reply",
      "ask",
      "steer",
    ]);
    expect(ready.busy).toBe(true);
  });
});
