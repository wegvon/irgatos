import { randomUUID } from "node:crypto";
import type {
  SessionSync,
  SessionSyncChunk,
  SessionSyncResponse,
} from "../src/features/connections/model/protocol";

// The desktop rejects host responses over 16 MiB. Syncs above the inline limit
// are served as pieces of one serialized revision, each well under that cap
// after JSON string escaping, so neither a long transcript nor a single huge
// block can produce an oversized response.
export const INLINE_SYNC_BYTES = 4 * 1024 * 1024;
export const SYNC_CHUNK_BYTES = 4 * 1024 * 1024;
const TRANSFER_TTL_MS = 2 * 60_000;
const MAX_TRANSFERS = 8;

const encodedBytes = (value: string) =>
  Buffer.byteLength(JSON.stringify(value));

export class SyncTransfers {
  private transfers = new Map<
    string,
    { sessionId: string; text: string; expires: number; done: boolean }
  >();

  constructor(
    private readonly limits = {
      inline: INLINE_SYNC_BYTES,
      chunk: SYNC_CHUNK_BYTES,
    },
  ) {}

  respond(sessionId: string, sync: SessionSync): SessionSyncResponse {
    // UTF-8 uses at most 3 bytes per UTF-16 unit; skip measuring small syncs.
    if (sync.kind === "unchanged") return sync;
    const text = JSON.stringify(sync);
    if (
      text.length * 3 <= this.limits.inline ||
      Buffer.byteLength(text) <= this.limits.inline
    )
      return sync;
    this.prune();
    const transfer = randomUUID();
    this.transfers.set(transfer, {
      sessionId,
      text,
      expires: Date.now() + TRANSFER_TTL_MS,
      done: false,
    });
    return { kind: "chunked", transfer, length: text.length };
  }

  chunk(sessionId: string, transfer: string, offset: number): SessionSyncChunk {
    const entry = this.transfers.get(transfer);
    if (!entry || entry.sessionId !== sessionId || entry.expires < Date.now())
      throw new Error("Session transfer expired; reload the session");
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > entry.text.length
    )
      throw new Error("Invalid session transfer offset");
    // Transcript JSON usually encodes near one byte per UTF-16 unit; shrink
    // the piece when escaping or non-ASCII text makes it larger.
    let end = Math.min(
      entry.text.length,
      offset + Math.max(1, Math.floor((this.limits.chunk * 2) / 3)),
    );
    while (
      end - offset > 1 &&
      encodedBytes(entry.text.slice(offset, end)) > this.limits.chunk
    )
      end = offset + Math.ceil((end - offset) / 2);
    // Never split a surrogate pair: a lone surrogate is not valid JSON text
    // for the desktop's native parser.
    const code = entry.text.charCodeAt(end - 1);
    if (
      end < entry.text.length &&
      end - offset > 1 &&
      code >= 0xd800 &&
      code <= 0xdbff
    )
      end--;
    const data = entry.text.slice(offset, end);
    entry.expires = Date.now() + TRANSFER_TTL_MS;
    // Keep the finished transfer until its TTL: a lost response for the last
    // piece is retried at the same offset, and dropping it here would force a
    // full re-sync of a transcript too large to send inline.
    if (end === entry.text.length) entry.done = true;
    return { data };
  }

  private prune() {
    const now = Date.now();
    for (const [id, entry] of this.transfers)
      if (entry.expires < now) this.transfers.delete(id);
    // Finished transfers are only kept for retries, so they give way first.
    while (this.transfers.size >= MAX_TRANSFERS) {
      const finished = [...this.transfers].find(([, entry]) => entry.done);
      this.transfers.delete((finished ?? this.transfers.entries().next().value)![0]);
    }
  }
}
