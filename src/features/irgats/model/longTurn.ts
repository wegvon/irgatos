import type { Session } from "../../sessions/model/session";

/**
 * A turn in an Irgat's chat that runs this long gets one note, steered into
 * it: say in a line what it is doing, and hand what is left to a session
 * instead of holding the chat. Irgats already delegate long work by rule;
 * this is the safety net for a turn that did not.
 */
export const LONG_TURN_MS = 4 * 60_000;

export const LONG_TURN_NOTE = `<long_turn>
You have been working on this for a few minutes while the user waits in this chat. Tell them in one short line what you are doing and roughly how long is left. If much is left, hand it to a session with app sessions.start (with the whole brief), say so, and end your turn so the chat is free; you will be told when it finishes.
</long_turn>`;

/** The user turn a busy Irgat chat has been on for too long, once per turn. */
export function longTurnToNudge(
  session: Pick<Session, "busy" | "turnReady" | "blocks">,
  nudged: ReadonlySet<string>,
  now = Date.now(),
): string | undefined {
  if (!session.busy || !session.turnReady) return undefined;
  for (let i = session.blocks.length - 1; i >= 0; i--) {
    const block = session.blocks[i];
    if (block.role !== "user") continue;
    if (block.internal && block.text.startsWith("<long_turn>")) return undefined;
    if (block.internal) continue;
    if (!block.startedAt || now - block.startedAt < LONG_TURN_MS) return undefined;
    return nudged.has(block.id) ? undefined : block.id;
  }
  return undefined;
}
