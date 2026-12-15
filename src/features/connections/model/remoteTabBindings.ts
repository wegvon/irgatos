/**
 * Small tab -> value maps (remote session per tab, pending worktree per tab)
 * that must keep working when localStorage is full. Memory is authoritative;
 * localStorage is the copy that survives a restart. When a save fails, the
 * entries changed since the last good save are kept and laid over whatever
 * storage holds, so a just-started remote chat never loses its host session.
 */

export const REMOTE_HISTORY_PREFIX = "irgat.remote-history.v2:";
/** Oldest tabs past this many are forgotten. */
export const TAB_BINDINGS_KEPT = 250;

/** Drops the cached remote session lists; they are refetched from the host. */
export function evictRemoteHistoryCache(): number {
  const keys: string[] = [];
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (key?.startsWith(REMOTE_HISTORY_PREFIX)) keys.push(key);
    }
    for (const key of keys) localStorage.removeItem(key);
  } catch {
    return 0;
  }
  return keys.length;
}

const isQuotaError = (error: unknown) =>
  (error as { name?: string } | null)?.name === "QuotaExceededError";

/** Saves `value`, freeing rebuildable caches and retrying once when storage is full. */
export function setItemFreeingCache(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch (error) {
    if (!isQuotaError(error) || !evictRemoteHistoryCache()) throw error;
    localStorage.setItem(key, value);
  }
}

function parse(raw: string | null): Map<string, string> {
  const map = new Map<string, string>();
  try {
    const value: unknown = JSON.parse(raw ?? "{}");
    if (value && typeof value === "object" && !Array.isArray(value))
      for (const [key, entry] of Object.entries(value))
        if (typeof entry === "string") map.set(key, entry);
  } catch {
    /* start empty */
  }
  return map;
}

export function tabBindings(key: string) {
  let map = new Map<string, string>();
  /** What storage held at our last read or good write; undefined before the first read. */
  let synced: string | null | undefined;
  /** Changes not yet in storage (undefined = removed). */
  const unsaved = new Map<string, string | undefined>();

  const current = () => {
    let raw: string | null = null;
    try {
      raw = localStorage.getItem(key);
    } catch {
      return map;
    }
    // Cleared or written elsewhere: take storage, keep our unsaved changes.
    if (raw !== synced) {
      map = parse(raw);
      for (const [shellId, value] of unsaved) {
        map.delete(shellId);
        if (value !== undefined) map.set(shellId, value);
      }
      synced = raw;
    }
    return map;
  };

  return {
    get: (shellId: string) => current().get(shellId),
    set(shellId: string, value?: string) {
      const all = current();
      all.delete(shellId);
      if (value !== undefined) all.set(shellId, value);
      unsaved.set(shellId, value);
      for (const old of [...all.keys()].slice(0, Math.max(0, all.size - TAB_BINDINGS_KEPT)))
        all.delete(old);
      const raw = JSON.stringify(Object.fromEntries(all));
      try {
        setItemFreeingCache(key, raw);
        synced = raw;
        unsaved.clear();
      } catch {
        /* memory still has it; the next good save writes it */
      }
    },
  };
}
