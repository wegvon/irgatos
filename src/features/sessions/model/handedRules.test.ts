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
import { forgetHandedRules } from "./handedRules";
import {
  planStandingPrompt,
  recordStandingPrompt,
  saveStandingPrompt,
  withStandingPrompt,
} from "./standingPrompt";

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe("forgetHandedRules", () => {
  it("hands the rules again after that conversation compacts, and only that one", () => {
    saveStandingPrompt("Answer in Turkish.");
    for (const id of ["s1", "s2"]) {
      recordAdhdContext(id, `p-${id}`, "on");
      recordPonytailContext(id, `p-${id}`, "on", "lite");
      recordStandingPrompt(id, `p-${id}`, planStandingPrompt(id, undefined).version!);
    }
    expect(planAdhdContext("s1", "p-s1", true)).toEqual({});
    expect(planPonytailContext("s1", "p-s1", true, "lite")).toEqual({});
    expect(planStandingPrompt("s1", "p-s1")).toEqual({});

    forgetHandedRules("p-s1");

    expect(planAdhdContext("s1", "p-s1", true).context).toBeDefined();
    expect(planPonytailContext("s1", "p-s1", true, "lite").context).toBeDefined();
    expect(planStandingPrompt("s1", "p-s1").context).toBeDefined();
    expect(planAdhdContext("s2", "p-s2", true)).toEqual({});
    expect(planStandingPrompt("s2", "p-s2")).toEqual({});
  });

  it("puts ADHD rules in a remote session's context while it is on", () => {
    expect(withStandingPrompt("r1").context ?? "").not.toContain("<adhd_mode>");
    setAdhdForChat("r1", true);
    expect(withStandingPrompt("r1").context).toContain(adhdRulesContext());
  });
});
