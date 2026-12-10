import { contextRatio, formatTokens, type ContextUsage } from "./contextUsage";

/** Past this many tokens every new turn re-sends a large prompt. */
export const HIGH_CONTEXT_TOKENS = 100_000;
/** Or past this share of the model's window, whichever comes first. */
export const HIGH_CONTEXT_RATIO = 0.6;

/** True when the chat is big enough that a fresh one would save quota. */
export function isHighContext(usage: ContextUsage | undefined): boolean {
  if (!usage || !Number.isFinite(usage.used) || usage.used <= 0) return false;
  if (usage.used >= HIGH_CONTEXT_TOKENS) return true;
  const ratio = contextRatio(usage);
  return ratio !== null && ratio >= HIGH_CONTEXT_RATIO;
}

/** "Long chat (~124K tokens) — continuing here uses more quota". */
export function highContextMessage(usage: ContextUsage): string {
  return `Long chat (~${formatTokens(usage.used)} tokens) — continuing here uses more quota`;
}

/** Text to paste into a new chat so it picks up where this one left off. */
export function freshChatPrompt(recap: string): string {
  const body = recap.trim();
  const lead =
    "Continue the work from an earlier chat. Here is a short summary of it:";
  return body ? `${lead}\n\n${body}` : lead;
}

// shortcut: dismissals live for this app run only; persist if users ask for it.
const dismissed = new Set<string>();

export function dismissContextNudge(sessionId: string): void {
  dismissed.add(sessionId);
}

export function isContextNudgeDismissed(sessionId: string): boolean {
  return dismissed.has(sessionId);
}

/** Show only on an idle, oversized chat the user has not waved away. */
export function shouldShowContextNudge(input: {
  sessionId: string;
  usage: ContextUsage | undefined;
  busy: boolean;
}): boolean {
  return (
    !input.busy &&
    isHighContext(input.usage) &&
    !isContextNudgeDismissed(input.sessionId)
  );
}

/** Test hook: forget every dismissal. */
export function resetContextNudgeDismissals(): void {
  dismissed.clear();
}
