import { expect, it } from "vitest";
import type { Block } from "../../sessions/model/session";
import { habitStepDecision, readOnlyStepDecision } from "./irgatHabits";
import { ruleDecision } from "./irgatRules";
import { irgatScopeOf, outsideAssignedProjects, withinProjects } from "./irgatScope";

const step = (kind: string, paths: string[]): Block => ({
  id: "b",
  role: "tool",
  text: "step",
  tool: { title: "step", kind, paths },
  approval: { requestId: 1 },
});

it("gives the chief everything and a specialist only its projects", () => {
  expect(irgatScopeOf({ id: "a", projects: [] }, "a")).toEqual({
    irgatId: "a",
    isChief: true,
    projects: [],
    allowTools: true,
    allowFeed: true,
  });
  expect(irgatScopeOf({ id: "ops", projects: [] }, "a")).toMatchObject({
    isChief: false,
    allowTools: true,
    allowFeed: false,
  });
  expect(irgatScopeOf({ id: "web", projects: ["/w/web"] }, undefined)).toMatchObject({
    isChief: false,
    allowTools: false,
  });
});

it("matches paths inside a project only, without case", () => {
  expect(withinProjects("/W/Web/src/a.ts", ["/w/web/"])).toBe(true);
  expect(withinProjects("/w/web", ["/w/web"])).toBe(true);
  expect(withinProjects("/w/webshop/a.ts", ["/w/web"])).toBe(false);
  expect(withinProjects("/w/web/../secret/a", ["/w/web"])).toBe(false);
  expect(withinProjects("relative/a.ts", ["/w/web"])).toBe(false);
  expect(withinProjects("/etc/passwd", ["/"])).toBe(false);
});

it("flags paths outside a specialist's projects, workspace and scratch", () => {
  const projects = ["/w/web"];
  expect(outsideAssignedProjects(["/w/web/a.ts", "src/b.ts"], projects)).toBe(false);
  expect(outsideAssignedProjects(["/tmp/x", "/private/var/folders/q/x"], projects)).toBe(false);
  expect(outsideAssignedProjects(["/w/secret/a.ts"], projects)).toBe(true);
  expect(outsideAssignedProjects(["~/.ssh/config"], projects)).toBe(true);
  expect(outsideAssignedProjects(["/data/irgats/a/SOUL.md"], projects, "/data/irgats/a")).toBe(false);
  // An ops Irgat with no projects is not limited by this check.
  expect(outsideAssignedProjects(["/w/secret/a.ts"], [])).toBe(false);
});

it("never auto-allows a rule step into an unassigned project", () => {
  const rules = { read: "allow" as const, edit: "allow" as const };
  const scope = { assignedProjects: ["/w/web"] };
  expect(ruleDecision(rules, step("read", ["/w/web/a.ts"]), scope)).toBe("allow");
  expect(ruleDecision(rules, step("read", ["/w/secret/a.ts"]), scope)).toBe("ask");
  expect(ruleDecision(rules, step("edit", ["/w/secret/a.ts"]), scope)).toBe("ask");
  expect(ruleDecision(rules, step("edit", ["/w/secret/a.ts"]), { ...scope, isChief: true })).toBe("allow");
  expect(ruleDecision(rules, step("edit", ["/w/secret/a.ts"]))).toBe("allow");
});

it("keeps a habit run inside its Irgat's projects", () => {
  const scope = { assignedProjects: ["/w/web"] };
  expect(habitStepDecision(step("edit", ["/w/web/a.ts"]), scope)).toBe("allow");
  expect(habitStepDecision(step("edit", ["/w/secret/a.ts"]), scope)).toBe("ask");
  expect(readOnlyStepDecision(step("read", ["/w/web/a.ts"]), undefined, scope)).toBe("allow");
  expect(readOnlyStepDecision(step("read", ["/w/secret/a.ts"]), undefined, scope)).toBe("deny");
  expect(readOnlyStepDecision(step("read", ["/w/secret/a.ts"]), undefined, { ...scope, isChief: true })).toBe("allow");
});
