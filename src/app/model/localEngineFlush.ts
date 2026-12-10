import {
  foldLocalEngineUpdates,
  type LocalEngineUpdate,
} from "../../features/local-engine/model/localEngineTransport";
import { hasPendingApproval } from "../../features/sessions/model/session";
import { cancelScheduledFlush, type ScheduledFlush } from "./harnessFlush";

/** A visible engine chat re-renders the app at most ~20 times a second. */
export const ENGINE_FOREGROUND_FLUSH_MS = 50;
/** Off-screen engine chats only feed sidebar status: once a second is enough. */
export const ENGINE_BACKGROUND_FLUSH_MS = 1_000;

/** The turn now waits on the user: a question, an approval or a vault value. */
function waitsOnUser(update: LocalEngineUpdate) {
  return (
    update.session.pendingQuestion != null ||
    hasPendingApproval(update.blocks) ||
    update.blocks.some(
      (block) =>
        block.secretApproval?.state === "pending" ||
        block.secretRequest?.state === "pending",
    )
  );
}

/**
 * The engine pushes every change of a running turn; applying each one
 * re-rendered the whole app per push and per chat. Pushes are folded per chat
 * (flat in size: later copies of a block replace earlier ones) and applied in
 * one batch per cadence: per frame, at most every 50ms, for chats on screen;
 * once a second for the rest.
 */
export class LocalEngineUpdateQueue {
  private queued = new Map<string, LocalEngineUpdate>();
  /** Chats whose last applied update was waiting on the user. */
  private waiting = new Set<string>();
  private foregroundFlush: ScheduledFlush | null = null;
  private backgroundFlush: ScheduledFlush | null = null;
  private lastForegroundFlush = -Infinity;

  constructor(
    private readonly isForeground: (sessionId: string) => boolean,
    private readonly apply: (
      batches: ReadonlyMap<string, LocalEngineUpdate>,
    ) => void,
    /** Off-screen chats held until `flushSession`/`flush` or coming on screen. */
    private readonly hold: (sessionId: string) => boolean = () => false,
  ) {}

  enqueue = (sessionId: string, update: LocalEngineUpdate) => {
    this.queued.set(
      sessionId,
      foldLocalEngineUpdates(this.queued.get(sessionId), update),
    );
    // A new question or approval (or its end) shows at once, held or not.
    if (waitsOnUser(update) !== this.waiting.has(sessionId)) {
      this.flushSession(sessionId);
      return;
    }
    const visible = this.visible(sessionId);
    if (!visible && this.hold(sessionId)) return;
    this.schedule(visible);
  };

  /** Lifecycle boundaries need every chat's latest state. */
  flush = () => this.flushMatching(() => true);

  /** Tab activation catches up the chats now on screen, not hidden ones. */
  flushForeground = () => this.flushMatching((id) => this.visible(id));

  /** A turn that ends (or fails) lands its final blocks before what follows. */
  flushSession = (sessionId: string) =>
    this.flushMatching((id) => id === sessionId);

  cancelScheduled = () => {
    cancelScheduledFlush(this.foregroundFlush);
    cancelScheduledFlush(this.backgroundFlush);
    this.foregroundFlush = null;
    this.backgroundFlush = null;
  };

  private visible(sessionId: string) {
    return !document.hidden && this.isForeground(sessionId);
  }

  private flushMatching(matches: (sessionId: string) => boolean) {
    const batches = new Map<string, LocalEngineUpdate>();
    for (const [id, update] of this.queued) {
      if (!matches(id)) continue;
      batches.set(id, update);
      this.queued.delete(id);
      if (waitsOnUser(update)) this.waiting.add(id);
      else this.waiting.delete(id);
    }
    this.schedulePending();
    if (batches.size > 0) this.apply(batches);
  }

  private schedulePending() {
    let foreground = false;
    let background = false;
    for (const id of this.queued.keys()) {
      if (this.visible(id)) foreground = true;
      else if (!this.hold(id)) background = true;
    }
    if (foreground) this.schedule(true);
    else {
      cancelScheduledFlush(this.foregroundFlush);
      this.foregroundFlush = null;
    }
    if (background) this.schedule(false);
    else {
      cancelScheduledFlush(this.backgroundFlush);
      this.backgroundFlush = null;
    }
  }

  private schedule(foreground: boolean) {
    if (foreground && !document.hidden) {
      if (this.foregroundFlush) return;
      this.foregroundFlush = {
        kind: "raf",
        id: requestAnimationFrame(() => {
          this.foregroundFlush = null;
          if (
            performance.now() - this.lastForegroundFlush <
            ENGINE_FOREGROUND_FLUSH_MS
          ) {
            this.schedule(true);
            return;
          }
          this.lastForegroundFlush = performance.now();
          this.flushForeground();
        }),
      };
    } else if (!this.backgroundFlush) {
      this.backgroundFlush = {
        kind: "timeout",
        id: window.setTimeout(() => {
          this.backgroundFlush = null;
          this.flushMatching((id) => !this.visible(id) && !this.hold(id));
        }, ENGINE_BACKGROUND_FLUSH_MS),
      };
    }
  }
}
