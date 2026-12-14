import { invoke } from "@tauri-apps/api/core";
import type { Session } from "../../sessions/model/session";

/**
 * The chat a hidden run's card was relayed to (its Irgat's) and answered
 * with a value saved for that chat, not for the whole Vault.
 */
export function relayedSecretChat(
  sessions: readonly Session[],
  runId: string,
): string | undefined {
  return sessions.find(
    (session) =>
      session.id !== runId &&
      session.blocks.some(
        (block) =>
          block.secretRequest?.sessionId === runId &&
          block.secretRequest.state === "saved" &&
          !block.secretRequest.persistent,
      ),
  )?.id;
}

/**
 * Before a hidden run is deleted (which ends the values bound to it): moves
 * what the user saved on its relayed cards to the chat they answered in.
 */
export async function keepRelayedSecrets(
  sessions: readonly Session[],
  runId: string,
): Promise<void> {
  const chatId = relayedSecretChat(sessions, runId);
  if (chatId)
    await invoke("secrets_keep_for_chat", { runId, chatId }).catch(() => undefined);
}

/**
 * A stopped or timed-out run's Vault cards still waiting on the user:
 * withdrawn (declined / denied), so nobody answers for a run that is gone.
 * Returns the sessions that changed.
 */
export function withdrawRunSecretCards(
  sessions: readonly Session[],
  runId: string,
): Session[] {
  const changed: Session[] = [];
  for (const session of sessions) {
    let touched = false;
    const blocks = session.blocks.map((block) => {
      if (block.secretRequest?.sessionId === runId && block.secretRequest.state === "pending") {
        touched = true;
        return { ...block, secretRequest: { ...block.secretRequest, state: "declined" as const } };
      }
      if (block.secretApproval?.sessionId === runId && block.secretApproval.state === "pending") {
        touched = true;
        return { ...block, secretApproval: { ...block.secretApproval, state: "deny" as const } };
      }
      return block;
    });
    if (touched) changed.push({ ...session, blocks });
  }
  return changed;
}
