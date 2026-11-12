// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { irgatContext, planAgentContext, recordAgentContext, type IrgatFiles } from "./irgatFiles";
import { saveTeamMemory, teamMemoryForTurn } from "./teamMemory";

const files: IrgatFiles = {
  id: "a",
  dir: "/a",
  soul: "",
  soulHash: "s",
  memory: "- 2026-11-01 · own fact\n",
  memoryHash: "m",
  memoryPath: "/a/MEMORY.md",
  topics: [],
};

beforeEach(() => localStorage.clear());

describe("team memory", () => {
  it("goes into every Irgat's memory block, struck lines left out", () => {
    saveTeamMemory("- 2026-11-12 · Speak Turkish · saved by Asistan\n- ~~2026-11-01 · old~~ · superseded 2026-11-12\n");
    expect(teamMemoryForTurn()).toBe("- 2026-11-12 · Speak Turkish · saved by Asistan");
    const block = irgatContext({ name: "Nöbetçi" } as never, files, { soul: false, memory: true });
    expect(block).toContain("<team_memory>");
    expect(block).toContain("Speak Turkish");
    expect(block).toContain("own fact");
  });

  it("is handed again to a running session when it changes", () => {
    recordAgentContext("chat", "p1", files);
    expect(planAgentContext("chat", "p1", files).memory).toBe(false);
    saveTeamMemory("- 2026-11-12 · new rule · saved by Asistan\n");
    expect(planAgentContext("chat", "p1", files).memory).toBe(true);
  });
});
