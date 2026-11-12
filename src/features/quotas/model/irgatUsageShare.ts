import type { Block, TurnMetrics } from "../../sessions/model/session";

/**
 * Which Irgat spent how much of a plan. Providers only report the whole
 * account's percentage, so each finished turn's tokens are kept here with
 * the Irgat behind it, and an Irgat's part of a window is the window's
 * percentage times its share of what the account spent since the window
 * began. It is an estimate and is shown as one.
 */
export type UsageEntry = {
  at: number;
  harness: string;
  accountId: string;
  /** The Irgat behind the turn (its chat, a habit, a room seat), if any. */
  irgatId?: string;
  name: string;
  /** Weight: the turn's dollar cost when known, else a token estimate. */
  weight: number;
};

const KEY = "irgat:usage-ledger";
const KEEP_MS = 35 * 86_400_000;
const KEEP = 4_000;

/** Output costs about five times input; cache writes about input. */
export function turnWeight(metrics: TurnMetrics | undefined): number {
  if (!metrics) return 0;
  if (typeof metrics.costUsd === "number" && metrics.costUsd > 0) return metrics.costUsd;
  const tokens =
    (metrics.inputTokens ?? 0) + (metrics.cacheWriteTokens ?? 0) + 5 * (metrics.outputTokens ?? 0) +
    0.1 * (metrics.cacheReadTokens ?? 0);
  // Tokens priced like a mid model, so cost and estimate mix on one scale.
  return tokens * 3e-6;
}

/** The latest user turn's metrics in a conversation. */
export function lastTurnMetrics(blocks: readonly Block[]): TurnMetrics | undefined {
  for (let i = blocks.length - 1; i >= 0; i--)
    if (blocks[i].role === "user") return blocks[i].turnMetrics;
  return undefined;
}

export function loadUsageLedger(now = Date.now()): UsageEntry[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter(
          (entry): entry is UsageEntry =>
            !!entry && typeof entry.at === "number" && now - entry.at < KEEP_MS && entry.weight > 0,
        )
      : [];
  } catch {
    return [];
  }
}

export function recordUsage(entry: UsageEntry): void {
  if (!(entry.weight > 0)) return;
  try {
    localStorage.setItem(KEY, JSON.stringify([...loadUsageLedger(), entry].slice(-KEEP)));
  } catch {
    // An estimate only.
  }
}

export type UsageShare = { irgatId?: string; name: string; share: number };

/** Each spender's share of an account's use since `since`, largest first. */
export function usageShares(
  harness: string,
  accountId: string,
  since: number,
  ledger = loadUsageLedger(),
): UsageShare[] {
  const totals = new Map<string, UsageShare>();
  let all = 0;
  for (const entry of ledger) {
    if (entry.harness !== harness || entry.accountId !== accountId || entry.at < since) continue;
    all += entry.weight;
    const key = entry.irgatId ?? `chat:${entry.name}`;
    const current = totals.get(key) ?? { irgatId: entry.irgatId, name: entry.name, share: 0 };
    current.share += entry.weight;
    totals.set(key, current);
  }
  if (!all) return [];
  return [...totals.values()]
    .map((entry) => ({ ...entry, share: entry.share / all }))
    .sort((a, b) => b.share - a.share);
}
