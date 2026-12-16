import { HANDED_KEY as ADHD_HANDED_KEY } from "../../adhd/model/adhdMode";
import { HANDED_KEY as PONYTAIL_HANDED_KEY } from "../../ponytail/model/ponytailMode";
import { HANDED_KEY as STANDING_HANDED_KEY } from "./standingPrompt";

const KEYS = [ADHD_HANDED_KEY, PONYTAIL_HANDED_KEY, STANDING_HANDED_KEY];

/**
 * Rules handed once per provider conversation (ADHD, Ponytail, the standing
 * prompt) may not survive a compaction: drop their receipts so the next turn
 * hands them again.
 */
export function forgetHandedRules(providerSessionId: string) {
  for (const key of KEYS) {
    try {
      const handed = JSON.parse(localStorage.getItem(key) ?? "{}") as Record<
        string,
        { provider?: string } | null
      >;
      const kept = Object.entries(handed).filter(
        ([, receipt]) => receipt?.provider !== providerSessionId,
      );
      if (kept.length !== Object.keys(handed).length)
        localStorage.setItem(key, JSON.stringify(Object.fromEntries(kept)));
    } catch {
      // unreadable receipts: the planner already treats them as none
    }
  }
}
