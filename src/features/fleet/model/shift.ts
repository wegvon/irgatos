import type { Block, Session } from "../../sessions/model/session";
import { toolCategory } from "../../sessions/model/transcriptActivity";

/**
 * "While you were away": what every agent did in a stretch of time, read
 * from the turns the app already keeps. A turn is one user (or app) message
 * and the work it started; it carries when it began, how long it ran, whether
 * the agent had to stop and ask, whether it ended in an error, what it cost
 * and which tools it reached for. Nothing here is estimated by a model.
 */

export type ShiftTurn = {
  sessionId: string;
  start: number;
  end: number;
  /** Still running now. */
  running: boolean;
  /** Approvals and questions the agent stopped for in this turn. */
  asked: number;
  /** The turn ended on an error notice. */
  failed: boolean;
  costUsd?: number;
  tools: ToolUse[];
};

export type ToolUse = { tool: string; failed: boolean };

const QUESTION_TOOL = /\b(?:AskUserQuestion|ask_question|request_user_input|askUserQuestion)\b/;
const FAILED = new Set(["failed", "error"]);
/** A turn with no reported duration that is not running: drawn this long. */
const BLIP_MS = 60_000;

/** Written by the user, not by the app, another Irgat or a habit. */
export function isUserWritten(block: Block): boolean {
  return (
    block.role === "user" &&
    !block.draft &&
    !block.internal &&
    !block.fromIrgat &&
    !block.irgatHabit &&
    !block.irgatSessionCompletion
  );
}

/** "Gmail", "Irgatos app: kanban", "Commands", "File edits"… */
export function toolName(block: Block): string | null {
  const tool = block.tool;
  if (!tool || block.role !== "tool") return null;
  const raw = (tool.title || block.text || "").trim();
  if (QUESTION_TOOL.test(raw) || block.taskList) return null;
  const mcp = /^mcp__(.+?)__/.exec(raw);
  if (mcp) return serverLabel(mcp[1]);
  const codexMcp = /^([A-Za-z][\w.-]*):[\w.-]+$/.exec(raw);
  if (codexMcp && tool.kind !== "execute") return serverLabel(codexMcp[1]);
  const command = `${tool.detail ?? ""} ${raw}`;
  const app = /(?:^|[\s;&|(])app\s+([a-z][\w-]*)[.\s]/.exec(command);
  if (app) return `Irgatos app: ${app[1]}`;
  if (/\b(?:WebFetch|WebSearch|web_search|web_fetch)\b/i.test(raw) || tool.kind === "fetch") return "Web";
  switch (toolCategory(block)) {
    case "agent":
      return "Sub-agents";
    case "edit":
      return "File edits";
    case "research":
      return "Reading & search";
    case "run":
      return "Commands";
    default:
      return raw ? raw.split(/[\s(:]/)[0] || "Other" : "Other";
  }
}

function serverLabel(server: string): string {
  const name = server.replace(/^claude_ai_/i, "").replace(/[_-]+/g, " ").trim();
  return name ? name[0].toUpperCase() + name.slice(1) : "MCP";
}

/** Every turn of a session, oldest first. */
export function sessionTurns(session: Session, now: number): ShiftTurn[] {
  const turns: ShiftTurn[] = [];
  let current: ShiftTurn | undefined;
  for (const block of session.blocks) {
    if (block.role === "user" && !block.draft && block.startedAt != null) {
      current = {
        sessionId: session.id,
        start: block.startedAt,
        end: block.durationMs != null ? block.startedAt + block.durationMs : block.startedAt,
        running: false,
        asked: 0,
        failed: false,
        ...(block.turnMetrics?.costUsd != null ? { costUsd: block.turnMetrics.costUsd } : {}),
        tools: [],
      };
      turns.push(current);
      continue;
    }
    if (!current) continue;
    if (block.approval) current.asked++;
    if (block.role === "tool" && QUESTION_TOOL.test(block.tool?.title || block.text || "")) current.asked++;
    if (block.notice === "error") current.failed = true;
    const name = toolName(block);
    if (name) {
      current.tools.push({ tool: name, failed: FAILED.has(block.tool?.status?.toLowerCase() ?? "") });
    }
  }
  const last = turns[turns.length - 1];
  if (last && session.busy) {
    last.running = true;
    last.end = Math.max(last.end, now);
  }
  for (const turn of turns) {
    if (!turn.running && turn.end <= turn.start) turn.end = turn.start + BLIP_MS;
  }
  return turns;
}

export type ShiftWaiting = {
  sessionId: string;
  /** When the app first saw it waiting, when known. */
  since?: number;
};

export type ShiftLane = {
  key: string;
  name: string;
  color?: string;
  /** The session to open from the lane: the one that ran last. */
  sessionId: string;
  turns: ShiftTurn[];
  waiting: ShiftWaiting[];
  running: boolean;
  failed: boolean;
  costUsd: number;
};

export type ShiftTool = {
  tool: string;
  calls: number;
  failed: number;
  /** Lanes that used it, most calls first. */
  by: string[];
};

export type Shift = {
  from: number;
  to: number;
  turns: number;
  /** Turns that ran start to end without stopping for the user. */
  onOwn: number;
  failed: number;
  waiting: number;
  /** Oldest known moment something started waiting. */
  oldestWaitingSince?: number;
  /** Null when no provider reported a cost. */
  costUsd: number | null;
  lanes: ShiftLane[];
  tools: ShiftTool[];
};

export type LaneOf = (session: Session) => { key: string; name: string; color?: string };

/**
 * Turns that touch [from, to], grouped into one lane per Irgat (or per chat
 * for chats without one). Lanes with something waiting come first, then the
 * busiest.
 */
export function buildShift(
  sessions: readonly Session[],
  options: { from: number; to: number; laneOf: LaneOf; waiting: readonly ShiftWaiting[] },
): Shift {
  const { from, to, laneOf } = options;
  const lanes = new Map<string, ShiftLane & { lastAt: number }>();
  const lane = (session: Session) => {
    const id = laneOf(session);
    let entry = lanes.get(id.key);
    if (!entry) {
      entry = {
        ...id,
        sessionId: session.id,
        turns: [],
        waiting: [],
        running: false,
        failed: false,
        costUsd: 0,
        lastAt: -Infinity,
      };
      lanes.set(id.key, entry);
    }
    return entry;
  };
  let costSeen = false;
  for (const session of sessions) {
    const turns = sessionTurns(session, to).filter((turn) => turn.end >= from && turn.start <= to);
    const waiting = options.waiting.filter((entry) => entry.sessionId === session.id);
    if (!turns.length && !waiting.length) continue;
    const entry = lane(session);
    entry.turns.push(...turns);
    entry.waiting.push(...waiting);
    for (const turn of turns) {
      if (turn.running) entry.running = true;
      if (turn.costUsd != null) {
        entry.costUsd += turn.costUsd;
        costSeen = true;
      }
      if (turn.end > entry.lastAt) {
        entry.lastAt = turn.end;
        entry.sessionId = session.id;
      }
    }
    if (waiting.length && entry.lastAt === -Infinity) entry.sessionId = session.id;
  }
  const all = [...lanes.values()];
  for (const entry of all) {
    entry.turns.sort((a, b) => a.start - b.start);
    const last = entry.turns[entry.turns.length - 1];
    entry.failed = Boolean(last?.failed && !entry.running);
  }
  all.sort(
    (a, b) =>
      Number(b.waiting.length > 0) - Number(a.waiting.length > 0) ||
      Number(b.failed) - Number(a.failed) ||
      b.turns.length - a.turns.length ||
      a.name.localeCompare(b.name),
  );
  const turns = all.flatMap((entry) => entry.turns);
  const tools = new Map<string, { calls: number; failed: number; by: Map<string, number> }>();
  for (const entry of all) {
    for (const turn of entry.turns) {
      for (const use of turn.tools) {
        let tool = tools.get(use.tool);
        if (!tool) {
          tool = { calls: 0, failed: 0, by: new Map() };
          tools.set(use.tool, tool);
        }
        tool.calls++;
        if (use.failed) tool.failed++;
        tool.by.set(entry.name, (tool.by.get(entry.name) ?? 0) + 1);
      }
    }
  }
  const waitingSince = options.waiting
    .map((entry) => entry.since)
    .filter((since): since is number => since != null);
  return {
    from,
    to,
    turns: turns.length,
    onOwn: turns.filter((turn) => !turn.asked && !turn.failed && !turn.running).length,
    failed: turns.filter((turn) => turn.failed).length,
    waiting: options.waiting.length,
    ...(waitingSince.length ? { oldestWaitingSince: Math.min(...waitingSince) } : {}),
    costUsd: costSeen ? all.reduce((sum, entry) => sum + entry.costUsd, 0) : null,
    lanes: all.map(({ lastAt: _lastAt, ...entry }) => entry),
    tools: [...tools.entries()]
      .map(([tool, entry]) => ({
        tool,
        calls: entry.calls,
        failed: entry.failed,
        by: [...entry.by.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name),
      }))
      .sort((a, b) => b.failed - a.failed || b.calls - a.calls || a.tool.localeCompare(b.tool)),
  };
}

/** When the user last wrote anywhere: where "since you left" starts. */
export function lastUserMessageAt(sessions: readonly Session[]): number | null {
  let latest: number | null = null;
  for (const session of sessions) {
    for (let index = session.blocks.length - 1; index >= 0; index--) {
      const block = session.blocks[index];
      if (!isUserWritten(block)) continue;
      const at = block.sentAt ?? block.startedAt;
      if (at != null) {
        if (latest == null || at > latest) latest = at;
        break;
      }
    }
  }
  return latest;
}

const SEEN_KEY = "irgatos.fleet.waitingSeen.v1";

/**
 * When each waiting request was first seen, kept so "waiting since" survives
 * a restart. Requests that no longer wait are dropped.
 */
export function noteWaiting(keys: readonly string[], now: number): Record<string, number> {
  let seen: Record<string, number> = {};
  try {
    const raw = localStorage.getItem(SEEN_KEY);
    if (raw) seen = JSON.parse(raw) as Record<string, number>;
  } catch {
    seen = {};
  }
  const next: Record<string, number> = {};
  for (const key of keys) next[key] = typeof seen[key] === "number" ? seen[key] : now;
  const changed =
    keys.length !== Object.keys(seen).length || keys.some((key) => seen[key] !== next[key]);
  if (changed) {
    try {
      localStorage.setItem(SEEN_KEY, JSON.stringify(next));
    } catch {
      // Storage full or unavailable: the times stay for this render only.
    }
  }
  return next;
}

/** "4h 03m", "12m". */
export function spanText(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}
