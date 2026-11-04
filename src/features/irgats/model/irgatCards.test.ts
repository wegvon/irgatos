import { expect, it } from "vitest";
import { newSession } from "../../sessions/model/session";
import {
  IRGAT_CARDS_PER_TURN,
  irgatCardsOf,
  parseCard,
  recordIrgatCard,
  sanitizeIrgatCards,
} from "./irgatCards";

it("puts cards on their turn, once each, and gathers them for the reply", () => {
  const session = {
    ...newSession("codex", "/home"),
    blocks: [
      { id: "turn", role: "user" as const, text: "Hi" },
      { id: "reply", role: "assistant" as const, text: "Hello" },
    ],
  };
  const choices = parseCard({ type: "choices", options: ["Yes", "No"] });
  const pr = parseCard({ type: "pr", repo: "a/b", number: 7, note: "Fixes it" });
  let next = recordIrgatCard(session, "turn", choices);
  next = recordIrgatCard(next, "turn", pr);
  next = recordIrgatCard(next, "turn", choices);
  expect(next.blocks[0].irgatCards).toEqual([pr, choices]);
  expect(irgatCardsOf(next.blocks)).toEqual([pr, choices]);
  expect(session.blocks[0].irgatCards).toBeUndefined();
  let full = session;
  for (let index = 0; index < IRGAT_CARDS_PER_TURN; index++)
    full = recordIrgatCard(full, "turn", parseCard({ type: "pr", number: index + 1 }));
  expect(() => recordIrgatCard(full, "turn", pr)).toThrow("At most");
});

it("keeps saved cards that are well formed and drops the rest", () => {
  const habit = parseCard({
    type: "habit",
    name: "Morning check",
    instructions: "Look at CI",
    schedule: { kind: "weekdays", time: "09:00" },
  });
  const event = parseCard({
    type: "habit",
    name: "On done",
    instructions: "Say what finished",
    schedule: { kind: "event", events: ["card_done"], match: "site" },
  });
  const good = [
    { type: "pr", number: 3, repo: "a/b" },
    { type: "session", sessionId: "s1", note: "Look" },
    { type: "choices", options: ["A", "", "B"] },
    habit,
    event,
  ];
  expect(sanitizeIrgatCards(good)).toEqual([
    { type: "pr", number: 3, repo: "a/b" },
    { type: "session", sessionId: "s1", note: "Look" },
    { type: "choices", options: ["A", "B"] },
    habit,
    event,
  ]);
  expect(
    sanitizeIrgatCards([
      { type: "pr", number: 0 },
      { type: "pr", number: 2, repo: "not a repo" },
      { type: "session" },
      { type: "choices", options: [] },
      { type: "habit", name: "x", instructions: "y", schedule: { scheduleKind: "daily" } },
      { type: "mystery" },
      null,
    ]),
  ).toEqual([{ type: "pr", number: 2 }]);
});
