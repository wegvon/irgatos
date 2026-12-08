/**
 * Change notes from the desktop: which chat changed, or that the lists did.
 * Browser access streams them to the page and the MCP server
 * (`web_access_emit`, `GET /api/events`); the phone link reads them to take
 * its next snapshot at once rather than on a timer.
 */
export type WebChange = { type: "session" | "overview"; sessionId?: string };

/** Notes this close together go out as one batch. */
export const CHANGE_DEBOUNCE_MS = 100;

type Listener = (changes: WebChange[]) => void;
type Identified = { readonly id: string };

const keyOf = (change: WebChange) =>
  change.type === "session" ? `s:${change.sessionId}` : change.type;

export class ChangeFeed {
  private readonly listeners = new Set<Listener>();
  private readonly pending = new Map<string, WebChange>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private seen: Map<string, unknown> | null = null;

  constructor(private readonly delay = CHANGE_DEBOUNCE_MS) {}

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** Queues a note; the batch goes out `delay` ms after its first note. */
  note(change: WebChange) {
    if (change.type === "session" && !change.sessionId) return;
    this.pending.set(keyOf(change), change);
    this.timer ??= setTimeout(() => this.flush(), this.delay);
  }

  /**
   * Notes every chat whose state object changed, appeared or went since the
   * last call, and the lists with them. Chats are immutable state, so a new
   * object is a change. The first call only learns what is there.
   */
  watch(sessions: readonly Identified[]) {
    const next = new Map<string, unknown>();
    for (const session of sessions)
      if (!next.has(session.id)) next.set(session.id, session);
    const seen = this.seen;
    this.seen = next;
    if (!seen) return;
    let changed = false;
    for (const [id, session] of next)
      if (seen.get(id) !== session) {
        changed = true;
        this.note({ type: "session", sessionId: id });
      }
    for (const id of seen.keys())
      if (!next.has(id)) {
        changed = true;
        this.note({ type: "session", sessionId: id });
      }
    if (changed) this.note({ type: "overview" });
  }

  flush() {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (!this.pending.size) return;
    const changes = [...this.pending.values()];
    this.pending.clear();
    for (const listener of this.listeners) {
      try {
        listener(changes);
      } catch (error) {
        console.error(error);
      }
    }
  }
}

/** The desktop's one feed. */
export const webChanges = new ChangeFeed();
