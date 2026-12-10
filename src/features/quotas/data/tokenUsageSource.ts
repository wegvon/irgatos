import { invoke } from "@tauri-apps/api/core";
import { listRecentSessions } from "../../sessions/data/sessionStore";
import type { TokenSessionInput } from "../model/tokenUsageSummary";

/** How many of the newest chats the token card reads. */
export const TOKEN_USAGE_CHATS = 40;

type StoredSession = Pick<TokenSessionInput, "blocks"> | null;

/**
 * The newest chats with their stored turns. Reads the rows directly rather
 * than through `getSession`, which repairs and rewrites sessions as it loads.
 * shortcut: Irgat chats keep their turns in a paged transcript and so show
 * as having no token data; read those pages if Irgat usage matters here.
 */
export async function loadTokenUsageSessions(
  limit = TOKEN_USAGE_CHATS,
): Promise<TokenSessionInput[]> {
  const summaries = await listRecentSessions(limit);
  const rows = await Promise.allSettled(
    summaries.map((summary) =>
      invoke<StoredSession>("session_get", { sessionId: summary.id }),
    ),
  );
  return summaries.map((summary, index) => {
    const row = rows[index];
    const base = {
      id: summary.id,
      title: summary.title,
      cwd: summary.cwd,
      model: summary.model,
    };
    if (row.status === "rejected")
      return { ...base, blocks: [], unreadable: true };
    // A missing row or one without turns simply has no token data.
    const blocks = Array.isArray(row.value?.blocks) ? row.value.blocks : [];
    return { ...base, blocks };
  });
}
