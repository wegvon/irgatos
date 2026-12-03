/**
 * Revisions for the iPhone app's mirror. The app syncs by `rev`: a catch-up of everything
 * after the rev it has, then live events, upserting bots and entries by id. Irgatos keeps
 * no revisions of its own, so each snapshot is compared with the last one and whatever
 * changed gets the next rev.
 *
 * Revisions live in memory: a new `hostId` each launch tells the app to start its mirror
 * over (Codync's `hello.hostId`), so a rev never goes back for the same id.
 */
import type { CodyncBot, CodyncEntry } from "./codync";

export type CodyncEvent = Record<string, unknown> & { type: string };

/** Entries per bot a fresh catch-up sends; older ones come with `history`. */
export const CATCH_UP_PER_BOT = 100;

type Kept<T> = { json: string; rev: number; value: T };

function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export class Projection {
  readonly hostId: string;
  private rev = 0;
  private readonly bots = new Map<string, Kept<CodyncBot>>();
  private readonly deleted = new Map<string, number>();
  /** Per bot, by entry id. */
  private readonly entries = new Map<string, Map<string, Kept<CodyncEntry>>>();

  constructor(hostId = newId()) {
    this.hostId = hostId;
  }

  get currentRev(): number {
    return this.rev;
  }

  /**
   * Takes the bots now shown and the entries now loaded for them; returns the events
   * for what changed, in rev order. Entries no longer loaded stay (they are older,
   * not gone); a bot no longer shown is deleted.
   */
  update(bots: CodyncBot[], entries: CodyncEntry[]): CodyncEvent[] {
    const events: CodyncEvent[] = [];
    const shown = new Set(bots.map((bot) => bot.id));
    for (const id of [...this.bots.keys()]) {
      if (shown.has(id)) continue;
      this.bots.delete(id);
      this.entries.delete(id);
      const rev = ++this.rev;
      this.deleted.set(id, rev);
      events.push(deletedEvent(id, rev));
    }
    for (const bot of bots) {
      const json = JSON.stringify(bot);
      if (this.bots.get(bot.id)?.json === json) continue;
      const rev = ++this.rev;
      this.deleted.delete(bot.id);
      this.bots.set(bot.id, { json, rev, value: bot });
      events.push(botEvent(bot, rev));
    }
    for (const entry of entries) {
      if (!shown.has(entry.botId)) continue;
      let kept = this.entries.get(entry.botId);
      if (!kept) this.entries.set(entry.botId, (kept = new Map()));
      const json = JSON.stringify(entry);
      if (kept.get(entry.id)?.json === json) continue;
      const rev = ++this.rev;
      kept.set(entry.id, { json, rev, value: entry });
      events.push(entryEvent(entry, rev));
    }
    return events;
  }

  /** Everything after `since`, in rev order, behind a `hello` that counts it. */
  catchUp(since: number): CodyncEvent[] {
    // A rev from another launch (or the future) is no base: start over.
    const from = since > this.rev ? 0 : since;
    const events: CodyncEvent[] = [];
    for (const [id, rev] of this.deleted) if (rev > from) events.push(deletedEvent(id, rev));
    for (const kept of this.bots.values())
      if (kept.rev > from) events.push(botEvent(kept.value, kept.rev));
    for (const perBot of this.entries.values()) {
      const newer = [...perBot.values()].filter((kept) => kept.rev > from);
      const sent = from === 0 ? newest(newer, CATCH_UP_PER_BOT) : newer;
      for (const kept of sent) events.push(entryEvent(kept.value, kept.rev));
    }
    events.sort((a, b) => (a.rev as number) - (b.rev as number));
    return [
      { type: "hello", hostId: this.hostId, rev: this.rev, usage: { providers: [] }, catchUp: events.length },
      ...events,
    ];
  }

  /** A chat's entries before `beforeSeq`, newest `limit` of them, oldest first. */
  history(botId: string, beforeSeq: number, limit: number): CodyncEntry[] {
    const perBot = this.entries.get(botId);
    if (!perBot) return [];
    const older = [...perBot.values()]
      .map((kept) => ({ ...kept.value, rev: kept.rev }))
      .filter((entry) => entry.seq < beforeSeq)
      .sort((a, b) => a.seq - b.seq);
    return older.slice(Math.max(0, older.length - limit));
  }

  bot(id: string): CodyncBot | undefined {
    return this.bots.get(id)?.value;
  }

  entry(id: string): (CodyncEntry & { rev: number }) | undefined {
    for (const perBot of this.entries.values()) {
      const kept = perBot.get(id);
      if (kept) return { ...kept.value, rev: kept.rev };
    }
    return undefined;
  }
}

function newest(kept: Kept<CodyncEntry>[], count: number): Kept<CodyncEntry>[] {
  return [...kept].sort((a, b) => a.value.seq - b.value.seq).slice(-count);
}

function botEvent(bot: CodyncBot, rev: number): CodyncEvent {
  return { type: "bot", rev, bot: { ...bot, rev } };
}

function deletedEvent(id: string, rev: number): CodyncEvent {
  return { type: "bot", rev, bot: { id, deleted: true, rev } };
}

function entryEvent(entry: CodyncEntry, rev: number): CodyncEvent {
  return { type: "entry", rev, entry: { ...entry, rev } };
}
