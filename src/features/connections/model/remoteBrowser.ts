import { invoke } from "@tauri-apps/api/core";
import { remoteRequest } from "./connections";

/** A host's `browser` event: one action an agent in this chat asked for. */
type BrowserBridgeRequest = { id: string; action: string; input: Record<string, unknown> };

const isRequest = (value: unknown): value is BrowserBridgeRequest => {
  if (!value || typeof value !== "object") return false;
  const { id, action, input } = value as Record<string, unknown>;
  return (
    typeof id === "string" &&
    typeof action === "string" &&
    action.startsWith("browser.") &&
    !!input &&
    typeof input === "object" &&
    !Array.isArray(input)
  );
};

/**
 * Runs a remote agent's Browser request on this Mac. The native side checks
 * the action against the Browser's own list, runs it in this chat's window
 * and answers the host; a failure here only costs that one request, which
 * the host times out.
 */
export async function runRemoteBrowserRequest(
  machineId: string,
  sessionId: string | undefined,
  data: unknown,
): Promise<void> {
  if (!sessionId || !isRequest(data)) return;
  try {
    await invoke("remote_browser_run", {
      machineId,
      sessionId,
      requestId: data.id,
      action: data.action,
      input: data.input,
    });
  } catch (reason) {
    console.warn("Remote browser request failed:", reason);
  }
}

/** The agent's how-to for the Mac's Browser; undefined on hosts without the bridge. */
export async function browserInstructions(
  machineId: string,
  hostSessionId: string,
): Promise<string | undefined> {
  try {
    const { text } = await remoteRequest<{ text: string }>(machineId, "browser.instructions", {
      sessionId: hostSessionId,
    });
    return text;
  } catch {
    return undefined;
  }
}
