import { DatabaseSync } from "node:sqlite";
import { randomUUID, createHash, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import type {
  CommandReceipt,
  HostProject,
  HostSession,
  HostSessionSummary,
  RemoteProvider,
  SessionSync,
} from "../src/features/connections/model/protocol";
import type { LinkedWorkItem } from "../src/features/sessions/model/session";
import { sessionNeedsInput } from "../src/features/sessions/model/session";

const CACHED_SESSIONS = 32;
const RECEIPT_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const RECEIPT_PRUNE_BATCH = 1_000;
/** Searchable conversation text kept per session. */
const SEARCH_TEXT_MAX = 200_000;
const SEARCH_RESULTS_MAX = 200;

export type SessionMetadataPatch = {
  title?: string;
  archived?: boolean;
  pinned?: boolean;
  folder?: string | null;
  worktreeRemoved?: boolean;
  linkedWorkItem?: LinkedWorkItem | null;
};

/** unicode61 strips diacritics but keeps Turkish dotless/dotted I apart. */
const fold = (text: string) => text.replace(/[ıİ]/g, "i");

/** Every word of a user query, matched as a prefix. Quoting each token keeps
 * FTS5 operators in the query from being interpreted. */
export function searchQuery(input: string): string | null {
  const tokens = fold(input.normalize("NFKC"))
    .split(/[^\p{L}\p{N}_]+/u)
    .filter(Boolean)
    .slice(0, 16);
  return tokens.length ? tokens.map((token) => `"${token}"*`).join(" ") : null;
}

function searchText(value: HostSession): { title: string; body: string } {
  const { session } = value;
  const meta = [
    value.folder,
    session.branch,
    session.linkedWorkItem?.repo,
    session.linkedWorkItem ? `#${session.linkedWorkItem.number}` : undefined,
  ];
  let body = meta.filter(Boolean).join("\n");
  for (const block of session.blocks) {
    if (body.length >= SEARCH_TEXT_MAX) break;
    if ((block.role === "user" || block.role === "assistant" || block.role === "plan") && block.text)
      body += `\n${block.text}`;
  }
  return { title: fold(session.title), body: fold(body.slice(0, SEARCH_TEXT_MAX)) };
}

export class HostStore {
  readonly db: DatabaseSync;
  readonly environmentId: string;
  readonly attachmentDir: string;
  // This process is the only session writer, so recently used snapshots are
  // served from memory instead of re-parsing whole transcripts. Callers must
  // treat returned values as immutable.
  private cache = new Map<string, HostSession>();
  private receiptsSincePrune = 0;
  /** Hashes of credentials valid only for this process (the desktop's local
   * engine token); never written to the database. */
  private sessionTokens = new Set<string>();

  constructor(path: string) {
    this.attachmentDir = join(dirname(path), "attachments");
    this.db = new DatabaseSync(path);
    this.db
      .exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, cwd TEXT NOT NULL UNIQUE, name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), snapshot TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, signature TEXT NOT NULL, receipt TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (session_id TEXT NOT NULL REFERENCES sessions(id), revision INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(session_id, revision));
      CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE);
      CREATE VIRTUAL TABLE IF NOT EXISTS session_search USING fts5(session_id UNINDEXED, project_id UNINDEXED, title, body, tokenize="unicode61 remove_diacritics 2");
      CREATE TABLE IF NOT EXISTS session_search_state (session_id TEXT PRIMARY KEY, revision INTEGER NOT NULL);`);
    const columns = this.db.prepare("PRAGMA table_info(sessions)").all();
    if (!columns.some((column) => column.name === "summary"))
      this.db.exec("ALTER TABLE sessions ADD COLUMN summary TEXT");
    const receiptColumns = this.db.prepare("PRAGMA table_info(receipts)").all();
    if (!receiptColumns.some((column) => column.name === "created_at")) {
      this.db.exec(
        "ALTER TABLE receipts ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0",
      );
      // Receipts written before this column existed get a full retention window
      // instead of being pruned on the next start.
      this.db
        .prepare("UPDATE receipts SET created_at=? WHERE created_at=0")
        .run(Date.now());
    }
    this.pruneReceipts();
    this.db
      .prepare("INSERT OR IGNORE INTO metadata VALUES ('environmentId', ?)")
      .run(randomUUID());
    this.environmentId = String(
      this.db
        .prepare("SELECT value FROM metadata WHERE key='environmentId'")
        .get()!.value,
    );
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      this.cache.clear();
      try {
        this.db.exec("ROLLBACK");
      } catch (rollbackError) {
        console.error("Could not roll back host transaction:", rollbackError);
      }
      throw error;
    }
  }

  project(id: string): HostProject {
    const row = this.db.prepare("SELECT * FROM projects WHERE id=?").get(id);
    if (!row) throw new Error("Project is not registered on this machine");
    return row as unknown as HostProject;
  }

  projects(): HostProject[] {
    return this.db
      .prepare("SELECT * FROM projects ORDER BY name")
      .all() as unknown as HostProject[];
  }

  addProject(cwd: string, name: string): HostProject {
    this.db
      .prepare("INSERT OR IGNORE INTO projects VALUES (?, ?, ?)")
      .run(randomUUID(), cwd, name);
    return this.db
      .prepare("SELECT * FROM projects WHERE cwd=?")
      .get(cwd) as unknown as HostProject;
  }

  private remember(value: HostSession): HostSession {
    this.cache.delete(value.session.id);
    this.cache.set(value.session.id, value);
    if (this.cache.size > CACHED_SESSIONS)
      this.cache.delete(this.cache.keys().next().value!);
    return value;
  }

  private find(id: string): HostSession | undefined {
    const cached = this.cache.get(id);
    if (cached) return this.remember(cached);
    const row = this.db
      .prepare("SELECT snapshot FROM sessions WHERE id=?")
      .get(id);
    return row
      ? this.remember(JSON.parse(String(row.snapshot)) as HostSession)
      : undefined;
  }

  session(id: string): HostSession {
    const value = this.find(id);
    if (!value) throw new Error("Session not found on this machine");
    return value;
  }

  summaries(projectId: string): HostSessionSummary[] {
    return this.db
      .prepare("SELECT id, summary FROM sessions WHERE project_id=?")
      .all(projectId)
      .map((row) => {
        const cached = row.summary
          ? (JSON.parse(String(row.summary)) as HostSessionSummary)
          : undefined;
        if (
          cached?.model &&
          cached.needsInput !== undefined &&
          cached.providerSessionId !== undefined &&
          cached.worktreeRemoved !== undefined
        )
          return cached;
        const fresh = summary(this.session(String(row.id)));
        this.db.prepare("UPDATE sessions SET summary=? WHERE id=?").run(
          JSON.stringify(fresh),
          String(row.id),
        );
        return fresh;
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Sessions of a project whose title, folder, linked item or messages
   * match every word of `query`, best match first. Snapshots are indexed
   * lazily here rather than on every streamed save. */
  search(projectId: string, query: string): HostSessionSummary[] {
    const match = searchQuery(query);
    if (!match) return this.summaries(projectId);
    this.transaction(() => {
      const stale = this.db
        .prepare(
          `SELECT s.id FROM sessions s LEFT JOIN session_search_state st ON st.session_id=s.id
           WHERE s.project_id=? AND (st.revision IS NULL OR s.summary IS NULL OR st.revision<>json_extract(s.summary, '$.revision'))`,
        )
        .all(projectId);
      for (const row of stale) this.index(this.session(String(row.id)));
    });
    const ids = this.db
      .prepare(
        "SELECT session_id FROM session_search WHERE session_search MATCH ? AND project_id=? ORDER BY bm25(session_search, 0, 0, 5, 1) LIMIT ?",
      )
      .all(match, projectId, SEARCH_RESULTS_MAX)
      .map((row) => String(row.session_id));
    const byId = new Map(this.summaries(projectId).map((item) => [item.id, item]));
    return ids.flatMap((id) => byId.get(id) ?? []);
  }

  private index(value: HostSession): void {
    const { title, body } = searchText(value);
    this.db.prepare("DELETE FROM session_search WHERE session_id=?").run(value.session.id);
    this.db
      .prepare("INSERT INTO session_search (session_id, project_id, title, body) VALUES (?, ?, ?, ?)")
      .run(value.session.id, value.projectId, title, body);
    this.db
      .prepare(
        "INSERT INTO session_search_state VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET revision=excluded.revision",
      )
      .run(value.session.id, value.revision);
  }

  sync(id: string, revision?: number): SessionSync {
    const value = this.session(id);
    const { blockRevisions, ...snapshot } = value;
    if (revision === value.revision) return { kind: "unchanged", revision };
    if (revision === undefined || revision > value.revision || !blockRevisions)
      return { kind: "snapshot", value: snapshot };
    const {
      session: { blocks, ...session },
      ...rest
    } = snapshot;
    return {
      kind: "delta",
      base: revision,
      value: { ...rest, session },
      blockIds: blocks.map((block) => block.id),
      blocks: blocks.filter(
        (block) => (blockRevisions[block.id] ?? value.revision) > revision,
      ),
    };
  }

  sessions(projectId?: string): HostSession[] {
    const rows = projectId
      ? this.db
          .prepare("SELECT snapshot FROM sessions WHERE project_id=?")
          .all(projectId)
      : this.db.prepare("SELECT snapshot FROM sessions").all();
    return rows
      .map((row) => JSON.parse(String(row.snapshot)) as HostSession)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Returns the saved value, stamped with per-block change revisions. */
  save(input: HostSession, event: unknown): HostSession {
    const previous = this.find(input.session.id);
    const value = {
      ...input,
      // Older snapshots have no creation time. Preserve their last recorded
      // timestamp when they are first written by this version of the host.
      createdAt:
        input.createdAt ?? previous?.createdAt ?? previous?.updatedAt ?? input.updatedAt,
      blockRevisions: blockRevisions(previous, input),
    };
    this.db
      .prepare(
        "INSERT INTO sessions (id, project_id, snapshot, summary) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET snapshot=excluded.snapshot, summary=excluded.summary",
      )
      .run(
        value.session.id,
        value.projectId,
        JSON.stringify(value),
        JSON.stringify(summary(value)),
      );
    this.db
      .prepare("INSERT INTO events VALUES (?, ?, ?)")
      .run(value.session.id, value.revision, JSON.stringify(event));
    this.db
      .prepare("DELETE FROM events WHERE session_id=? AND revision<?")
      .run(value.session.id, value.revision - 2_000);
    return this.remember(value);
  }

  updateSession(id: string, patch: SessionMetadataPatch): HostSessionSummary {
    return this.transaction(() => {
      const current = this.session(id);
      if (patch.title !== undefined && (!patch.title.trim() || patch.title.length > 200))
        throw new Error("Invalid session title");
      const folder = patch.folder?.trim();
      if (patch.folder != null && (!folder || folder.length > 200 || folder.includes("\0")))
        throw new Error("Invalid session folder");
      const next = this.save(
        {
          ...current,
          revision: current.revision + 1,
          archived: patch.archived ?? current.archived,
          pinned: patch.pinned ?? current.pinned,
          folder: patch.folder === undefined ? current.folder : folder || undefined,
          session: {
            ...current.session,
            ...(patch.title === undefined ? {} : { title: patch.title.trim() }),
            ...(patch.worktreeRemoved === undefined
              ? {}
              : { worktreeRemoved: patch.worktreeRemoved || undefined }),
            ...(patch.linkedWorkItem === undefined
              ? {}
              : { linkedWorkItem: patch.linkedWorkItem ?? undefined }),
          },
        },
        { type: "session.metadata", patch },
      );
      return summary(next);
    });
  }

  deleteSession(id: string): void {
    this.transaction(() => {
      const current = this.session(id);
      if (current.status === "running")
        throw new Error("Stop this session before deleting it");
      this.db.prepare("DELETE FROM events WHERE session_id=?").run(id);
      this.db.prepare("DELETE FROM session_search WHERE session_id=?").run(id);
      this.db.prepare("DELETE FROM session_search_state WHERE session_id=?").run(id);
      this.db.prepare("DELETE FROM sessions WHERE id=?").run(id);
      this.cache.delete(id);
    });
  }

  receipt(id: string, signature: string): CommandReceipt | undefined {
    const row = this.db.prepare("SELECT * FROM receipts WHERE id=?").get(id);
    if (!row) return undefined;
    if (row.signature !== signature)
      throw new Error("Command ID was already used with a different payload");
    return JSON.parse(String(row.receipt)) as CommandReceipt;
  }

  recordReceipt(signature: string, receipt: CommandReceipt): void {
    this.db
      .prepare(
        "INSERT INTO receipts (id, signature, receipt, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(receipt.commandId, signature, JSON.stringify(receipt), Date.now());
    // A receipt only guards against a client retrying a dropped response, so
    // old rows are dead weight. Prune in batches rather than on every command.
    this.receiptsSincePrune += 1;
    if (this.receiptsSincePrune >= RECEIPT_PRUNE_BATCH) this.pruneReceipts();
  }

  /** A retry older than this window is a new command, not a duplicate. */
  pruneReceipts(maxAgeMs = RECEIPT_MAX_AGE_MS): void {
    this.receiptsSincePrune = 0;
    this.db
      .prepare("DELETE FROM receipts WHERE created_at<?")
      .run(Date.now() - maxAgeMs);
  }

  events(
    id: string,
    after: number,
  ): { snapshot?: HostSession; events?: unknown[]; revision: number } {
    const snapshot = this.session(id);
    const rows = this.db
      .prepare(
        "SELECT revision, payload FROM events WHERE session_id=? AND revision>? ORDER BY revision",
      )
      .all(id, after);
    if (
      after > snapshot.revision ||
      (after < snapshot.revision && Number(rows[0]?.revision) !== after + 1)
    ) {
      return { snapshot, revision: snapshot.revision };
    }
    return {
      events: rows.map((row) => ({
        revision: row.revision,
        event: JSON.parse(String(row.payload)),
      })),
      revision: snapshot.revision,
    };
  }

  /** Whether the event journal still holds every revision after `after`, so
   * a client at that revision can catch up without a full resync. */
  journalCovers(id: string, after: number): boolean {
    const { revision } = this.session(id);
    if (after > revision) return false;
    return (
      after === revision ||
      !!this.db
        .prepare("SELECT 1 FROM events WHERE session_id=? AND revision=?")
        .get(id, after + 1)
    );
  }

  issueDevice(name: string): { id: string; token: string } {
    const id = randomUUID();
    const token = randomBytes(32).toString("base64url");
    this.db
      .prepare("INSERT INTO devices VALUES (?, ?, ?)")
      .run(id, name, this.hash(token));
    return { id, token };
  }

  revokeDevice(id: string): boolean {
    return (
      Number(
        this.db.prepare("DELETE FROM devices WHERE id=?").run(id).changes,
      ) > 0
    );
  }

  /** Lets a desktop revoke only the credential it is using. */
  revokeToken(token: string): boolean {
    return (
      Number(
        this.db
          .prepare("DELETE FROM devices WHERE hash=?")
          .run(this.hash(token)).changes,
      ) > 0
    );
  }

  /** Accepts `token` until this process exits, without pairing a device. */
  allowSessionToken(token: string): void {
    this.sessionTokens.add(this.hash(token));
  }

  authenticated(token: string): boolean {
    const hash = this.hash(token);
    return (
      this.sessionTokens.has(hash) ||
      !!this.db.prepare("SELECT id FROM devices WHERE hash=?").get(hash)
    );
  }

  private hash(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }
  close(): void {
    this.db.close();
  }
}

export function summary(value: HostSession): HostSessionSummary {
  return {
    projectId: value.projectId,
    revision: value.revision,
    runId: value.runId,
    status: value.status,
    updatedAt: value.updatedAt,
    id: value.session.id,
    cwd: value.session.cwd,
    title: value.session.title,
    harness: value.session.harness as RemoteProvider,
    model: value.session.model,
    runtimeMode: value.session.runtimeMode,
    providerSessionId: value.session.providerSessionId ?? null,
    createdAt: value.createdAt ?? value.updatedAt,
    archived: value.archived,
    pinned: value.pinned,
    folder: value.folder,
    worktreeRemoved: value.session.worktreeRemoved === true,
    linkedWorkItem: value.session.linkedWorkItem,
    needsInput: sessionNeedsInput(value.session),
    draft: value.session.blocks.some((block) => block.role === "user" && block.draft),
  };
}

/** Unchanged blocks keep their previous stamp. Identity is the fast path;
 * values re-read from disk fall back to a structural comparison. */
export function blockRevisions(
  previous: HostSession | undefined,
  next: HostSession,
): Record<string, number> {
  const before = new Map(
    previous?.session.blocks.map((block) => [block.id, block]),
  );
  const revisions: Record<string, number> = {};
  for (const block of next.session.blocks) {
    const old = before.get(block.id);
    const stamp = previous?.blockRevisions?.[block.id];
    revisions[block.id] =
      old &&
      stamp !== undefined &&
      (old === block || JSON.stringify(old) === JSON.stringify(block))
        ? stamp
        : next.revision;
  }
  return revisions;
}
