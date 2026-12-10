/**
 * Irgat child chats load into `sessions` only when opened. This keeps their
 * saved titles (and when they last moved) so every surface — the rail, the
 * phone, chat numbering, sibling threads — can name chats not loaded yet.
 */
export type StoredIrgatSessionMeta = { title: string; updatedAt?: number };

type StoredEntry = { id: string; title: string; updatedAt?: number };

const stored = new Map<string, StoredIrgatSessionMeta>();
// Ids already looked up with nothing found, so polls do not re-read disk.
const lookedUp = new Set<string>();

export function rememberIrgatStoredTitle(
  sessionId: string,
  title: string,
  updatedAt?: number,
): void {
  const trimmed = title.trim();
  if (!sessionId || !trimmed) return;
  const at = updatedAt ?? stored.get(sessionId)?.updatedAt;
  stored.set(sessionId, at === undefined ? { title: trimmed } : { title: trimmed, updatedAt: at });
}

export function rememberIrgatStoredSessions(entries: Iterable<StoredEntry>): void {
  for (const entry of entries) rememberIrgatStoredTitle(entry.id, entry.title, entry.updatedAt);
}

/**
 * The desktop's fresh snapshot, returned as `id -> title` for React state.
 * Merged, not cleared: other surfaces may know older chats; deletes go
 * through {@link forgetIrgatStoredSession}.
 */
export function replaceIrgatStoredSessions(
  entries: Iterable<StoredEntry>,
): ReadonlyMap<string, string> {
  const titles = new Map<string, string>();
  for (const entry of entries) {
    rememberIrgatStoredTitle(entry.id, entry.title, entry.updatedAt);
    const title = storedIrgatSessionTitle(entry.id);
    if (title) titles.set(entry.id, title);
  }
  return titles;
}

/** Whether this id needs a disk lookup: not known and not tried yet. */
export function irgatStoredTitleMissing(sessionId: string): boolean {
  return !stored.has(sessionId) && !lookedUp.has(sessionId);
}

export function markIrgatStoredLookupTried(sessionIds: Iterable<string>): void {
  for (const id of sessionIds) lookedUp.add(id);
}

export function forgetIrgatStoredSession(sessionId: string): void {
  stored.delete(sessionId);
  lookedUp.delete(sessionId);
}

export function storedIrgatSessionTitle(sessionId: string): string | undefined {
  return stored.get(sessionId)?.title;
}

export function storedIrgatSessionMeta(sessionId: string): StoredIrgatSessionMeta | undefined {
  return stored.get(sessionId);
}

export function clearIrgatStoredTitlesForTest(): void {
  stored.clear();
  lookedUp.clear();
}
