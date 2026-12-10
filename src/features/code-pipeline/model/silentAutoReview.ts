/**
 * Auto Review reviewer sessions that run headless: kept off the sidebar, not
 * re-rendered or persisted while streaming off screen, and archived when done.
 * Standalone so low-level modules can ask without importing the pipeline.
 */
const silentIds = new Set<string>();

export function markSilentAutoReview(sessionId: string) {
  silentIds.add(sessionId);
}

export function unmarkSilentAutoReview(sessionId: string) {
  silentIds.delete(sessionId);
}

export function isSilentAutoReview(sessionId: string): boolean {
  return silentIds.has(sessionId);
}

/** Titles Auto Review gives its reviewer chats. */
export const AUTO_REVIEW_TITLE = /^Auto Review #\d+:/;

/**
 * Reviewer chats left in the sidebar by older builds: unarchived Auto Review
 * rows not loaded in this window (so neither running nor open). Archived only.
 */
export function idleAutoReviewIds(
  rows: readonly { id: string; title: string; archived?: boolean }[],
  isLive: (sessionId: string) => boolean,
): string[] {
  return rows
    .filter(
      (row) =>
        !row.archived &&
        AUTO_REVIEW_TITLE.test(row.title) &&
        !isSilentAutoReview(row.id) &&
        !isLive(row.id),
    )
    .map((row) => row.id);
}
