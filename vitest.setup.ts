/**
 * Node 25+ defines `globalThis.localStorage` as a getter that returns
 * `undefined` unless the process was started with `--localstorage-file`.
 * Vitest only copies a happy-dom global when the name is absent from
 * `globalThis`, so that getter shadows the environment's real Storage and
 * every `localStorage.setItem` in a test throws. Fill the gap with an
 * in-memory Storage; on Node 20/24 the environment's own Storage is kept.
 */
class MemoryStorage implements Storage {
  private items = new Map<string, string>();

  get length(): number {
    return this.items.size;
  }

  clear(): void {
    this.items.clear();
  }

  getItem(key: string): string | null {
    return this.items.get(String(key)) ?? null;
  }

  key(index: number): string | null {
    return [...this.items.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.items.delete(String(key));
  }

  setItem(key: string, value: string): void {
    this.items.set(String(key), String(value));
  }
}

if (typeof globalThis.localStorage === "undefined") {
  Object.defineProperty(globalThis, "localStorage", {
    value: new MemoryStorage(),
    configurable: true,
    writable: true,
  });
}
