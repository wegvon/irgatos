// @vitest-environment happy-dom
import { beforeEach, expect, it } from "vitest";
import { loadUsageLedger, recordUsage, turnWeight, usageShares } from "./irgatUsageShare";

beforeEach(() => localStorage.clear());

it("splits an account's use between the Irgats behind it", () => {
  const at = Date.UTC(2026, 10, 12);
  recordUsage({ at, harness: "claude", accountId: "default", irgatId: "a", name: "Asistan", weight: 3 });
  recordUsage({ at, harness: "claude", accountId: "default", irgatId: "n", name: "Nöbetçi", weight: 1 });
  recordUsage({ at: at - 9 * 86_400_000, harness: "claude", accountId: "default", irgatId: "n", name: "Nöbetçi", weight: 50 });
  recordUsage({ at, harness: "codex", accountId: "default", irgatId: "n", name: "Nöbetçi", weight: 9 });
  expect(usageShares("claude", "default", at - 7 * 86_400_000, loadUsageLedger(at))).toEqual([
    { irgatId: "a", name: "Asistan", share: 0.75 },
    { irgatId: "n", name: "Nöbetçi", share: 0.25 },
  ]);
  expect(turnWeight({ costUsd: 0.2 })).toBe(0.2);
  expect(turnWeight({ inputTokens: 1000, outputTokens: 100 })).toBeCloseTo(1500 * 3e-6);
  expect(turnWeight(undefined)).toBe(0);
});
