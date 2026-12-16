// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { newSession } from "../../sessions/model/session";
import { handleAgentApp, type AgentAppHost } from "./agentApp";

/** A group seat: not the Irgat's own chat, not a habit run. */
function seatFixture() {
  const source = newSession("claude", "/Users/me", "claude:test");
  source.id = "seat-1";
  const messageIrgat = vi.fn(async () => ({ alreadySubmitted: false }));
  const host = {
    isIrgat: () => false,
    isHabitRun: () => false,
    isGroupSeat: (id: string) => id === "seat-1",
    irgatOf: () => ({
      id: "irgat-1",
      projects: ["/code/app"],
      sessionIds: ["irgat-main", "irgat-child"],
    }),
    projects: () => [
      { path: "/code/app", name: "app" },
      { path: "/code/site", name: "site" },
    ],
    requestProjectAccess: vi.fn(),
    agentFiles: async () => ({
      id: "irgat-1",
      dir: "/d",
      soul: "# Soul\n\nInfra work.",
      soulHash: "s@0",
      memory: "",
      memoryHash: "m",
      memoryPath: "/d/MEMORY.md",
      topics: [],
    }),
    irgats: () => [
      { id: "irgat-1", name: "Infra", busy: false },
      { id: "irgat-2", name: "Server Hop", busy: false },
    ],
    messageIrgat,
  } as unknown as AgentAppHost;
  const run = (action: string, input: Record<string, unknown> = {}) =>
    handleAgentApp(source, "req1", action, input, host);
  return { run, host, messageIrgat };
}

it("lets a group seat look at projects and read its soul, as its Irgat", async () => {
  const { run } = seatFixture();
  expect(await run("projects.list")).toEqual([
    { path: "/code/app", name: "app", access: true },
    { path: "/code/site", name: "site", access: false },
  ]);
  expect(await run("soul.read")).toMatchObject({ file: "SOUL.md", hash: "s@0" });
  // Changing its soul or playbook stays with the Irgat's own chat.
  await expect(run("soul.update", { text: "x", expectedHash: "s@0" })).rejects.toThrow(
    /own conversation can change its soul/,
  );
  await expect(run("playbook.update", { text: "x", expectedHash: "p@0" })).rejects.toThrow(
    /own conversation can change its playbook/,
  );
  // Asking for access happens in the Irgat's own chat, not from a seat.
  await expect(run("projects.requestAccess", { project: "/code/site" })).rejects.toThrow(
    /Irgat chat/,
  );
});

it("sends a seat's irgats.send answer to the Irgat's own chat, which outlives the seat", async () => {
  const { run, messageIrgat } = seatFixture();
  const result = (await run("irgats.send", {
    irgat: "Server Hop",
    message: "Is the disk on web-1 full?",
  })) as { note: string };
  expect(messageIrgat).toHaveBeenCalledWith(
    "irgat-2",
    "Is the disk on web-1 full?",
    "app-seat-1-req1",
    "irgat-main",
  );
  expect(result.note).toContain("not this room");
});
