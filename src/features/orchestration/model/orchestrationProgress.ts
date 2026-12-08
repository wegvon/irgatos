import type { Block, Session } from "../../sessions/model/session";

/** What a worker is doing right now, for a lead deciding whether to steer it. */
export type WorkerProgress = {
  /** Seconds since this turn began, when the session recorded its start. */
  runningSeconds?: number;
  /** The latest steps of this turn, oldest first: one short line each. */
  steps: string[];
  /** The end of what the agent last wrote in this turn. */
  saying?: string;
};

const STEPS = 8;
const STEP_LENGTH = 200;
const SAYING_LENGTH = 1500;

const oneLine = (text: string, max: number) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

function step(block: Block): string | undefined {
  const tool = block.tool;
  if (!tool) return undefined;
  // The agent's own account says why; the title and detail say what.
  const what = [tool.title, tool.detail]
    .filter((part) => part?.trim())
    .join(": ");
  const line = [tool.intent, what].filter((part) => part?.trim()).join(" — ");
  if (!line) return undefined;
  const failed = tool.status === "failed" || tool.status === "error";
  return oneLine(failed ? `${line} (failed)` : line, STEP_LENGTH);
}

/**
 * The current turn of a worker, cut down to what a lead can read in one call.
 * Only this turn counts: earlier turns already reached the lead as results.
 */
export function workerProgress(
  session: Session | undefined,
  now = Date.now(),
): WorkerProgress | undefined {
  if (!session) return undefined;
  const blocks = session.blocks;
  let start = blocks.length;
  while (start > 0 && blocks[start - 1].role !== "user") start--;
  const startedAt = start > 0 ? blocks[start - 1].startedAt : undefined;
  const turn = blocks.slice(start);
  const steps = turn.flatMap((block) => step(block) ?? []).slice(-STEPS);
  const said = turn
    .filter((block) => block.role === "assistant" && block.text.trim())
    .pop()
    ?.text.trim();
  if (!steps.length && !said && startedAt === undefined) return undefined;
  return {
    runningSeconds:
      startedAt === undefined
        ? undefined
        : Math.max(0, Math.round((now - startedAt) / 1000)),
    steps,
    saying:
      said && said.length > SAYING_LENGTH
        ? `…${said.slice(-SAYING_LENGTH)}`
        : said,
  };
}
