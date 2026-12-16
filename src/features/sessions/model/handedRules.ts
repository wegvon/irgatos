import { forgetAdhdHanded } from "../../adhd/model/adhdMode";
import { forgetGoalContext } from "../../goals/model/goalContext";
import { forgetAgentContext } from "../../irgats/model/irgatFiles";
import { forgetPonytailHanded } from "../../ponytail/model/ponytailMode";
import { COMPACTED_STATUS_KEY } from "../../../integrations/harness/core/types";
import type { Session } from "./session";
import { forgetStandingPrompt } from "./standingPrompt";

const SEEN_KEY = "irgat.handedRules.compactionSeen";

function readSeen(): Record<string, string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "{}") as unknown;
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Context handed once per provider conversation (ADHD, Ponytail, the
 * standing prompt, goal criteria, an Irgat's soul and memory) may not
 * survive a compaction. When the transcript shows a
 * compaction this chat has not answered yet, drop their receipts so this
 * turn hands them again. A new hand-once context adds its forget call here.
 */
export function rehandRulesAfterCompaction(
  session: Pick<Session, "id" | "blocks">,
) {
  let markerId: string | undefined;
  for (let at = session.blocks.length - 1; at >= 0 && !markerId; at -= 1)
    if (session.blocks[at].statusKey === COMPACTED_STATUS_KEY)
      markerId = session.blocks[at].id;
  if (!markerId) return;
  const seen = readSeen();
  if (seen[session.id] === markerId) return;
  forgetAdhdHanded(session.id);
  forgetPonytailHanded(session.id);
  forgetStandingPrompt(session.id);
  forgetGoalContext(session.id);
  forgetAgentContext(session.id);
  try {
    localStorage.setItem(
      SEEN_KEY,
      JSON.stringify({ ...seen, [session.id]: markerId }),
    );
  } catch {
    // private mode / quota: the rules go over again next turn, which is harmless
  }
}

/** Drop a deleted chat's compaction marker. */
export function forgetCompactionSeen(sessionId: string) {
  const seen = readSeen();
  if (!(sessionId in seen)) return;
  delete seen[sessionId];
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(seen));
  } catch {
    // A deleted chat id is never reused.
  }
}
