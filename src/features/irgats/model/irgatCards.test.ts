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

it("checks and redacts a playbook rule card", () => {
  const card = parseCard({
    type: "playbook_rule",
    title: "No  force push",
    section: "## Güvenlik Kuralları",
    rule: "- Never force-push to main.\n  Ask first.   \n",
    reason: "You corrected this twice",
  });
  expect(card).toEqual({
    type: "playbook_rule",
    title: "No force push",
    section: "Güvenlik Kuralları",
    rule: "- Never force-push to main.\n  Ask first.",
    reason: "You corrected this twice",
  });
  const secret = parseCard({
    type: "playbook_rule",
    title: "Deploy key",
    section: "Safety Rules",
    rule: "Deploy with password: hunter2-secret only from CI",
  });
  expect(secret.type === "playbook_rule" && secret.rule).not.toContain("hunter2");
  expect(secret).not.toHaveProperty("reason");
  for (const bad of [
    { type: "playbook_rule", title: "x", section: "S" },
    { type: "playbook_rule", title: "x", section: "S", rule: "   " },
    { type: "playbook_rule", title: "x".repeat(101), section: "S", rule: "r" },
    { type: "playbook_rule", title: "x", section: "s".repeat(81), rule: "r" },
    { type: "playbook_rule", title: "x", section: "##", rule: "r" },
    { type: "playbook_rule", title: "x", section: "S", rule: "r".repeat(1_201) },
    { type: "playbook_rule", title: "x", section: "S", rule: "r", reason: "y".repeat(281) },
    { type: "playbook_rule", title: "x", section: "S", rule: "r", note: "extra" },
  ])
    expect(() => parseCard(bad)).toThrow();
});

it("keeps saved playbook rule cards, redacted, and drops malformed ones", () => {
  expect(
    sanitizeIrgatCards([
      {
        type: "playbook_rule",
        title: "Tokens",
        section: "Safety Rules",
        rule: "Use token = abc123xyz789 never",
        reason: "why",
      },
      { type: "playbook_rule", title: "No section", rule: "r" },
      { type: "playbook_rule", title: "t", section: "S", rule: "r".repeat(1_201) },
      { type: "playbook_rule", title: "t", section: "S", rule: "r", reason: 5 },
    ]),
  ).toEqual([
    {
      type: "playbook_rule",
      title: "Tokens",
      section: "Safety Rules",
      rule: expect.not.stringContaining("abc123xyz789"),
      reason: "why",
    },
    { type: "playbook_rule", title: "t", section: "S", rule: "r" },
  ]);
});
