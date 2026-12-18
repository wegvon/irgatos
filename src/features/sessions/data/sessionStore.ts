import { invoke } from "@tauri-apps/api/core";
import { isIrgatSession } from "../../irgats/model/irgat";
import { sanitizeIrgatCards } from "../../irgats/model/irgatCards";
import { sanitizeIrgatSpawnedSessions } from "../../irgats/model/irgatSpawnedSessions";
import {
  isWeakToolTitle,
  titleFromToolInput,
} from "../../../integrations/harness/core/preview";
import { codexCommandPresentation } from "../../../integrations/harness/providers/codex/codexProtocol";
import { recoverCursorSubagents } from "../../../integrations/harness/providers/cursor/cursorSubagents";
import { FOLLOW_THROUGH_TAG } from "../../irgats/model/irgatFollowThrough";
import { persistableAttachment } from "../model/attachments";
import { ARTIFACT_KINDS } from "../../artifacts/artifacts";
import { forgetAdhdChat } from "../../adhd/model/adhdMode";
import { forgetPonytailChat } from "../../ponytail/model/ponytailMode";
import {
  forgetRemoteModes,
  forgetStandingPrompt,
} from "../model/standingPrompt";
import { forgetCompactionSeen } from "../model/handedRules";
import { releaseSessionState } from "../model/sessionCleanup";
import type { ContextUsage } from "../model/contextUsage";
import {
  isRemoteProjectPath,
  normalizeProjectPath,
} from "../../projects/model/recents";
import {
  claudeShellCommands,
  ompActiveAssistantTexts,
  ompSessionInterjections,
} from "../../../platform/tauri/fs";
import {
  backfillOmpInterjections,
  ompStatusSplitTexts,
} from "../model/ompInterjections";
import type {
  AgentRunMeta,
  AgentStep,
  Block,
  BtwMessage,
  BtwThread,
  GeneratedImageMeta,
  HarnessId,
  HandoffMeta,
  HandoffStatus,
  InterjectionMeta,
  LinkedWorkItem,
  RuntimeMode,
  SecondOpinionMeta,
  Session,
  TaskListMeta,
  PlanBlockMeta,
  QueuedMessage,
  MessageQueueStatus,
  PendingHarnessSwitch,
  TurnModel,
  TurnMetrics,
} from "../model/session";

import { HARNESSES, RUNTIME_MODES } from "../model/session";

import { restoreOrchestrationProposal } from "../../orchestration/model/orchestrationPlan";

import type { OrchestrationSummary } from "../../orchestration/model/orchestrationSummary";
import { sanitizeSecretApproval, sanitizeSecretRequest } from "../../secrets/model/secrets";
import {
  headerSnapshot,
  rebaseSession,
  storedWindow,
  type WriteBase,
} from "./sessionMerge";

export type SessionSummary = {
  sidebarHidden?: boolean;
  orchestrationLeadId?: string;
  orchestration?: OrchestrationSummary;
  id: string;
  cwd: string;
  harness: HarnessId;
  model: string;
  runtimeMode: RuntimeMode;
  title: string;
  providerSessionId?: string;
  branch?: string;
  worktreeCwd?: string;
  worktreeRemoved?: boolean;
  repo?: string;
  additions?: number;
  deletions?: number;
  createdAt: number;
  updatedAt: number;
  archived?: boolean;
  pinned?: boolean;
  draft?: boolean;
  linkedWorkItem?: LinkedWorkItem;
  automationId?: string;
  /** Stored revision; advances on every write that changes the row. */
  revision?: number;
};

type SessionRecord = {
  sidebarHidden?: boolean;
  irgatTranscript?: Session["irgatTranscript"];
  orchestrationLeadId?: string;
  id: string;
  cwd: string;
  harness: string;
  model: string;
  modelSettings: Record<string, string>;
  runtimeMode: string;
  title: string;
  providerSessionId?: string | null;
  providerAccountId?: string | null;
  pendingSwitch?: unknown;
  blocks: Block[];
  queuedMessages?: QueuedMessage[];
  queueStatus?: MessageQueueStatus;
  contextUsed?: number | null;
  contextWindow?: number | null;
  branch?: string | null;
  worktreeCwd?: string | null;
  worktreeRemoved?: boolean;
  linkedWorkItem?: LinkedWorkItem | null;
  automationId?: string | null;
  createdAt: number;
  updatedAt: number;
  revision?: number;
};

type SessionUpsertPayload = {
  sidebarHidden?: boolean;
  id: string;
  cwd: string;
  harness: string;
  model: string;
  modelSettings: Record<string, string>;
  runtimeMode: string;
  title: string;
  providerSessionId?: string;
  providerAccountId?: string;
  pendingSwitch?: PendingHarnessSwitch;
  blocks: Block[];
  queuedMessages?: QueuedMessage[];
  queueStatus?: MessageQueueStatus;
  contextUsed?: number;
  contextWindow?: number;
  branch?: string;
  worktreeCwd?: string;
  worktreeRemoved?: boolean;
  linkedWorkItem?: LinkedWorkItem;
  automationId?: string;
};

/** Only real chats belong in project history — blank tabs stay ephemeral. */
export function shouldPersistSession(session: Session): boolean {
  return (
    !session.ephemeral &&
    !session.inboxAsk &&
    !isRemoteProjectPath(session.cwd) &&
    session.cwd !== "~" &&
    (session.blocks.some((block) => block.role === "user") ||
      // The Irgat lists its chats by id, so a blank one must survive a
      // restart or its row opens nothing.
      isIrgatSession(session.id))
  );
}

/** Matches Rust `validate_id` — a path here fails the whole upsert. */
export function isPersistableId(value: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(value);
}

/** A proposed Irgat as saved: its fields checked, nothing else kept. */
function sanitizeIrgatProposal(value: unknown): Block["irgatProposal"] {
  if (!value || typeof value !== "object") return undefined;
  const entry = value as Record<string, unknown>;
  const strings = (list: unknown) =>
    Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : [];
  if (
    typeof entry.proposerId !== "string" || !entry.proposerId.trim() ||
    typeof entry.name !== "string" || !entry.name.trim() ||
    typeof entry.instructions !== "string"
  )
    return undefined;
  return {
    proposerId: entry.proposerId,
    name: entry.name,
    abilities: strings(entry.abilities),
    instructions: entry.instructions,
    projects: strings(entry.projects),
    ...(typeof entry.userTurnId === "string" ? { userTurnId: entry.userTurnId } : {}),
  };
}

function persistableMeta(
  session: Session,
  includeQueue = true,
): Omit<SessionUpsertPayload, "blocks"> {
  const linkedWorkItem = sanitizeLinkedWorkItem(session.linkedWorkItem);
  const pendingSwitch = sanitizePendingSwitch(session.pendingSwitch);
  const queuedMessages = includeQueue
    ? sanitizeQueuedMessages(session.queuedMessages)
    : [];
  return {
    id: session.id,
    cwd: normalizeProjectPath(session.cwd),
    harness: session.harness,
    model: session.model,
    modelSettings: session.modelSettings,
    runtimeMode: session.runtimeMode,
    title: session.title,
    ...(session.sidebarHidden === true ? { sidebarHidden: true } : {}),
    ...(queuedMessages.length
      ? {
          queuedMessages,
          queueStatus: session.queueStatus ?? "active",
        }
      : {}),
    ...(session.providerSessionId && isPersistableId(session.providerSessionId)
      ? { providerSessionId: session.providerSessionId }
      : {}),
    ...(session.providerAccountId && isPersistableId(session.providerAccountId)
      ? { providerAccountId: session.providerAccountId }
      : {}),
    // Saved with the new provider so a restart before the next send still
    // hands the conversation over instead of starting the new provider cold.
    ...(pendingSwitch ? { pendingSwitch } : {}),
    ...(session.context ? { contextUsed: session.context.used } : {}),
    ...(session.context?.window
      ? { contextWindow: session.context.window }
      : {}),
    ...(session.branch ? { branch: session.branch } : {}),
    ...(session.worktreeCwd ? { worktreeCwd: session.worktreeCwd } : {}),
    ...(session.worktreeRemoved ? { worktreeRemoved: true } : {}),
    ...(linkedWorkItem ? { linkedWorkItem } : {}),
    ...(session.automationId && isPersistableId(session.automationId)
      ? { automationId: session.automationId }
      : {}),
  };
}

function sanitizeIrgatSender(value: unknown): Block["fromIrgat"] {
  if (!value || typeof value !== "object") return undefined;
  const sender = value as NonNullable<Block["fromIrgat"]>;
  if (
    typeof sender.id !== "string" ||
    !isPersistableId(sender.id) ||
    typeof sender.name !== "string" ||
    !sender.name.trim()
  )
    return undefined;
  return {
    id: sender.id,
    name: sender.name.slice(0, 120),
    ...(typeof sender.color === "string" && sender.color.length <= 64
      ? { color: sender.color }
      : {}),
  };
}

function sanitizeIrgatSessionCompletion(
  value: unknown,
): Block["irgatSessionCompletion"] {
  if (!value || typeof value !== "object") return undefined;
  const completion = value as NonNullable<Block["irgatSessionCompletion"]>;
  if (
    typeof completion.sessionId !== "string" ||
    !isPersistableId(completion.sessionId) ||
    typeof completion.title !== "string" ||
    !["completed", "failed", "cancelled"].includes(completion.status)
  )
    return undefined;
  return {
    sessionId: completion.sessionId,
    title: completion.title,
    status: completion.status,
    ...(typeof completion.sessionCount === "number" &&
    Number.isInteger(completion.sessionCount) &&
    completion.sessionCount > 1
      ? { sessionCount: completion.sessionCount }
      : {}),
    ...(completion.agentReply === true ? { agentReply: true } : {}),
  };
}

/** Pending images need their bytes until delivery; object URLs never survive reloads. */
function sanitizeQueuedMessages(value: unknown): QueuedMessage[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const message = entry as QueuedMessage;
    if (
      typeof message.id !== "string" ||
      !isPersistableId(message.id) ||
      seen.has(message.id) ||
      typeof message.text !== "string" ||
      message.text.trimStart().startsWith(FOLLOW_THROUGH_TAG)
    )
      return [];
    seen.add(message.id);
    const attachments = Array.isArray(message.attachments)
      ? message.attachments.flatMap((file) => {
          if (
            !file ||
            typeof file.id !== "string" ||
            typeof file.name !== "string" ||
            typeof file.mimeType !== "string" ||
            !["image", "audio", "file"].includes(file.kind) ||
            typeof file.size !== "number" ||
            !Number.isFinite(file.size) ||
            file.size < 0
          )
            return [];
          return [
            {
              ...persistableAttachment(file),
              ...(!file.path &&
              file.kind === "image" &&
              typeof file.data === "string"
                ? { data: file.data }
                : {}),
            },
          ];
        })
      : [];
    const noteMeta = sanitizeNoteCard(message.noteCard);
    const completion = sanitizeIrgatSessionCompletion(
      message.irgatSessionCompletion,
    );
    const noteCard =
      noteMeta && typeof message.noteCard?.body === "string"
        ? { ...noteMeta, body: message.noteCard.body }
        : undefined;
    const handoff = message.handoffCard;
    const handoffCard =
      handoff &&
      typeof handoff.brief === "string" &&
      HARNESSES.includes(handoff.from) &&
      HARNESSES.includes(handoff.to)
        ? handoff
        : undefined;
    if (
      !message.text.trim() &&
      !attachments.length &&
      !noteCard &&
      !handoffCard
    )
      return [];
    return [
      {
        id: message.id,
        ...(typeof message.blockId === "string" &&
        isPersistableId(message.blockId)
          ? { blockId: message.blockId }
          : {}),
        text: message.text,
        attachments,
        ...(noteCard ? { noteCard } : {}),
        ...(handoffCard ? { handoffCard } : {}),
        ...(completion ? { irgatSessionCompletion: completion } : {}),
        ...(["default", "plan", "build", "orchestrate"].includes(
          message.intent ?? "",
        )
          ? { intent: message.intent }
          : {}),
        ...(typeof message.error === "string" && message.error
          ? { error: message.error }
          : {}),
      },
    ];
  });
}

export function sanitizeLinkedWorkItem(
  value: unknown,
): LinkedWorkItem | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const item = value as Partial<LinkedWorkItem>;
  const kind = item.kind;
  const repo = typeof item.repo === "string" ? item.repo.trim() : "";
  const number = item.number;
  if (
    (kind !== "issue" && kind !== "pr") ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ||
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number <= 0
  ) {
    return undefined;
  }
  return {
    kind,
    repo,
    number,
    url: `https://github.com/${repo}/${kind === "pr" ? "pull" : "issues"}/${number}`,
  };
}

export function sanitizeSessionForPersist(
  session: Session,
): SessionUpsertPayload {
  const firstUser = session.blocks.findIndex((block) => block.role === "user");
  return {
    ...persistableMeta(session),
    blocks: session.blocks
      .map((block, index) =>
        sanitizeBlock(
          index === firstUser && session.orchestrationLeadId
            ? { ...block, orchestrationLeadId: session.orchestrationLeadId }
            : block,
        ),
      )
      .filter((block): block is Block => block != null),
  };
}

/**
 * `session_upsert` runs off the main thread, so two writes for the same
 * session could otherwise land in either order and let an older transcript
 * overwrite a newer one. Chain them per session; different sessions still
 * write concurrently.
 */
const sessionWriteQueues = new Map<string, Promise<unknown>>();
const sessionWriteLeadById = new Map<string, string>();
const deletedSessionIds = new Set<string>();

function enqueueSessionWrite<T>(
  sessionId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = sessionWriteQueues.get(sessionId) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(operation);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  sessionWriteQueues.set(sessionId, tail);
  void tail.then(() => {
    if (sessionWriteQueues.get(sessionId) === tail) {
      sessionWriteQueues.delete(sessionId);
      sessionWriteLeadById.delete(sessionId);
    }
  });
  return run;
}

type PreparedWrite = {
  irgat: boolean;
  snapshot: Block[];
  payload: Omit<SessionUpsertPayload, "blocks"> | SessionUpsertPayload;
};

function prepareWrite(session: Session): PreparedWrite {
  const irgat = !!session.irgatTranscript || isIrgatSession(session.id);
  return {
    irgat,
    snapshot: irgat
      ? session.blocks.filter((block) => irgatPersistedBlock(block) !== null)
      : session.blocks,
    // Irgat writes sanitize only the changed suffix inside the serialized queue.
    payload: irgat ? persistableMeta(session) : sanitizeSessionForPersist(session),
  };
}

/**
 * Per session, the stored revision this window last read or wrote. Every
 * write names it, so a window holding an older snapshot (closing, or
 * flushing a tab it has not touched) cannot overwrite what another window
 * saved since. `stale` remembers the last adoption so snapshots taken before
 * it can still be merged instead of written as they are.
 */
const writeBases = new Map<
  string,
  WriteBase & {
    stale?: { base: WriteBase; remote: Session; summary: SessionSummary };
  }
>();

type SessionRebase = (current: Session) => { session: Session; dirty: boolean };
const rebaseListeners = new Set<
  (sessionId: string, rebase: SessionRebase) => void
>();

/**
 * Called when the stored copy of an open session moved ahead of this
 * window's (another window saved it). `rebase` merges any in-memory session
 * onto it, keeping what this window changed since it last synced; `dirty`
 * says whether the result holds anything the store does not.
 */
export function subscribeSessionRebase(
  listener: (sessionId: string, rebase: SessionRebase) => void,
): () => void {
  rebaseListeners.add(listener);
  return () => rebaseListeners.delete(listener);
}

let lineageCounter = 0;
function nextLineage(): string {
  lineageCounter += 1;
  return `${Date.now().toString(36)}-${lineageCounter}`;
}

/** The store refused a snapshot built on an older revision. */
export function staleRevision(error: unknown): number | null {
  const text = error instanceof Error ? error.message : String(error);
  const match = /^stale-session-write:(\d+)$/.exec(text);
  return match ? Number(match[1]) : null;
}

/** Revision this window last synced for the session, if it has one. */
export function knownSessionRevision(sessionId: string): number | undefined {
  return writeBases.get(sessionId)?.revision;
}

/**
 * A load must not hand the open copy a newer base it never merged: a
 * window that reads a chat it also has open would otherwise let that open,
 * older copy overwrite the newer row on its next save.
 */
function syncLoadedBase(session: Session, record: SessionRecord) {
  const revision = record.revision ?? 0;
  const known = writeBases.get(session.id);
  if (known && known.revision === revision) {
    // Same stored copy as the open one: same lineage.
    session.storeLineage = known.lineage;
    return;
  }
  session.storeLineage = nextLineage();
  writeBases.set(session.id, {
    revision,
    lineage: session.storeLineage,
    blocks: session.blocks,
    header: headerSnapshot(session),
    ...(known && known.revision < revision
      ? {
          stale: {
            base: known,
            remote: session,
            summary: normalizeSummary(summaryFromRecord(record)),
          },
        }
      : {}),
  });
}

async function writeNow(
  session: Session,
  { irgat, snapshot, payload }: PreparedWrite,
  /** Lineage of the caller's snapshot, before any merge done here. */
  fromLineage: string | undefined,
): Promise<SessionSummary> {
  const base = writeBases.get(session.id);
  const baseRevision = base?.revision ?? null;
  let summary: SessionSummary;
  if (irgat) {
    const previous = irgatSavedBlocks.get(session.id);
    let same = 0;
    if (previous) {
      while (
        same < previous.length &&
        same < snapshot.length &&
        previous[same] === snapshot[same]
      )
        same++;
    }
    const changed =
      !previous || same !== previous.length || same !== snapshot.length;
    summary = await invoke<SessionSummary>("irgat_session_upsert", {
      session: {
        ...payload,
        baseRevision,
        blocks: changed
          ? snapshot.slice(same).map((block) => irgatPersistedBlock(block)!)
          : [],
      },
      afterBlockId: same > 0 ? snapshot[same - 1].id : null,
      fromBlockId:
        same === 0
          ? previous !== undefined
            ? (previous[0]?.id ?? null)
            : (session.irgatTranscript?.firstBlockId ?? null)
          : null,
      blocksChanged: changed,
      appendOnly: previous?.length === 0,
    });
    irgatSavedBlocks.set(session.id, snapshot);
  } else {
    summary = await invoke<SessionSummary>("session_upsert", {
      session: {
        ...payload,
        baseRevision,
        blocks: (payload as SessionUpsertPayload).blocks.map((block) =>
          block.orchestrationLeadId &&
          deletedSessionIds.has(block.orchestrationLeadId)
            ? { ...block, orchestrationLeadId: undefined }
            : block,
        ),
      },
    });
  }
  const adopted = !base?.stale || fromLineage === base.lineage;
  writeBases.set(session.id, {
    revision: summary?.revision ?? 0,
    lineage: session.storeLineage,
    blocks: session.blocks,
    header: headerSnapshot(session),
    // Older snapshots may still arrive until the window adopts the merge.
    ...(adopted ? {} : { stale: base!.stale }),
  });
  return summary;
}

/**
 * Read the stored copy, make it this window's base, and tell the window to
 * merge its open copy onto it. Must run inside the session's write queue.
 */
async function adoptStoredCopy(
  sessionId: string,
  previous: WriteBase,
  local: Session,
): Promise<{ remote: Session; summary: SessionSummary } | null> {
  const record = await invoke<SessionRecord | null>(
    isIrgatSession(sessionId) ? "irgat_session_get" : "session_get",
    { sessionId },
  );
  if (!record) return null;
  const remote = recordToSession(record, { live: true });
  remote.storeLineage = nextLineage();
  const summary = normalizeSummary(summaryFromRecord(record));
  if (remote.irgatTranscript) {
    irgatSavedBlocks.set(
      sessionId,
      storedWindow(local, remote).filter(
        (block) => irgatPersistedBlock(block) !== null,
      ),
    );
  }
  writeBases.set(sessionId, {
    revision: record.revision ?? 0,
    lineage: remote.storeLineage,
    blocks: remote.blocks,
    header: headerSnapshot(remote),
    stale: { base: previous, remote, summary },
  });
  const rebase: SessionRebase = (current) =>
    current.storeLineage === remote.storeLineage
      ? { session: current, dirty: false }
      : rebaseSession(current, previous, remote);
  for (const listener of rebaseListeners) listener(sessionId, rebase);
  return { remote, summary };
}

/**
 * Another window saved this session. Pull its copy in now so this window
 * shows it and its next write builds on it. No-op for sessions this window
 * never synced or already holds at `revision`.
 */
export function refreshStoredSession(
  sessionId: string,
  revision: number,
  current: () => Session | undefined,
): Promise<void> {
  const known = writeBases.get(sessionId);
  if (!known || known.revision >= revision || deletedSessionIds.has(sessionId))
    return Promise.resolve();
  return enqueueSessionWrite(sessionId, async () => {
    const base = writeBases.get(sessionId);
    const local = current();
    if (!base || !local || base.revision >= revision) return;
    await adoptStoredCopy(sessionId, base, local);
  });
}

export async function upsertSession(
  session: Session,
): Promise<SessionSummary | null> {
  if (!shouldPersistSession(session) || deletedSessionIds.has(session.id)) {
    return null;
  }
  const prepared = prepareWrite(session);
  if (session.orchestrationLeadId) {
    sessionWriteLeadById.set(session.id, session.orchestrationLeadId);
  } else {
    sessionWriteLeadById.delete(session.id);
  }
  const summary = await enqueueSessionWrite(session.id, async () => {
    if (deletedSessionIds.has(session.id)) return null;
    let current = session;
    let ready = prepared;
    const base = writeBases.get(session.id);
    if (base?.stale && session.storeLineage !== base.lineage) {
      // Taken before this window adopted a newer stored copy.
      const rebased = rebaseSession(session, base.stale.base, base.stale.remote);
      if (!rebased.dirty) return base.stale.summary;
      current = rebased.session;
      ready = prepareWrite(current);
    }
    for (let attempt = 0; ; attempt++) {
      try {
        return await writeNow(current, ready, session.storeLineage);
      } catch (error) {
        const known = writeBases.get(current.id);
        if (staleRevision(error) === null || !known || attempt >= 2) throw error;
        const adopted = await adoptStoredCopy(current.id, known, current);
        if (!adopted) throw error;
        const rebased = rebaseSession(current, known, adopted.remote);
        // Nothing of this window's own: the stored copy already has it all.
        if (!rebased.dirty) return adopted.summary;
        current = rebased.session;
        ready = prepareWrite(current);
      }
    }
  });
  return summary ? normalizeSummary(summary) : null;
}

/**
 * Blocks are replaced, never mutated in place, so identity stands in for
 * content. Serializing the session here instead meant a full deep copy and a
 * `JSON.stringify` of the whole transcript — megabytes on a long chat — on the
 * main thread every time a save was considered. Header fields go through
 * `persistableMeta` so a new persisted column cannot be forgotten here.
 */
const blockTokens = new WeakMap<Block, number>();
const queuedMessageTokens = new WeakMap<QueuedMessage, number>();
let lastBlockToken = 0;
let lastQueuedMessageToken = 0;

function blockToken(block: Block): number {
  const seen = blockTokens.get(block);
  if (seen !== undefined) return seen;
  const token = ++lastBlockToken;
  blockTokens.set(block, token);
  return token;
}

export function persistFingerprint(session: Session): string {
  // Pasted image bytes can be megabytes. Like transcript blocks, queue rows
  // are immutable, so their identity detects edits without serializing bytes.
  const queue = (session.queuedMessages ?? []).map((message) => {
    let token = queuedMessageTokens.get(message);
    if (token === undefined) {
      token = ++lastQueuedMessageToken;
      queuedMessageTokens.set(message, token);
    }
    return token;
  });
  return `${JSON.stringify(persistableMeta(session, false))}|${queue.length ? (session.queueStatus ?? "active") : ""}:${queue.join(",")}|${session.orchestrationLeadId ?? ""}|${session.blocks
    .map(blockToken)
    .join(",")}`;
}

export async function listSessionsByProject(
  cwd: string,
): Promise<SessionSummary[]> {
  if (!cwd || cwd === "~") return [];
  const rows = await invoke<SessionSummary[]>("session_list_by_project", {
    cwd: normalizeProjectPath(cwd),
  });
  return rows.map(normalizeSummary);
}

export function rebaseProjectSessions(
  fromCwd: string,
  toCwd: string,
): Promise<void> {
  return invoke<void>("session_rebase_project", {
    fromCwd: normalizeProjectPath(fromCwd),
    toCwd: normalizeProjectPath(toCwd),
  });
}

export async function listLinkedSessions(): Promise<SessionSummary[]> {
  const rows = await invoke<SessionSummary[]>("session_list_linked");
  return rows.map(normalizeSummary);
}

/** Chats across every project, newest first; `idPrefix` also finds archived ones. */
export async function listRecentSessions(
  limit = 200,
  idPrefix?: string,
): Promise<SessionSummary[]> {
  const rows = await invoke<SessionSummary[]>("session_list_recent", {
    limit,
    idPrefix: idPrefix ?? null,
  });
  return Array.isArray(rows) ? rows.map(normalizeSummary) : [];
}

export type SessionSearchHit = {
  kind: "conversation" | "message";
  sessionId: string;
  cwd: string;
  harness: string;
  title: string;
  updatedAt: number;
  blockId?: string;
  role?: string;
  preview: string;
};

export type SessionSearchResult = {
  hits: SessionSearchHit[];
  truncated: boolean;
};

export async function searchSessions(options: {
  query: string;
  searchOwner: string;
  cwd?: string;
  includeArchived?: boolean;
}): Promise<SessionSearchResult> {
  const query = options.query.trim();
  if (!query) return { hits: [], truncated: false };
  const result = await invoke<SessionSearchResult>("session_search", {
    options: {
      query,
      searchOwner: options.searchOwner,
      ...(options.cwd && options.cwd !== "~"
        ? { cwd: normalizeProjectPath(options.cwd) }
        : {}),
      ...(options.includeArchived ? { includeArchived: true } : {}),
    },
  });
  return {
    hits: Array.isArray(result?.hits) ? result.hits : [],
    truncated: !!result?.truncated,
  };
}

export function cancelSessionSearch(searchOwner: string): Promise<void> {
  return invoke<void>("cancel_session_search", { searchOwner });
}

const irgatSavedBlocks = new Map<string, Block[]>();
const irgatBlockPayloads = new WeakMap<Block, Block | null>();
function irgatPersistedBlock(block: Block): Block | null {
  if (irgatBlockPayloads.has(block)) return irgatBlockPayloads.get(block)!;
  const payload = sanitizeBlock(block);
  irgatBlockPayloads.set(block, payload);
  return payload;
}

export const IRGAT_PAGE_TURNS = 10;
export type IrgatTranscriptPage = {
  blocks: Block[];
  before: number | null;
  hasNewer: boolean;
};

export async function getIrgatTranscriptPage(
  sessionId: string,
  options: {
    before?: number;
    beforeBlockId?: string;
    aroundBlockId?: string;
  } = {},
): Promise<IrgatTranscriptPage> {
  const page = await invoke<IrgatTranscriptPage>("irgat_session_page", {
    sessionId,
    before: options.before ?? null,
    beforeBlockId: options.beforeBlockId ?? null,
    aroundBlockId: options.aroundBlockId ?? null,
  });
  return {
    ...page,
    blocks: page.blocks
      .map((block) => sanitizeBlock(block, { hydrate: true }))
      .filter((block): block is Block => !!block),
  };
}

/**
 * An Irgat chat keeps only its latest page in memory; this walks back to its
 * first message. Ordinary sessions already hold their whole transcript.
 */
export async function wholeSessionBlocks(session: Session): Promise<Block[]> {
  let before = session.irgatTranscript?.before ?? null;
  let blocks = session.blocks;
  while (before != null) {
    const page = await getIrgatTranscriptPage(session.id, { before });
    if (page.blocks.length === 0 || page.before === before) break;
    const seen = new Set(blocks.map((block) => block.id));
    blocks = [...page.blocks.filter((block) => !seen.has(block.id)), ...blocks];
    before = page.before;
  }
  return blocks;
}

export function findIrgatTranscript(
  sessionId: string,
  query: string,
): Promise<string[]> {
  return invoke("irgat_session_find", { sessionId, query });
}

export async function getSession(sessionId: string): Promise<Session | null> {
  const record = await invoke<SessionRecord | null>(
    isIrgatSession(sessionId) ? "irgat_session_get" : "session_get",
    {
      sessionId,
    },
  );
  if (!record) return null;
  const session = recordToSession(record);
  syncLoadedBase(session, record);
  if (session.irgatTranscript) irgatSavedBlocks.set(sessionId, session.blocks);
  if (session.harness === "claude" && session.providerSessionId) {
    const toolIds = shellPlaceholderIds(session.blocks);
    if (toolIds.length) {
      try {
        const commands = await claudeShellCommands(
          session.providerSessionId,
          session.providerAccountId,
          toolIds,
        );
        const blocks = backfillClaudeShellCommands(session.blocks, commands);
        if (blocks !== session.blocks) {
          session.blocks = blocks;
          await upsertSession(session);
        }
      } catch {
        // A missing or unreadable Claude transcript must not block the session.
      }
    }
  }
  if (session.harness === "codex") {
    // Relabel from the command already saved on the row. Codex sends it with
    // the item and `shellCommandPreview` stores it as the preview title, so
    // this needs no disk read at all.
    const blocks = backfillCodexShellCommands(session.blocks);
    if (blocks !== session.blocks) {
      session.blocks = blocks;
      // A failed write must not cost the reader the session. The repair stays
      // in memory and the next load retries it.
      await upsertSession(session).catch(() => undefined);
    }
  }
  if (session.harness !== "omp" || !session.providerSessionId) {
    return recoverCursorSubagents(session);
  }
  try {
    const anchors = await ompSessionInterjections(session.providerSessionId);
    // Missing source order must not prevent the existing anchored repair.
    const source = ompStatusSplitTexts(session.blocks).length
      ? await ompActiveAssistantTexts(session.providerSessionId).catch(() => [])
      : [];
    const blocks = backfillOmpInterjections(session.blocks, anchors, source);
    if (blocks !== session.blocks) {
      session.blocks = blocks;
      // Persist before exposing the restored session to a new live turn.
      // Re-reading the source on later loads allows partial repairs to retry;
      // deterministic IDs ensure already repaired transcripts are not written.
      await upsertSession(session);
    }
  } catch {
    // Source logs may be absent/unreadable. Even a failed write must not stop
    // restore; the recovered in-memory boundaries can still be displayed.
  }
  return session;
}

export function backfillClaudeShellCommands(
  blocks: Block[],
  commands: Record<string, string>,
): Block[] {
  let changed = false;
  const repaired = blocks.map((block) => {
    const callId = block.tool?.callId;
    const value = callId ? commands[callId] : undefined;
    const command = typeof value === "string" ? value.trim() : undefined;
    if (
      block.role !== "tool" ||
      block.tool?.kind !== "execute" ||
      block.text.trim() !== "Shell" ||
      !command
    ) {
      return block;
    }
    changed = true;
    const title = titleFromToolInput("Bash", "execute", { command });
    return {
      ...block,
      text: title,
      tool: { ...block.tool, title },
    };
  });
  return changed ? repaired : blocks;
}

/** Exec rows that were saved without their command, keyed by their tool call. */
function shellPlaceholderIds(blocks: Block[]): string[] {
  return blocks.flatMap((block) =>
    block.role === "tool" &&
    block.tool?.kind === "execute" &&
    block.text.trim() === "Shell" &&
    block.tool.callId
      ? [block.tool.callId]
      : [],
  );
}

/**
 * Relabel exec rows that were saved without their command.
 *
 * The command is already on the row: Codex sends it with the item, and
 * `shellCommandPreview` stores it as the preview title. Reading it back from
 * there keeps whatever Codex chose to show the user — including anything it
 * redacted — and never re-reads a secret off disk into the transcript store. A
 * row saved without a usable preview has no command left to recover, so it keeps
 * its placeholder label.
 */
export function backfillCodexShellCommands(blocks: Block[]): Block[] {
  let changed = false;
  const repaired = blocks.map((block) => {
    if (
      block.role !== "tool" ||
      block.tool?.kind !== "execute" ||
      block.text.trim() !== "Shell"
    ) {
      return block;
    }
    const saved = block.tool.preview?.title?.trim();
    if (!saved || isWeakToolTitle(saved)) return block;
    changed = true;
    const { title, preview } = codexCommandPresentation({}, saved);
    return {
      ...block,
      text: title,
      tool: {
        ...block.tool,
        title,
        ...(preview ? { preview } : {}),
      },
    };
  });
  return changed ? repaired : blocks;
}

export async function deleteSession(
  sessionId: string,
  imagePaths: string[] = [],
): Promise<void> {
  deletedSessionIds.add(sessionId);
  try {
    // A lead with workers still has writes in flight. Finish those before
    // the deletion transaction strips their ownership metadata.
    const pendingWrites = [...sessionWriteQueues.entries()]
      .filter(
        ([queuedSessionId]) =>
          queuedSessionId === sessionId ||
          sessionWriteLeadById.get(queuedSessionId) === sessionId,
      )
      .map(([, pending]) => pending);
    if (pendingWrites.length > 0) await Promise.all(pendingWrites);
    await enqueueSessionWrite(sessionId, () =>
      invoke<void>("session_delete", { sessionId, imagePaths }),
    );
    irgatSavedBlocks.delete(sessionId);
    writeBases.delete(sessionId);
    forgetAdhdChat(sessionId);
    forgetPonytailChat(sessionId);
    forgetStandingPrompt(sessionId);
    forgetCompactionSeen(sessionId);
    forgetRemoteModes(sessionId);
    releaseSessionState(sessionId);
    const tombstone = setTimeout(
      () => deletedSessionIds.delete(sessionId),
      60_000,
    );
    if (typeof tombstone === "object") tombstone.unref();
  } catch (error) {
    deletedSessionIds.delete(sessionId);
    throw error;
  }
}

/** Delete a draft-only record while allowing its still-open blank session id to be saved later. */
export async function discardDraftSessionRecord(
  sessionId: string,
): Promise<void> {
  await enqueueSessionWrite(sessionId, () =>
    invoke<void>("session_delete", { sessionId, imagePaths: [] }),
  );
  irgatSavedBlocks.delete(sessionId);
  writeBases.delete(sessionId);
}

export async function setSessionArchived(
  sessionId: string,
  archived: boolean,
): Promise<void> {
  await enqueueSessionWrite(sessionId, () =>
    invoke<void>("session_set_archived", { sessionId, archived }),
  );
}

export async function setSessionPinned(
  sessionId: string,
  pinned: boolean,
): Promise<void> {
  await invoke<void>("session_set_pinned", { sessionId, pinned });
}

export async function setSessionLinkedWorkItem(
  sessionId: string,
  value: LinkedWorkItem | undefined,
): Promise<void> {
  const linkedWorkItem = sanitizeLinkedWorkItem(value);
  await enqueueSessionWrite(sessionId, () =>
    invoke<void>("session_set_linked_work_item", {
      sessionId,
      linkedWorkItem: linkedWorkItem ?? null,
    }),
  );
}

/** Drain pending saves before a worktree removal changes stored session context. */
export async function flushSessionWrites(): Promise<void> {
  await Promise.all([...sessionWriteQueues.values()]);
}

/**
 * `session_set_in_flight` runs off the main thread, so two replaces could
 * otherwise land in either order and restore a stale busy snapshot.
 */
let inFlightWrite: Promise<unknown> = Promise.resolve();

export async function replaceInFlightSessions(
  refs: { sessionId: string; cwd: string }[],
): Promise<void> {
  const run = inFlightWrite
    .catch(() => undefined)
    .then(() =>
      invoke("session_set_in_flight", {
        sessions: refs.map((ref) => ({
          sessionId: ref.sessionId,
          cwd: normalizeProjectPath(ref.cwd),
        })),
      }),
    );
  inFlightWrite = run;
  await run;
}

/** Kept across Vite reloads; boot must not delete the only copy. */
export async function listInFlightSessions(): Promise<
  { sessionId: string; cwd: string }[]
> {
  const rows = await invoke<{ sessionId: string; cwd: string }[]>(
    "session_list_in_flight",
  );
  return Array.isArray(rows) ? rows : [];
}

/** Destructive: the first window to boot after a quit owns these chats. */
export async function takeInFlightSessions(): Promise<
  { sessionId: string; cwd: string }[]
> {
  const rows = await invoke<{ sessionId: string; cwd: string }[]>(
    "session_take_in_flight",
  );
  return Array.isArray(rows) ? rows : [];
}

/**
 * `workspace_set_snapshot` runs off the main thread, so two saves could
 * otherwise finish out of order and keep an older layout.
 */
let workspaceWrite: Promise<unknown> = Promise.resolve();

export async function saveWorkspaceSnapshot(snapshot: unknown): Promise<void> {
  const run = workspaceWrite
    .catch(() => undefined)
    .then(() => invoke("workspace_set_snapshot", { snapshot }));
  workspaceWrite = run;
  await run;
}

export async function loadWorkspaceSnapshot(): Promise<unknown | null> {
  const raw = await invoke<unknown | null>("workspace_get_snapshot");
  return raw ?? null;
}

function sanitizeBlock(
  block: Block,
  options?: { hydrate?: boolean },
): Block | null {
  const next: Block = {
    id: block.id,
    role: block.role,
    text: block.text,
  };
  if (block.attachments?.length) {
    next.attachments = block.attachments.map(persistableAttachment);
  }
  const image = sanitizeGeneratedImage(block.image);
  if (block.role === "image" && !image) return null;
  if (image) next.image = image;
  if (block.startedAt != null) next.startedAt = block.startedAt;
  if (block.durationMs != null) next.durationMs = block.durationMs;
  if (
    (block.role === "assistant" || block.role === "approval") &&
    typeof block.irgatHabit?.id === "string" &&
    block.irgatHabit.id.trim() &&
    typeof block.irgatHabit.name === "string" &&
    block.irgatHabit.name.trim() &&
    typeof block.irgatHabit.at === "number" &&
    Number.isFinite(block.irgatHabit.at)
  ) {
    next.irgatHabit = {
      id: block.irgatHabit.id,
      name: block.irgatHabit.name,
      at: block.irgatHabit.at,
    };
  }
  if (
    (block.role === "user" || block.role === "assistant") &&
    typeof block.liveVoice?.at === "number" &&
    Number.isFinite(block.liveVoice.at)
  ) {
    next.liveVoice = {
      at: block.liveVoice.at,
      ...(block.liveVoice.interrupted === true ? { interrupted: true } : {}),
    };
  }
  if (block.role === "user" && typeof block.sentAt === "number")
    next.sentAt = block.sentAt;
  const turnModel = sanitizeTurnModel(block.turnModel);
  if (block.role === "user" && turnModel) next.turnModel = turnModel;
  if (block.role === "user" && block.draft) next.draft = true;
  if (block.role === "user" && block.irgat) next.irgat = true;
  const sender = block.role === "user" ? sanitizeIrgatSender(block.fromIrgat) : undefined;
  if (sender) next.fromIrgat = sender;
  if (
    block.role === "user" &&
    (block.intent === "plan" || block.intent === "orchestrate")
  )
    next.intent = block.intent;
  if (
    block.role === "user" &&
    typeof block.appRequestId === "string" &&
    /^[A-Za-z0-9_-]{1,512}$/.test(block.appRequestId)
  )
    next.appRequestId = block.appRequestId;
  if (
    block.role === "user" &&
    typeof block.providerTurnId === "string" &&
    isPersistableId(block.providerTurnId)
  )
    next.providerTurnId = block.providerTurnId;
  if (
    block.role === "user" &&
    typeof block.orchestrationLeadId === "string" &&
    isPersistableId(block.orchestrationLeadId)
  )
    next.orchestrationLeadId = block.orchestrationLeadId;
  // Without this the transcript would show the app's orchestration turns as
  // the user's own after a reload.
  if (block.role === "user" && block.internal) next.internal = true;
  const completion = sanitizeIrgatSessionCompletion(block.irgatSessionCompletion);
  if (block.role === "user" && block.internal && completion)
    next.irgatSessionCompletion = completion;
  const spawned = sanitizeIrgatSpawnedSessions(block.irgatSpawnedSessions);
  if (block.role === "user" && spawned.length)
    next.irgatSpawnedSessions = spawned;
  const turnMetrics = sanitizeTurnMetrics(block.turnMetrics);
  if (block.role === "user" && turnMetrics) next.turnMetrics = turnMetrics;
  if (block.tool) next.tool = block.tool;
  const secretRequest =
    block.role === "system" ? sanitizeSecretRequest(block.secretRequest) : undefined;
  if (secretRequest) next.secretRequest = secretRequest;
  const secretApproval =
    block.role === "system" ? sanitizeSecretApproval(block.secretApproval) : undefined;
  if (secretApproval) next.secretApproval = secretApproval;
  const projectAccess = block.irgatProjectAccess;
  if (block.role === "approval" &&
      typeof projectAccess?.irgatId === "string" && projectAccess.irgatId.trim() &&
      typeof projectAccess.project === "string" && projectAccess.project.trim() &&
      typeof block.approval?.requestId === "number" && Number.isFinite(block.approval.requestId)) {
    next.irgatProjectAccess = {
      irgatId: projectAccess.irgatId, project: projectAccess.project,
      ...(typeof projectAccess.userTurnId === "string" ? { userTurnId: projectAccess.userTurnId } : {}),
    };
    next.approval = { ...block.approval };
  } else if (block.role === "approval" && block.irgatProposal &&
      typeof block.approval?.requestId === "number" && Number.isFinite(block.approval.requestId)) {
    const proposal = sanitizeIrgatProposal(block.irgatProposal);
    if (proposal) next.irgatProposal = proposal;
    if (proposal || block.approval.decided) next.approval = { ...block.approval };
    else return null;
  } else if (block.approval?.decided) {
    next.approval = {
      requestId: block.approval.requestId,
      decided: block.approval.decided,
    };
  } else if (block.approval && !block.approval.decided) {
    // Drop stale live approval prompts; request ids don't survive restarts.
    if (block.role === "approval") return null;
  }
  const agentRun = sanitizeAgentRun(block.agentRun);
  if (agentRun) next.agentRun = agentRun;
  const taskList = sanitizeTaskList(block.taskList);
  if (taskList) next.taskList = taskList;
  else if (block.role === "tasks") return null;
  const plan = sanitizePlan(block.plan, block.text);
  if (block.orchestration)
    next.orchestration = restoreOrchestrationProposal(block.orchestration);
  if (plan) next.plan = plan;
  else if (block.role === "plan") {
    next.plan = { status: "ready", originalText: block.text };
  }
  const handoff = sanitizeHandoff(block.handoff);
  if (handoff) next.handoff = handoff;
  else if (block.role === "handoff") return null;
  const secondOpinion = sanitizeSecondOpinion(block.secondOpinion);
  if (secondOpinion) next.secondOpinion = secondOpinion;
  if (block.role === "user") {
    const btwThreads = sanitizeBtwThreads(
      block.btwThreads,
      options?.hydrate === true,
    );
    if (btwThreads) next.btwThreads = btwThreads;
  }
  const noteCard = sanitizeNoteCard(block.noteCard);
  if (noteCard) next.noteCard = noteCard;
  if (Array.isArray(block.artifactCards)) {
    const cards = block.artifactCards.flatMap((card) => {
      if (
        !card ||
        !ARTIFACT_KINDS.includes(card.kind) ||
        typeof card.id !== "string" ||
        !isPersistableId(card.id) ||
        typeof card.title !== "string" ||
        !card.title.trim()
      )
        return [];
      return [
        {
          id: card.id,
          kind: card.kind,
          title: card.title.slice(0, 200),
          ...(typeof card.summary === "string" && card.summary.trim()
            ? { summary: card.summary.slice(0, 280) }
            : {}),
        },
      ];
    });
    if (cards.length) next.artifactCards = cards;
  }
  if (Array.isArray(block.irgatCards)) {
    const cards = sanitizeIrgatCards(block.irgatCards);
    if (cards.length) next.irgatCards = cards;
  }
  if (
    block.role === "user" &&
    typeof block.ciContext === "string" &&
    block.ciContext
  ) {
    next.ciContext = block.ciContext;
  }
  // Interjection chrome survives restarts only on system blocks; a malformed
  // payload keeps the ordinary system row rather than losing its body.
  if (block.role === "system") {
    const interjection = sanitizeInterjection(block.interjection);
    if (interjection) next.interjection = interjection;
    const forkPoint = sanitizeForkPoint(block.forkPoint);
    if (forkPoint) next.forkPoint = forkPoint;
    if (block.notice === "error" || block.notice === "interrupt") {
      next.notice = block.notice;
    }
  }
  return next;
}

function sanitizeNestedId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const id = value.trim();
  if (!id || id.length > 256 || /[\u0000-\u001f]/.test(id)) return undefined;
  return id;
}
function sanitizeStringRecord(
  value: unknown,
): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const next: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    const safeKey = sanitizeNestedId(key);
    const safeValue = sanitizeNestedId(raw);
    if (safeKey && safeValue) next[safeKey] = safeValue;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

/** Ids must pass Rust `validate_id` later, when the switch is reverted or sent. */
export function sanitizePendingSwitch(
  value: unknown,
): PendingHarnessSwitch | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (!(HARNESSES as unknown[]).includes(record.from)) return undefined;
  if (typeof record.fromModel !== "string") return undefined;
  const id = (raw: unknown) =>
    typeof raw === "string" && isPersistableId(raw) ? raw : undefined;
  const fromProviderSessionId = id(record.fromProviderSessionId);
  const fromProviderAccountId = id(record.fromProviderAccountId);
  return {
    from: record.from as HarnessId,
    fromModel: record.fromModel,
    fromSettings: sanitizeStringRecord(record.fromSettings) ?? {},
    ...(fromProviderSessionId ? { fromProviderSessionId } : {}),
    ...(fromProviderAccountId ? { fromProviderAccountId } : {}),
    ...(record.skipOutgoingRecap === true ? { skipOutgoingRecap: true } : {}),
  };
}

function sanitizeTimestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function sanitizeBtwMessage(value: unknown): BtwMessage | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const id = sanitizeNestedId(record.id);
  const text = typeof record.text === "string" ? record.text : undefined;
  const createdAt = sanitizeTimestamp(record.createdAt);
  const role =
    record.role === "user" || record.role === "assistant"
      ? record.role
      : undefined;
  if (!id || text == null || createdAt == null || !role) return undefined;
  const blocks = Array.isArray(record.blocks)
    ? record.blocks.flatMap((block) => {
        const next = sanitizeBlock(block as Block);
        return next ? [next] : [];
      })
    : [];
  return {
    id,
    role,
    text,
    createdAt,
    ...(blocks.length > 0 ? { blocks } : {}),
  };
}

function sanitizeBtwThreads(
  value: unknown,
  hydrate: boolean,
): BtwThread[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const threads = value.flatMap((entry): BtwThread[] => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return [];
    }
    const record = entry as Record<string, unknown>;
    const id = sanitizeNestedId(record.id);
    const sourceEndBlockId = sanitizeNestedId(record.sourceEndBlockId);
    const createdAt = sanitizeTimestamp(record.createdAt);
    const updatedAt = sanitizeTimestamp(record.updatedAt);
    const status =
      record.status === "running" ||
      record.status === "ready" ||
      record.status === "error"
        ? record.status
        : undefined;
    const messages = Array.isArray(record.messages)
      ? record.messages.flatMap((message) => {
          const next = sanitizeBtwMessage(message);
          return next ? [next] : [];
        })
      : [];
    if (
      !id ||
      !sourceEndBlockId ||
      createdAt == null ||
      updatedAt == null ||
      !status ||
      messages.length === 0
    ) {
      return [];
    }
    const error = typeof record.error === "string" ? record.error.trim() : "";
    const model = typeof record.model === "string" ? record.model.trim() : "";
    const harness =
      typeof record.harness === "string" &&
      record.harness.trim() &&
      HARNESSES.includes(record.harness as HarnessId)
        ? (record.harness as HarnessId)
        : undefined;
    const modelSettings = sanitizeStringRecord(record.modelSettings);
    const providerThreadId = sanitizeNestedId(record.providerThreadId);
    const interrupted = hydrate && status === "running";
    return [
      {
        id,
        sourceEndBlockId,
        createdAt,
        updatedAt,
        status: interrupted ? "error" : status,
        messages,
        ...(harness ? { harness } : {}),
        ...(model ? { model } : {}),
        ...(modelSettings ? { modelSettings } : {}),
        ...(providerThreadId ? { providerThreadId } : {}),
        ...(interrupted
          ? {
              error:
                error ||
                "This by-the-way request was interrupted before reload.",
            }
          : error
            ? { error }
            : {}),
      },
    ];
  });
  return threads.length > 0 ? threads : undefined;
}

function sanitizeGeneratedImage(
  value: unknown,
): GeneratedImageMeta | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const path = typeof record.path === "string" ? record.path.trim() : "";
  const name = typeof record.name === "string" ? record.name.trim() : "";
  const mimeType =
    typeof record.mimeType === "string" ? record.mimeType.trim() : "";
  const size = record.size;
  if (
    !path ||
    !name ||
    !mimeType.startsWith("image/") ||
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size <= 0
  ) {
    return undefined;
  }
  const alt = typeof record.alt === "string" ? record.alt.trim() : "";
  return {
    path,
    name,
    mimeType,
    size,
    ...(alt ? { alt } : {}),
  };
}

function sanitizeTurnMetrics(value: unknown): TurnMetrics | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  const number = (key: keyof TurnMetrics): number | undefined => {
    const candidate = rec[key];
    return typeof candidate === "number" &&
      Number.isFinite(candidate) &&
      candidate >= 0
      ? candidate
      : undefined;
  };
  const metrics: TurnMetrics = {
    ...(number("inputTokens") != null
      ? { inputTokens: number("inputTokens") }
      : {}),
    ...(number("outputTokens") != null
      ? { outputTokens: number("outputTokens") }
      : {}),
    ...(number("cacheReadTokens") != null
      ? { cacheReadTokens: number("cacheReadTokens") }
      : {}),
    ...(number("cacheWriteTokens") != null
      ? { cacheWriteTokens: number("cacheWriteTokens") }
      : {}),
    ...(number("cacheHitPercent") != null
      ? { cacheHitPercent: number("cacheHitPercent") }
      : {}),
    ...(number("costUsd") != null ? { costUsd: number("costUsd") } : {}),
  };
  return Object.keys(metrics).length > 0 ? metrics : undefined;
}

function sanitizeTurnModel(value: unknown): TurnModel | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const harness = record.harness;
  const id = typeof record.id === "string" ? record.id.trim() : "";
  const name = typeof record.name === "string" ? record.name.trim() : "";
  if (
    typeof harness !== "string" ||
    !HARNESSES.includes(harness as HarnessId) ||
    !id ||
    !name
  ) {
    return undefined;
  }
  return { harness: harness as HarnessId, id, name };
}

function sanitizeForkPoint(
  value: Block["forkPoint"],
): Block["forkPoint"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const { fromSessionId, fromTitle } = value as Record<string, unknown>;
  if (typeof fromSessionId !== "string" || !fromSessionId) return undefined;
  return {
    fromSessionId,
    fromTitle: typeof fromTitle === "string" ? fromTitle.slice(0, 200) : "",
  };
}

function sanitizeInterjection(
  value: Block["interjection"],
): InterjectionMeta | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const customType =
    typeof record.customType === "string" ? record.customType.trim() : "";
  if (!customType) return undefined;
  const severity = record.severity;
  return {
    customType,
    ...(severity === "nit" || severity === "concern" || severity === "blocker"
      ? { severity }
      : {}),
  };
}

function sanitizePlan(value: unknown, text: string): PlanBlockMeta | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const status = record.status;
  if (
    status !== "streaming" &&
    status !== "ready" &&
    status !== "building" &&
    status !== "built"
  ) {
    return null;
  }
  const key = typeof record.key === "string" ? record.key.trim() : "";
  const originalText =
    typeof record.originalText === "string" ? record.originalText : text;
  const approvedText =
    typeof record.approvedText === "string" ? record.approvedText : "";
  return {
    ...(key ? { key } : {}),
    // A restarted app cannot still be executing this approval.
    status: status === "streaming" || status === "building" ? "ready" : status,
    ...(originalText ? { originalText } : {}),
    ...(approvedText ? { approvedText } : {}),
    ...(record.edited === true ? { edited: true } : {}),
  };
}

/**
 * How much of a delegated run's trail a saved session keeps. Reopening a
 * session is for reading what the subagent concluded, not for replaying every
 * call it made, and a long run would otherwise dominate the snapshot.
 */
const PERSISTED_AGENT_STEPS = 100;

function sanitizeAgentRun(value: unknown): AgentRunMeta | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.steps)) return null;
  const steps = record.steps.flatMap((entry): AgentStep[] => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const row = entry as Record<string, unknown>;
    const id = typeof row.id === "string" ? row.id : "";
    const kind = row.kind;
    if (
      !id ||
      (kind !== "tool" && kind !== "message" && kind !== "reasoning")
    ) {
      return [];
    }
    const text = typeof row.text === "string" ? row.text : "";
    return [
      {
        id,
        kind,
        text,
        ...(typeof row.toolKind === "string" ? { toolKind: row.toolKind } : {}),
        ...(typeof row.status === "string" ? { status: row.status } : {}),
        ...(typeof row.detail === "string" ? { detail: row.detail } : {}),
        ...(row.preview && typeof row.preview === "object"
          ? { preview: row.preview as AgentStep["preview"] }
          : {}),
      },
    ];
  });
  const name = typeof record.name === "string" ? record.name.trim() : "";
  if (!name && steps.length === 0) return null;
  return {
    name: name || "Subagent",
    ...(typeof record.model === "string" && record.model.trim()
      ? { model: record.model.trim() }
      : {}),
    ...(typeof record.agentType === "string" && record.agentType.trim()
      ? { agentType: record.agentType.trim() }
      : {}),
    steps: steps.slice(-PERSISTED_AGENT_STEPS),
  };
}

function sanitizeTaskList(value: unknown): TaskListMeta | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.items)) return null;
  const items = record.items.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const row = item as Record<string, unknown>;
    const text = typeof row.text === "string" ? row.text.trim() : "";
    const status = row.status;
    if (
      !text ||
      (status !== "pending" &&
        status !== "in_progress" &&
        status !== "completed" &&
        status !== "cancelled")
    ) {
      return [];
    }
    const id =
      typeof row.id === "string"
        ? row.id.trim()
        : typeof row.id === "number" && Number.isFinite(row.id)
          ? String(row.id)
          : "";
    return [
      { ...(id ? { id } : {}), text, status },
    ] satisfies TaskListMeta["items"];
  });
  if (items.length === 0) return null;
  const key = typeof record.key === "string" ? record.key.trim() : "";
  const providerSessionId =
    typeof record.providerSessionId === "string"
      ? record.providerSessionId.trim()
      : "";
  const explanation =
    typeof record.explanation === "string" ? record.explanation.trim() : "";
  return {
    ...(key ? { key } : {}),
    ...(providerSessionId ? { providerSessionId } : {}),
    ...(explanation ? { explanation } : {}),
    items,
  };
}

function normalizeSummary(summary: SessionSummary): SessionSummary {
  const linkedWorkItem = sanitizeLinkedWorkItem(summary.linkedWorkItem);
  return {
    ...summary,
    harness: asHarness(summary.harness),
    runtimeMode: asRuntimeMode(summary.runtimeMode),
    ...(summary.providerSessionId
      ? { providerSessionId: summary.providerSessionId }
      : {}),
    ...(summary.branch ? { branch: summary.branch } : {}),
    ...(summary.repo ? { repo: summary.repo } : {}),
    additions: summary.additions ?? 0,
    deletions: summary.deletions ?? 0,
    archived: summary.archived || undefined,
    pinned: summary.pinned || undefined,
    draft: summary.draft || undefined,
    sidebarHidden: summary.sidebarHidden === true || undefined,
    linkedWorkItem,
    ...(typeof summary.automationId === "string" &&
    isPersistableId(summary.automationId)
      ? { automationId: summary.automationId }
      : {}),
  };
}

function summaryFromRecord(record: SessionRecord): SessionSummary {
  return {
    id: record.id,
    cwd: record.cwd,
    harness: asHarness(record.harness),
    model: record.model,
    runtimeMode: asRuntimeMode(record.runtimeMode),
    title: record.title,
    ...(record.providerSessionId
      ? { providerSessionId: record.providerSessionId }
      : {}),
    ...(record.branch ? { branch: record.branch } : {}),
    ...(record.worktreeCwd ? { worktreeCwd: record.worktreeCwd } : {}),
    ...(record.worktreeRemoved ? { worktreeRemoved: true } : {}),
    ...(record.linkedWorkItem ? { linkedWorkItem: record.linkedWorkItem } : {}),
    ...(record.automationId ? { automationId: record.automationId } : {}),
    ...(record.sidebarHidden ? { sidebarHidden: true } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    revision: record.revision ?? 0,
  };
}

/**
 * `live` reads a copy another window just saved: its queue is still running
 * there, so it is not paused the way a restart pauses it.
 */
function recordToSession(
  record: SessionRecord,
  { live = false }: { live?: boolean } = {},
): Session {
  const droppedFollowThroughBlockIds = new Set(
    Array.isArray(record.queuedMessages)
      ? record.queuedMessages.flatMap((entry) => {
          if (!entry || typeof entry !== "object") return [];
          const message = entry as QueuedMessage;
          if (
            typeof message.text !== "string" ||
            !message.text.trimStart().startsWith(FOLLOW_THROUGH_TAG)
          )
            return [];
          return [
            ...(typeof message.id === "string" ? [message.id] : []),
            ...(typeof message.blockId === "string" ? [message.blockId] : []),
          ];
        })
      : [],
  );
  const blocks = Array.isArray(record.blocks)
    ? record.blocks
        .map((block) => sanitizeBlock(block, { hydrate: true }))
        .filter(
          (block): block is Block =>
            block != null &&
            !(
              droppedFollowThroughBlockIds.has(block.id) &&
              block.role === "user" &&
              !block.internal &&
              block.text.trimStart().startsWith(FOLLOW_THROUGH_TAG)
            ),
        )
    : [];
  const linkedWorkItem = sanitizeLinkedWorkItem(record.linkedWorkItem);
  const queuedMessages = sanitizeQueuedMessages(record.queuedMessages);
  const pendingSwitch = sanitizePendingSwitch(record.pendingSwitch);
  return {
    id: record.id,
    sidebarHidden: record.sidebarHidden === true || undefined,
    cwd: record.cwd,
    harness: asHarness(record.harness),
    model: record.model,
    modelSettings:
      record.modelSettings && typeof record.modelSettings === "object"
        ? record.modelSettings
        : {},
    runtimeMode: asRuntimeMode(record.runtimeMode),
    title: record.title,
    blocks,
    // A restart interrupted the active turn. Let the user resume pending work.
    ...(queuedMessages.length
      ? {
          queuedMessages,
          queueStatus: live ? (record.queueStatus ?? "active") : ("paused" as const),
        }
      : {}),
    ...(record.irgatTranscript ? { irgatTranscript: record.irgatTranscript } : {}),
    busy: false,
    orchestrationLeadId:
      record.orchestrationLeadId ??
      blocks.find(
        (block) =>
          block.orchestrationLeadId && block.orchestrationLeadId !== record.id,
      )?.orchestrationLeadId,
    ...(record.providerSessionId
      ? { providerSessionId: record.providerSessionId }
      : {}),
    ...(record.providerAccountId
      ? { providerAccountId: record.providerAccountId }
      : {}),
    ...(pendingSwitch ? { pendingSwitch } : {}),
    ...(record.branch ? { branch: record.branch } : {}),
    ...(record.worktreeCwd ? { worktreeCwd: record.worktreeCwd } : {}),
    ...(record.worktreeRemoved ? { worktreeRemoved: true } : {}),
    ...(linkedWorkItem ? { linkedWorkItem } : {}),
    ...(record.automationId && isPersistableId(record.automationId)
      ? { automationId: record.automationId }
      : {}),
    ...(contextFromRecord(record) ?? {}),
  };
}

/**
 * Last known reading from a stored session. The harness re-reports on the next
 * turn, so this only has to survive until then.
 */
function contextFromRecord(
  record: SessionRecord,
): { context: ContextUsage } | undefined {
  const used = record.contextUsed;
  if (typeof used !== "number" || !Number.isFinite(used) || used <= 0) {
    return undefined;
  }
  const window = record.contextWindow;
  return {
    context:
      typeof window === "number" && Number.isFinite(window) && window > 0
        ? { used, window }
        : { used },
  };
}

function asHarness(value: string): HarnessId {
  return (HARNESSES as string[]).includes(value)
    ? (value as HarnessId)
    : "cursor";
}

const HANDOFF_STATUSES: HandoffStatus[] = ["preparing", "ready"];

function sanitizeHandoff(value: Block["handoff"]): HandoffMeta | undefined {
  if (!value) return undefined;
  if (!(HARNESSES as string[]).includes(value.from)) return undefined;
  if (!(HARNESSES as string[]).includes(value.to)) return undefined;
  if (!HANDOFF_STATUSES.includes(value.status)) return undefined;
  const interrupted = value.status === "preparing";
  return {
    from: value.from,
    to: value.to,
    status: "ready",
    pending: interrupted || !!value.pending,
  };
}

function sanitizeSecondOpinion(
  value: Block["secondOpinion"],
): SecondOpinionMeta | undefined {
  if (!value) return undefined;
  if (!(HARNESSES as string[]).includes(value.from)) return undefined;
  if (!(HARNESSES as string[]).includes(value.to)) return undefined;
  const request =
    typeof value.request === "string" ? value.request.trim().slice(0, 240) : "";
  const files =
    typeof value.files === "number" && Number.isFinite(value.files)
      ? Math.max(0, Math.round(value.files))
      : 0;
  return {
    from: value.from,
    to: value.to,
    ...(request ? { request } : {}),
    ...(files > 0 ? { files } : {}),
    ...(value.kind === "handoff" ? { kind: "handoff" as const } : {}),
  };
}

function sanitizeNoteCard(value: Block["noteCard"]): Block["noteCard"] {
  if (!value || typeof value !== "object") return undefined;
  const id = typeof value.id === "string" ? value.id.trim() : "";
  if (!id) return undefined;
  const slug = typeof value.slug === "string" ? value.slug.trim() : "";
  const title = typeof value.title === "string" ? value.title.trim() : "";
  const sourceCwd =
    typeof value.sourceCwd === "string" ? value.sourceCwd.trim() : "";
  return {
    id,
    slug,
    title,
    ...(sourceCwd ? { sourceCwd } : {}),
  };
}

function asRuntimeMode(value: string): RuntimeMode {
  return (RUNTIME_MODES as string[]).includes(value)
    ? (value as RuntimeMode)
    : "supervised";
}
