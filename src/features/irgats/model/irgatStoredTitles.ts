/**
 * Irgat child chats load into `sessions` only when opened. This keeps their
 * saved titles (and when they last moved) so every surface — the rail, the
 * phone, chat numbering, sibling threads — can name chats not loaded yet.
 */
export type StoredIrgatSessionMeta = { title: string; updatedAt?: number };

type StoredEntry = { id: string; title: string; updatedAt?: number };

const stored = new Map<string, StoredIrgatSessionMeta>();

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

/** Replaces the whole snapshot; returns `id -> title` for React state. */
export function replaceIrgatStoredSessions(
  entries: Iterable<StoredEntry>,
): ReadonlyMap<string, string> {
  stored.clear();
  rememberIrgatStoredSessions(entries);
  return new Map([...stored].map(([id, meta]) => [id, meta.title]));
}

export function forgetIrgatStoredSession(sessionId: string): void {
  stored.delete(sessionId);
}

export function storedIrgatSessionTitle(sessionId: string): string | undefined {
  return stored.get(sessionId)?.title;
}

export function storedIrgatSessionMeta(sessionId: string): StoredIrgatSessionMeta | undefined {
  return stored.get(sessionId);
}

export function clearIrgatStoredTitlesForTest(): void {
  stored.clear();
}
