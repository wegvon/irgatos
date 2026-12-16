import { describe, expect, it } from "vitest";
import { goalSections } from "./GoalNotes";

describe("goalSections", () => {
  it("leaves a reply without goal lists as text", () => {
    expect(goalSections("Done, a < b.")).toEqual([{ kind: "text", text: "Done, a < b." }]);
  });

  it("cuts out the check and the limitations in order", () => {
    const sections = goalSections(
      "All done.\n\n<criteria_check>\n- [met] Tests pass — 12 passed\n- [unmet] Docs — not written\n</criteria_check>\n\n<known_limitations>\n- Only Claude\n</known_limitations>\nBye",
    );
    expect(sections.map((entry) => entry.kind)).toEqual(["text", "check", "limits", "text"]);
    expect(sections[1]).toEqual({
      kind: "check",
      items: [
        { text: "Tests pass", verdict: "met", evidence: "12 passed" },
        { text: "Docs", verdict: "unmet", evidence: "not written" },
      ],
    });
    expect(sections[2]).toEqual({ kind: "limits", items: ["Only Claude"] });
  });

  it("shows a list still streaming and hides a half-written tag", () => {
    expect(goalSections("Done.\n\n<known_limitations>\n- One\n- Tw")).toEqual([
      { kind: "text", text: "Done.\n\n" },
      { kind: "limits", items: ["One", "Tw"] },
    ]);
    expect(goalSections("Done.\n\n<criteria_ch")).toEqual([{ kind: "text", text: "Done.\n\n" }]);
  });

  it("reads the criteria a goal starts with", () => {
    expect(goalSections("<completion_criteria>\n- It builds\n</completion_criteria>\nWorking.")).toEqual([
      { kind: "criteria", items: ["It builds"] },
      { kind: "text", text: "\nWorking." },
    ]);
  });
});
