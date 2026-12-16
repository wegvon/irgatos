// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  planAdhdContext,
  recordAdhdContext,
  setAdhdForChat,
} from "../../adhd/model/adhdMode";
import { adhdRulesContext } from "../../adhd/model/adhdRules";
import {
  planPonytailContext,
  recordPonytailContext,
} from "../../ponytail/model/ponytailMode";
import { COMPACTED_STATUS_KEY } from "../../../integrations/harness/core/types";
import { forgetCompactionSeen, rehandRulesAfterCompaction } from "./handedRules";
import type { Session } from "./session";
import {
  planStandingPrompt,
  recordStandingPrompt,
  saveStandingPrompt,
  withStandingPrompt,
} from "./standingPrompt";

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe("rehandRulesAfterCompaction", () => {
  const marker = { id: "c1", role: "system", text: "Compacted context", statusKey: COMPACTED_STATUS_KEY };
  const record = (id: string) => {
    recordAdhdContext(id, `p-${id}`, "on");
    recordPonytailContext(id, `p-${id}`, "on", "lite");
    recordStandingPrompt(id, `p-${id}`, planStandingPrompt(id, undefined).version!);
  };

  it("hands the rules again once after a compaction, in that chat only", () => {
    saveStandingPrompt("Answer in Turkish.");
    record("s1");
    record("s2");
    rehandRulesAfterCompaction({ id: "s1", blocks: [] as Session["blocks"] });
    expect(planAdhdContext("s1", "p-s1", true)).toEqual({});

    rehandRulesAfterCompaction({ id: "s1", blocks: [marker] as Session["blocks"] });
    expect(planAdhdContext("s1", "p-s1", true).context).toBeDefined();
    expect(planPonytailContext("s1", "p-s1", true, "lite").context).toBeDefined();
    expect(planStandingPrompt("s1", "p-s1").context).toBeDefined();
    expect(planAdhdContext("s2", "p-s2", true)).toEqual({});
    expect(planStandingPrompt("s2", "p-s2")).toEqual({});

    // Handed again; the same compaction does not ask for it a second time.
    record("s1");
    rehandRulesAfterCompaction({ id: "s1", blocks: [marker] as Session["blocks"] });
    expect(planAdhdContext("s1", "p-s1", true)).toEqual({});
    // A deleted chat leaves no marker behind.
    forgetCompactionSeen("s1");
    expect(localStorage.getItem("irgat.handedRules.compactionSeen")).toBe("{}");
  });

  it("puts ADHD rules in a remote session's context while it is on", () => {
    expect(withStandingPrompt("r1").context ?? "").not.toContain("<adhd_mode>");
    setAdhdForChat("r1", true);
    expect(withStandingPrompt("r1").context).toContain(adhdRulesContext());
  });
});
