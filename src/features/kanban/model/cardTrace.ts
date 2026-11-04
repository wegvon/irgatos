import {
  sessionAgent,
  sessionParents,
  subagentsOf,
  type Agent,
} from "../../agent-tree/model/agentTree";
import type { IrgatSender, Session } from "../../sessions/model/session";

/**
 * A card's work from start to end, as one story: who asked for it, the agent
 * on the card, and what that agent handed on. It is read off the sessions'
 * own records (who launched whom, which Irgat asked), so it needs nothing
 * kept beside them.
 */
export type TraceStep = Pick<
  Agent,
  | "id"
  | "name"
  | "role"
  | "task"
  | "status"
  | "startedAt"
  | "workedMs"
  | "activeSince"
  | "costUsd"
  | "tokens"
  | "error"
> & {
  /** The chat it opens, when it has one loaded. */
  sessionId?: string;
  /** 0 for the first step; each hand-off one deeper. */
  depth: number;
  /** The card's own session. */
  focus: boolean;
  /** Reached by a message to a Irgat rather than a launch. */
  asked?: boolean;
};

export type CardTraceOptions = {
  irgatName?: (sessionId: string) => string | undefined;
  /** The main chat of a Irgat, by its id, for the one that asked. */
  irgatSession?: (irgatId: string) => string | undefined;
  now?: number;
  /** Hand-offs below the card's session to follow. */
  maxDepth?: number;
};

/** More than this many steps below the card are summed up, not listed. */
export const TRACE_MAX_STEPS = 24;

function step(
  agent: Agent,
  depth: number,
  focus: boolean,
  extra: Partial<TraceStep> = {},
): TraceStep {
  return {
    id: agent.id,
    name: agent.name,
    role: agent.role,
    task: agent.task,
    status: agent.status,
    ...(agent.startedAt ? { startedAt: agent.startedAt } : {}),
    ...(agent.workedMs !== undefined ? { workedMs: agent.workedMs } : {}),
    ...(agent.activeSince ? { activeSince: agent.activeSince } : {}),
    ...(agent.costUsd !== undefined ? { costUsd: agent.costUsd } : {}),
    ...(agent.tokens ? { tokens: agent.tokens } : {}),
    ...(agent.error ? { error: agent.error } : {}),
    ...(agent.sessionId ? { sessionId: agent.sessionId } : {}),
    depth,
    focus,
    ...extra,
  };
}

/** The Irgat that messaged `parent` into launching `child`, if one did. */
function askedBy(parent: Session, child: string): IrgatSender | undefined {
  // Launches are kept on the turn that made them, which may be the message.
  return parent.blocks.find((block) =>
    block.irgatSpawnedSessions?.some((spawned) => spawned.sessionId === child),
  )?.fromIrgat;
}

/**
 * The steps of the work behind a card's session, top first. Empty when that
 * session is not loaded.
 */
export function cardTrace(
  sessionId: string,
  sessions: readonly Session[],
  options: CardTraceOptions = {},
): TraceStep[] {
  const byId = new Map<string, Session>();
  for (const session of sessions) if (!byId.has(session.id)) byId.set(session.id, session);
  const focus = byId.get(sessionId);
  if (!focus) return [];
  const all = [...byId.values()];
  const parents = sessionParents(all);
  const agentOptions = { irgatName: options.irgatName, now: options.now };

  // Up: who started it, and who started that.
  const chain: Session[] = [];
  const seen = new Set([sessionId]);
  for (let at = parents.get(sessionId); at && !seen.has(at); at = parents.get(at)) {
    seen.add(at);
    const session = byId.get(at);
    if (!session) break;
    chain.unshift(session);
  }
  const steps: TraceStep[] = [];
  // Above the top: the Irgat that asked it, when it was asked by message.
  const top = chain[0] ?? focus;
  const below = chain[1]?.id ?? (chain.length ? sessionId : undefined);
  const sender = below ? askedBy(top, below) : undefined;
  if (sender) {
    const senderSession = options.irgatSession?.(sender.id);
    const loaded = senderSession ? byId.get(senderSession) : undefined;
    steps.push(
      loaded
        ? step(sessionAgent(loaded, agentOptions), 0, false)
        : {
            id: `irgat:${sender.id}`,
            name: sender.name,
            role: "irgat",
            task: "Asked for this",
            status: "done",
            depth: 0,
            focus: false,
          },
    );
  }
  for (const session of chain)
    steps.push(
      step(sessionAgent(session, agentOptions), steps.length, false, {
        ...(steps.length === 1 && sender ? { asked: true } : {}),
      }),
    );
  const focusDepth = steps.length;
  steps.push(
    step(sessionAgent(focus, agentOptions), focusDepth, true, {
      ...(focusDepth === 1 && sender ? { asked: true } : {}),
    }),
  );

  // Down: what it handed on, oldest first, a few levels deep.
  const children = new Map<string, Session[]>();
  for (const [child, parent] of parents) {
    const session = byId.get(child);
    if (!session) continue;
    children.set(parent, [...(children.get(parent) ?? []), session]);
  }
  const maxDepth = options.maxDepth ?? 3;
  let listed = 0;
  let hidden = 0;
  const visit = (session: Session, depth: number) => {
    const kids = (children.get(session.id) ?? [])
      .map((child) => ({ child, agent: sessionAgent(child, agentOptions) }))
      .sort((a, b) => (a.agent.startedAt ?? 0) - (b.agent.startedAt ?? 0));
    const subagents = depth === focusDepth + 1 ? subagentsOf(session, agentOptions) : [];
    for (const agent of subagents) {
      if (listed >= TRACE_MAX_STEPS) hidden += 1;
      else {
        listed += 1;
        steps.push(step(agent, depth, false));
      }
    }
    for (const { child, agent } of kids) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      if (listed >= TRACE_MAX_STEPS) {
        hidden += 1;
        continue;
      }
      listed += 1;
      steps.push(step(agent, depth, false));
      if (depth - focusDepth < maxDepth) visit(child, depth + 1);
    }
  };
  visit(focus, focusDepth + 1);
  if (hidden)
    steps.push({
      id: `${sessionId}:more`,
      name: `${hidden} more`,
      role: "session",
      task: "Further steps not shown",
      status: "done",
      depth: focusDepth + 1,
      focus: false,
    });
  return steps;
}

/** The whole card's work time and spend, adding up every step. */
export function traceTotals(
  steps: readonly TraceStep[],
  now: number,
): { workedMs: number; costUsd?: number } {
  let workedMs = 0;
  let costUsd: number | undefined;
  for (const entry of steps) {
    workedMs += (entry.workedMs ?? 0) + (entry.activeSince ? Math.max(0, now - entry.activeSince) : 0);
    if (entry.costUsd !== undefined) costUsd = (costUsd ?? 0) + entry.costUsd;
  }
  return { workedMs, ...(costUsd !== undefined ? { costUsd } : {}) };
}
