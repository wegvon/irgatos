// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import type { Block } from "../../sessions/model/session";
import {
  actionTargets,
  loadOutsideActions,
  outsideActionsContext,
  outsideActionsIn,
  recordOutsideActions,
} from "./outsideActions";

const tool = (title: string, status = "completed"): Block =>
  ({ id: title, role: "tool", text: "", tool: { kind: "execute", title, status } }) as Block;

beforeEach(() => localStorage.clear());

describe("outside actions", () => {
  it("finds pushes, PRs, deploys and data-sending requests, with their targets", () => {
    const blocks = [
      tool("git status"),
      tool("git push origin feature/login"),
      tool("gh pr create --fill"),
      tool("curl -X POST https://hooks.slack.com/services/T1/B2 -d '{}'"),
      tool("wrangler deploy"),
      tool("git push origin main", "failed"),
      tool("curl https://example.com"),
    ];
    const found = outsideActionsIn(blocks, "Penduses", "s1", "/Users/t/GitHub/penduses", 1000);
    expect(found.map((a) => a.what)).toEqual([
      "git push origin feature/login",
      "gh pr create --fill",
      "curl -X POST https://hooks.slack.com/services/T1/B2 -d '{}'",
      "wrangler deploy",
    ]);
    expect(found[0].targets).toEqual(["push penduses:feature/login"]);
    expect(found[1].targets).toEqual(["new PR in penduses"]);
    expect(found[2].targets).toEqual(["hooks.slack.com/services/t1/b2"]);
    expect(actionTargets("gog gmail send --to Ali@Example.com")).toEqual(["ali@example.com"]);
  });

  it("keeps a month and hands the latest to an Irgat", () => {
    const now = Date.UTC(2026, 10, 12);
    recordOutsideActions([
      { at: now - 40 * 86_400_000, who: "Old", sessionId: "x", what: "git push", targets: [] },
      { at: now - 86_400_000, who: "Penduses", sessionId: "s", what: "gh pr create", targets: ["new PR in penduses"] },
    ]);
    expect(loadOutsideActions(now).map((a) => a.who)).toEqual(["Penduses"]);
    const context = outsideActionsContext(now);
    expect(context).toContain("<recent_outside_actions>");
    expect(context).toContain("- 2026-11-11 Penduses: gh pr create → new PR in penduses");
    localStorage.clear();
    expect(outsideActionsContext(now)).toBe("");
  });
});

describe("handing the list to a chat", () => {
  it("only when it changed since that chat last saw it", async () => {
    const { outsideActionsContextFor } = await import("./outsideActions");
    const now = Date.UTC(2026, 10, 12);
    recordOutsideActions([{ at: now, who: "A", sessionId: "s", what: "git push", targets: [] }]);
    expect(outsideActionsContextFor("chat", now)).toContain("git push");
    expect(outsideActionsContextFor("chat", now)).toBe("");
    expect(outsideActionsContextFor("other", now)).toContain("git push");
  });
});

describe("a specialist's view", () => {
  it("records who did it and where, and hands only what passes the filter", async () => {
    const { forgetOutsideActionsSession, outsideActionsContextFor } = await import("./outsideActions");
    const now = Date.UTC(2026, 10, 12);
    const [own] = outsideActionsIn([tool("git push")], "Penduses", "p1", "/r/penduses", now, "irgat-p");
    expect(own).toMatchObject({ irgatId: "irgat-p", cwd: "/r/penduses" });
    recordOutsideActions([
      own,
      { at: now, who: "Ripefy", sessionId: "r1", what: "wrangler deploy", targets: [], irgatId: "irgat-r" },
    ]);
    const mine = (action: { irgatId?: string }) => action.irgatId === "irgat-p";
    const context = outsideActionsContextFor("spec", now, mine);
    expect(context).toContain("Penduses");
    expect(context).not.toContain("Ripefy");
    expect(outsideActionsContextFor("spec", now, mine)).toBe("");
    forgetOutsideActionsSession("spec");
    expect(outsideActionsContextFor("spec", now, mine)).toContain("Penduses");
    expect(outsideActionsContextFor("spec2", now, () => false)).toBe("");
  });
});
