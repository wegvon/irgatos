/**
 * Which chats and projects spent the most tokens. Pure: callers hand in the
 * stored sessions; every number comes from provider-reported turn metrics,
 * and a chat without any is counted as having no data, never as zero.
 */

export type TokenCounts = {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  total: number;
};

export type TokenSessionInput = {
  id: string;
  title: string;
  /** The project folder the chat ran in. */
  cwd: string;
  model: string;
  blocks: readonly { role?: unknown; turnMetrics?: unknown }[];
};

export type SessionTokens = {
  id: string;
  title: string;
  project: string;
  model: string;
  tokens: TokenCounts;
};

export type ProjectTokens = {
  project: string;
  total: number;
  sessions: number;
};

export type TokenUsageSummary = {
  /** Chats with token data. */
  tracked: number;
  /** Chats looked at that have no token data yet. */
  untracked: number;
  /** Null when no chat has token data. */
  totals: TokenCounts | null;
  topSessions: SessionTokens[];
  projects: ProjectTokens[];
};

const TOP = 5;

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;

const empty = (): TokenCounts => ({
  input: 0,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
  total: 0,
});

function add(into: TokenCounts, from: TokenCounts): void {
  into.input += from.input;
  into.cacheRead += from.cacheRead;
  into.cacheWrite += from.cacheWrite;
  into.output += from.output;
  into.total += from.total;
}

/** A chat's summed turn tokens, or null when no turn reported any. */
export function sessionTokens(
  blocks: TokenSessionInput["blocks"],
): TokenCounts | null {
  const sum = empty();
  let reported = false;
  for (const block of blocks) {
    const metrics = block.turnMetrics;
    if (!metrics || typeof metrics !== "object") continue;
    const rec = metrics as Record<string, unknown>;
    const input = count(rec.inputTokens);
    const cacheRead = count(rec.cacheReadTokens);
    const cacheWrite = count(rec.cacheWriteTokens);
    const output = count(rec.outputTokens);
    if (
      input == null &&
      cacheRead == null &&
      cacheWrite == null &&
      output == null
    )
      continue;
    reported = true;
    sum.input += input ?? 0;
    sum.cacheRead += cacheRead ?? 0;
    sum.cacheWrite += cacheWrite ?? 0;
    sum.output += output ?? 0;
  }
  if (!reported) return null;
  sum.total = sum.input + sum.cacheRead + sum.cacheWrite + sum.output;
  return sum;
}

/** The folder name of a project path; "No project" for the home fallback. */
export function projectName(cwd: string): string {
  const trimmed = cwd.trim().replace(/[\\/]+$/, "");
  if (!trimmed || trimmed === "~") return "No project";
  return trimmed.split(/[\\/]/).pop() || trimmed;
}

export function summarizeTokenUsage(
  sessions: readonly TokenSessionInput[],
): TokenUsageSummary {
  const tracked: SessionTokens[] = [];
  const totals = empty();
  const projects = new Map<string, ProjectTokens>();
  for (const session of sessions) {
    const tokens = sessionTokens(session.blocks);
    if (!tokens) continue;
    const project = projectName(session.cwd);
    tracked.push({
      id: session.id,
      title: session.title.trim() || "Untitled chat",
      project,
      model: session.model.trim(),
      tokens,
    });
    add(totals, tokens);
    const entry = projects.get(project) ?? { project, total: 0, sessions: 0 };
    entry.total += tokens.total;
    entry.sessions += 1;
    projects.set(project, entry);
  }
  return {
    tracked: tracked.length,
    untracked: sessions.length - tracked.length,
    totals: tracked.length ? totals : null,
    topSessions: tracked
      .sort((a, b) => b.tokens.total - a.tokens.total)
      .slice(0, TOP),
    projects: [...projects.values()].sort((a, b) => b.total - a.total),
  };
}

/** 950 → "950", 12_300 → "12.3K", 4_560_000 → "4.6M". */
export function formatTokens(value: number): string {
  if (value < 1_000) return String(Math.round(value));
  if (value < 1_000_000)
    return `${(value / 1_000).toFixed(value < 10_000 ? 1 : 0)}K`;
  if (value < 1_000_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  return `${(value / 1_000_000_000).toFixed(1)}B`;
}
