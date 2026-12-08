import { INTERRUPT_MESSAGE } from "./inFlight";
import type { Block, Session } from "./session";

/**
 * Claude Code chats run in a process that outlives the app (see kept.rs in
 * the desktop): a restart, an update's included, does not stop their turn,
 * and the next app takes it over. Orchestration runs are left out: their
 * coordination lives in this window and pauses on a restart anyway.
 */
let orchestrated: (sessionId: string) => boolean = () => false;

/** The app tells this model which chats belong to an orchestration run. */
export function setOrchestratedCheck(check: (sessionId: string) => boolean) {
  orchestrated = check;
}

/** Only Unix desktops keep processes past the app; Windows does not. */
function keepsProcesses(): boolean {
  return (
    typeof navigator === "undefined" || !/Windows/i.test(navigator.userAgent)
  );
}

/** True when this chat's turn would go on working through a restart. */
export function survivesRestart(session: Session): boolean {
  return (
    keepsProcesses() &&
    session.harness === "claude" &&
    session.ephemeral !== true &&
    !session.inboxAsk &&
    !session.orchestrationLeadId &&
    !session.worktreeRemoved &&
    !orchestrated(session.id)
  );
}

/**
 * Ready a chat whose turn kept running while the app was away to be taken
 * over: the quit note goes, and so does what the agent had produced this
 * turn, because its output is read again from where the turn began. The
 * user's own messages stay.
 */
export function prepareTakeover(session: Session): Session {
  let blocks = session.blocks;
  const last = blocks[blocks.length - 1];
  if (last?.role === "system" && last.text === INTERRUPT_MESSAGE)
    blocks = blocks.slice(0, -1);
  const start = turnStart(blocks);
  if (start < 0) return { ...session, blocks, busy: true };
  const kept: Block[] = [
    ...blocks.slice(0, start + 1),
    ...blocks.slice(start + 1).filter((block) => block.role === "user"),
  ];
  return { ...session, blocks: kept, busy: true, turnReady: true };
}

/** The user message that started the latest turn, not one sent into it. */
function turnStart(blocks: Block[]): number {
  let fallback = -1;
  for (let index = blocks.length - 1; index >= 0; index--) {
    const block = blocks[index];
    if (block.role !== "user" || block.draft) continue;
    if (fallback < 0) fallback = index;
    if (block.sentAt === undefined) return index;
  }
  return fallback;
}
