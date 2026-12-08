/**
 * Pairs a store's string snapshot with the value read from it, for
 * `useSyncExternalStore`: the value keeps its identity until the snapshot
 * changes, so memos depend on the data they read rather than a version key.
 * Readers share the value and must not mutate it.
 */
export function snapshotView<T>(
  snapshot: () => string,
  read: () => T,
): () => T {
  let cache: { key: string; value: T } | undefined;
  return () => {
    const key = snapshot();
    if (cache?.key !== key) cache = { key, value: read() };
    return cache.value;
  };
}

/** {@link snapshotView} for a store with one snapshot per id. */
export function keyedSnapshotView<T>(
  snapshot: (id: string) => string,
  read: (id: string) => T,
): (id: string) => T {
  const cache = new Map<string, { key: string; value: T }>();
  return (id) => {
    const key = snapshot(id);
    const cached = cache.get(id);
    if (cached?.key === key) return cached.value;
    const value = read(id);
    cache.set(id, { key, value });
    return value;
  };
}
