import { describe, expect, it } from "vitest";
import {
  CARD_CHECK_INSTRUCTIONS,
  DRIFT_CHECK_INSTRUCTIONS,
  FRESH_EYES_HABIT_TEMPLATES,
  FRESH_EYES_LENSES,
  freshEyesPlanRequest,
  planReviewTarget,
} from "./freshEyes";
import { habitOnEvents } from "./irgatHabits";

describe("fresh eyes", () => {
  it("labels a plan the way the Plan tab does", () => {
    expect(planReviewTarget("Webhooks\nretry")).toBe("Plan “Webhooks retry”");
    expect(planReviewTarget("  ")).toBe("Plan “Untitled”");
  });

  it("asks the main Irgat for isolated reviewers and notes on the plan", () => {
    const text = freshEyesPlanRequest({
      title: "Webhooks",
      project: "/Users/t/p/shop",
      planPath: "/tmp/irgatos-handoff/handoff-fresh-eyes-b1.md",
    });
    expect(text.startsWith("Fresh eyes: please review the plan “Webhooks” in shop.")).toBe(true);
    expect(text).toContain("/tmp/irgatos-handoff/handoff-fresh-eyes-b1.md");
    expect(text).toContain("subagent tool");
    expect(text).toContain("Pass on nothing from your memory");
    for (const lens of FRESH_EYES_LENSES) expect(text).toContain(lens.title);
    const call = text.match(/app redline\.add --json '(.+)'/)?.[1];
    expect(call).toBeTruthy();
    const parsed = JSON.parse(call!);
    expect(parsed.project).toBe("/Users/t/p/shop");
    expect(parsed.target).toBe("Plan “Webhooks”");
    expect(parsed.notes[0].kind).toBe("change");
  });

  it("offers habits that fit the habit limits", () => {
    expect(CARD_CHECK_INSTRUCTIONS.length).toBeLessThanOrEqual(4_000);
    expect(DRIFT_CHECK_INSTRUCTIONS.length).toBeLessThanOrEqual(4_000);
    const [card, drift] = FRESH_EYES_HABIT_TEMPLATES;
    expect(habitOnEvents(card.draft)).toBe(true);
    expect(card.draft.schedule.events).toEqual(["card_done"]);
    expect(card.draft.readOnly).toBeUndefined();
    expect(drift.draft.schedule.scheduleKind).toBe("weekly");
    expect(drift.draft.readOnly).toBe(true);
    for (const template of FRESH_EYES_HABIT_TEMPLATES)
      expect(template.draft.name.length).toBeLessThanOrEqual(80);
  });
});
