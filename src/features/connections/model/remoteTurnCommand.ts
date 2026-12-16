import { withStandingPrompt } from "../../sessions/model/standingPrompt";
import type { HostCommand, RemoteAttachment } from "./protocol";

/**
 * A remote chat's send (or `/compact`) command. `chatId` is this app's chat
 * id: per-chat ADHD/Ponytail choices are keyed by it, not by the host's id.
 */
export function remoteTurnCommand(
  chatId: string,
  hostSessionId: string,
  text: string,
  commandId: string = crypto.randomUUID(),
  attachments: RemoteAttachment[] = [],
  intent: "default" | "plan" | "build" = "default",
  draftBlockId?: string,
  planBlockId?: string,
): Extract<HostCommand, { type: "send" | "compact" }> {
  return text.trim().toLowerCase() === "/compact" &&
    !attachments.length &&
    !draftBlockId &&
    intent === "default"
    ? { type: "compact", commandId, sessionId: hostSessionId }
    : {
        type: "send",
        commandId,
        sessionId: hostSessionId,
        text,
        attachments,
        intent,
        ...(draftBlockId ? { draftBlockId } : {}),
        ...(planBlockId ? { planBlockId } : {}),
        // The host hands it over on the first turn, when it changes, and after a compaction.
        ...withStandingPrompt(chatId),
      };
}
