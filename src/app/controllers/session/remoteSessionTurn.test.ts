// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adhdEnabledFor } from "../../../features/adhd/model/adhdMode";
import { ponytailLevelFor } from "../../../features/ponytail/model/ponytailMode";
import { withStandingPrompt } from "../../../features/sessions/model/standingPrompt";
import { adhdRulesContext } from "../../../features/adhd/model/adhdRules";

const submit = vi.fn(() => true);
vi.mock("../../../features/connections/model/remoteSessionActions", () => ({
  remoteSessionActions: () => ({ submit }),
  submitWhenRemoteReady: () => true,
}));

const { submitRemoteSessionTurn } = await import("./remoteSessionTurn");
const ctx = {
  sessionsRef: { current: [] },
  turnGen: { current: new Map<string, number>() },
} as unknown as Parameters<typeof submitRemoteSessionTurn>[0];

beforeEach(() => {
  localStorage.clear();
  submit.mockClear();
});
afterEach(() => localStorage.clear());

describe("remote ADHD and Ponytail commands", () => {
  it("switch this chat's mode instead of reaching the remote agent", () => {
    expect(submitRemoteSessionTurn(ctx, "chat", "/i-have-adhd on", [])).toBe(true);
    expect(adhdEnabledFor("chat")).toBe(true);
    expect(withStandingPrompt("chat").context).toContain(adhdRulesContext());
    expect(submitRemoteSessionTurn(ctx, "chat", "/ponytail ultra", [])).toBe(true);
    expect(ponytailLevelFor("chat")).toBe("ultra");
    expect(submit).not.toHaveBeenCalled();
  });

  it("still sends ordinary messages and usage requests to the host", () => {
    submitRemoteSessionTurn(ctx, "chat", "hello", []);
    submitRemoteSessionTurn(ctx, "chat", "/i-have-adhd on", [], { intent: "plan" });
    expect(submit).toHaveBeenCalledTimes(2);
    expect(adhdEnabledFor("chat")).toBe(false);
  });
});
