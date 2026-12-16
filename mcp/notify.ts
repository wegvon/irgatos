/**
 * Tells the orchestrator when a chat it started or wrote to settles, so it
 * need not poll. Claude Code shows the notification to the model as a
 * `<channel source="irgatos">` event when it loads this server as a channel
 * (stdio only); other clients ignore it and keep using irgatos_wait.
 */
import type { JsonObject, WebSessionWire } from '../src/contracts';
import { type Context, shapeSession } from './server';

export const CHANNEL_METHOD = 'notifications/claude/channel';
/**
 * A chat just written to may not be busy yet (a remote host can take tens of
 * seconds to start the turn); idle before this is not "finished".
 */
const START_GRACE_MS = 30_000;
const CHECK_MS = 3_000;
/** A chat that cannot be read this many times in a row (deleted, app gone) is dropped. */
const MAX_FAILURES = 20;

type Watched = {
  instance?: string;
  sessionId: string;
  since: number;
  seenRunning: boolean;
  told: string;
  failures: number;
};

export class Watcher {
  private readonly watched = new Map<string, Watched>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private checking = false;

  constructor(
    private readonly ctx: Context,
    private readonly notify: (method: string, params: JsonObject) => void,
    private readonly everyMs = CHECK_MS,
  ) {}

  watch(instance: string | undefined, sessionId: string): void {
    this.watched.set(`${instance ?? 'local'}\n${sessionId}`, {
      instance,
      sessionId,
      since: this.ctx.now(),
      seenRunning: false,
      told: '',
      failures: 0,
    });
    if (!this.checking) this.timer ??= setTimeout(() => void this.check(), this.everyMs);
  }

  get size(): number {
    return this.watched.size;
  }

  async check(): Promise<void> {
    this.timer = null;
    this.checking = true;
    try {
      await this.checkAll();
    } finally {
      this.checking = false;
      if (this.watched.size) this.timer ??= setTimeout(() => void this.check(), this.everyMs);
    }
  }

  private async checkAll(): Promise<void> {
    for (const [key, entry] of this.watched) {
      let raw: WebSessionWire;
      try {
        raw = await this.ctx
          .client(entry.instance)
          .read<WebSessionWire>('session', { id: entry.sessionId, limit: '4' });
        entry.failures = 0;
      } catch {
        if (++entry.failures >= MAX_FAILURES && this.watched.get(key) === entry) this.watched.delete(key);
        continue;
      }
      const status = shapeSession(raw);
      if (status.state === 'running') {
        entry.seenRunning = true;
        entry.told = '';
        continue;
      }
      if (status.state === 'idle' && !entry.seenRunning && this.ctx.now() - entry.since < START_GRACE_MS)
        continue;
      const mark = `${status.state}:${JSON.stringify(status.waitingOn ?? [])}`;
      if (mark === entry.told) continue;
      entry.told = mark;
      const title = status.title ? `"${status.title}" ` : '';
      const where = entry.instance ? ` on ${entry.instance}` : '';
      const reply = status.lastReply ?? '';
      this.notify(CHANNEL_METHOD, {
        content:
          status.state === 'idle'
            ? `Irgatos chat ${title}(${entry.sessionId})${where} finished. Read it with irgatos_status.` +
              (reply ? `\nLast reply: ${reply.length > 600 ? `${reply.slice(0, 600)}…` : reply}` : '')
            : `Irgatos chat ${title}(${entry.sessionId})${where} needs input: ` +
              (status.waitingOn ?? []).map((wait) => wait.kind).join(', ') +
              '. See irgatos_status for how to answer.',
        meta: {
          session_id: entry.sessionId,
          state: status.state,
          ...(entry.instance ? { instance: entry.instance } : {}),
        },
      });
      // Finished: watching starts again when the orchestrator writes to it.
      if (status.state === 'idle' && this.watched.get(key) === entry) this.watched.delete(key);
    }
  }
}
