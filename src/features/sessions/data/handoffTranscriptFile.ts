import { invoke } from "@tauri-apps/api/core";
import { REMOTE_PATH_PREFIX } from "../../../shared/lib/remotePaths";
import {
  hasHandoffTranscript,
  renderHandoffTranscript,
  handoffTranscriptReadRules,
} from "../model/handoffTranscript";
import type { HarnessId, Session } from "../model/session";

/**
 * Writes the earlier conversation to the app's temp folder for the agent a
 * chat is handed to. One file per chat (a later handoff replaces it); the
 * folder is cleared when Irgatos starts and quits, and day-old files go
 * sooner. The writer scrubs saved vault values and known secret formats on
 * top of the redaction the renderer already did.
 */

let transcriptDir: string | undefined;

/** Folder the transcripts are in, once one has been written this run. */
export function handoffTranscriptDir(): string | undefined {
  return transcriptDir;
}

/** Claude Code permission rules for that folder; empty until there is one. */
export function handoffTranscriptAllowRules(): string[] {
  return transcriptDir ? handoffTranscriptReadRules(transcriptDir) : [];
}

/**
 * The file's path, or undefined when there is nothing to write, the chat runs
 * on another machine (which could not read a file on this one), or writing
 * failed. A handoff never waits on this or fails because of it.
 */
export async function saveHandoffTranscript(input: {
  session: Session;
  from: HarnessId;
  to: HarnessId;
  cwd?: string;
}): Promise<string | undefined> {
  const { session } = input;
  const cwd = input.cwd ?? session.cwd;
  if (cwd.startsWith(REMOTE_PATH_PREFIX) || session.cwd.startsWith(REMOTE_PATH_PREFIX)) {
    return undefined;
  }
  if (!hasHandoffTranscript(session.blocks)) return undefined;
  try {
    const path = await invoke<string>("write_handoff_transcript", {
      sessionId: session.id,
      content: renderHandoffTranscript({
        session,
        from: input.from,
        to: input.to,
      }),
    });
    const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    if (slash > 0) transcriptDir = path.slice(0, slash);
    return path;
  } catch {
    return undefined;
  }
}

/**
 * Writes a document for agents to read (a plan for fresh-eyes reviewers) to
 * the same private temp folder, so Claude sessions get the same read rule.
 * One file per key; a later write replaces it. Undefined when writing failed.
 */
export async function saveAgentReadableFile(
  key: string,
  content: string,
): Promise<string | undefined> {
  try {
    const path = await invoke<string>("write_handoff_transcript", {
      sessionId: key,
      content,
    });
    const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    if (slash > 0) transcriptDir = path.slice(0, slash);
    return path;
  } catch {
    return undefined;
  }
}
