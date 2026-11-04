import { expect, it } from "vitest";
import { newSession, type Block, type Session } from "../../sessions/model/session";
import { cardTrace, traceTotals } from "./cardTrace";

const NOW = 1_800_000_000_000;

function session(id: string, blocks: Block[], patch: Partial<Session> = {}): Session {
  return { ...newSession("claude", "/repo"), id, title: id, blocks, ...patch };
}

function turn(text: string, patch: Partial<Block> = {}): Block {
  return {
    id: `u-${text}`,
    role: "user",
    text,
    startedAt: NOW - 60_000,
    durationMs: 10_000,
    ...patch,
  };
}

const spawned = (sessionId: string) => ({
  sessionId,
  cwd: "/repo",
  title: sessionId,
  harness: "claude" as const,
  model: "claude:test",
});

it("tells a card's story from who asked to what it handed on", () => {
  const asistan = session("asistan", [turn("Siteyi yayınla")]);
  const webmaster = session("webmaster", [
    turn("Publish the site", {
      fromIrgat: { id: "asistan-irgat", name: "Asistan" },
      irgatSpawnedSessions: [spawned("deploy")],
    }),
  ]);
  const deploy = session("deploy", [
    turn("Deploy to production", {
      irgatSpawnedSessions: [spawned("check")],
      turnMetrics: { costUsd: 0.5 },
    }),
  ]);
  const check = session("check", [turn("Check the links", { durationMs: 5_000 })]);
  const names: Record<string, string> = { asistan: "Asistan", webmaster: "Webmaster" };
  const steps = cardTrace("deploy", [asistan, webmaster, deploy, check], {
    irgatName: (id) => names[id],
    irgatSession: (irgatId) => (irgatId === "asistan-irgat" ? "asistan" : undefined),
    now: NOW,
  });
  expect(steps.map((step) => [step.name, step.depth, step.focus, !!step.asked])).toEqual([
    ["Asistan", 0, false, false],
    ["Webmaster", 1, false, true],
    ["deploy", 2, true, false],
    ["check", 3, false, false],
  ]);
  expect(steps[2]).toMatchObject({ task: "Deploy to production", status: "done", costUsd: 0.5 });
  expect(traceTotals(steps, NOW)).toEqual({ workedMs: 35_000, costUsd: 0.5 });
});

it("names an asking Irgat whose chat is not loaded, and is empty for a missing session", () => {
  const webmaster = session("webmaster", [
    turn("Publish", {
      fromIrgat: { id: "gone", name: "Asistan" },
      irgatSpawnedSessions: [spawned("deploy")],
    }),
  ]);
  const deploy = session("deploy", [turn("Deploy")]);
  const steps = cardTrace("deploy", [webmaster, deploy], { now: NOW });
  expect(steps.map((step) => step.name)).toEqual(["Asistan", "webmaster", "deploy"]);
  expect(steps[0]).toMatchObject({ role: "irgat", task: "Asked for this" });
  expect(cardTrace("nope", [webmaster, deploy])).toEqual([]);
  // A session on its own is a story of one step.
  expect(cardTrace("solo", [session("solo", [turn("Alone")])])).toHaveLength(1);
});
