import { createHash, randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { renameHostWorktreeBranch, resolveHostWorktree } from "./git-worktrees";
import {
  applyHarnessEvent,
  stopStreaming,
} from "../src/integrations/harness/core/apply";
import { resolveModel } from "../src/features/sessions/model/models";
import { isVisionImage } from "../src/features/sessions/model/attachments";
import {
  COMPACTED_STATUS_KEY,
  type HarnessEvent,
  type HarnessSessionInput,
} from "../src/integrations/harness/core/types";
import { planFork, forkedSession } from "../src/features/sessions/model/forkSession";
import { lastUserTurnStartIndex } from "../src/features/sessions/model/editLastTurn";
import { wrapHandoffPrompt } from "../src/features/sessions/model/handoff";
import {
  HARNESS_LABEL,
  RUNTIME_MODES,
  canReplaceSessionTitle,
  formatSessionTitle,
  titleFromPrompt,
  type Attachment,
  type QueuedMessage,
  type Session,
} from "../src/features/sessions/model/session";
import { namedWorktreeBranch } from "../src/features/source-control/model/worktrees";
import {
  isRemoteProvider,
  type HostCommand,
  type HostSession,
  type CommandReceipt,
  type RemoteProvider,
  type SessionSync,
} from "../src/features/connections/model/protocol";
import type { HostProvider } from "./providers";
import { HostStore } from "./store";
import { parseRemoteAttachments, resolveAttachments } from "./attachments";
import { isNamedAccountId } from "./claude-accounts";

const MAX_QUEUED = 20;

// Streamed output is written in batches. Anything a user may need to act on
// (approvals, questions, errors, completion) is written immediately.
const FLUSH_MS = 120;
const BATCHED = new Set<string>([
  "message.delta",
  "reasoning.delta",
  "tool.updated",
  "agent.step",
  "status",
]);

const text = (value: unknown, label: string, max = 128): string => {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > max ||
    value.includes("\0")
  )
    throw new Error(`Invalid ${label}`);
  return value;
};

function modelSettings(value: unknown): Record<string, string> {
  if (value == null) return {};
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid model settings");
  const entries = Object.entries(value);
  if (
    entries.length > 20 ||
    entries.some(
      ([key, setting]) =>
        !/^[a-zA-Z][a-zA-Z0-9]{0,63}$/.test(key) ||
        typeof setting !== "string" ||
        setting.length > 128 ||
        setting.includes("\0"),
    )
  )
    throw new Error("Invalid model settings");
  return Object.fromEntries(entries) as Record<string, string>;
}

/** A user message and its uploaded files; text may be empty only with files. */
function message(v: Record<string, unknown>) {
  const attachments = parseRemoteAttachments(v.attachments);
  if (
    typeof v.text !== "string" ||
    v.text.length > 256_000 ||
    v.text.includes("\0") ||
    (!v.text.trim() && attachments.length === 0)
  )
    throw new Error("Invalid prompt");
  return { text: v.text, ...(attachments.length ? { attachments } : {}) };
}

const isUserTurn = (block: Session["blocks"][number]) =>
  block.role === "user" && !block.draft;

/** Images small enough for a vision model travel inline. */
function withImageData(attachments: Attachment[] = []): Attachment[] {
  return attachments.map((file) =>
    isVisionImage(file.mimeType) && file.path && file.size <= 20 * 1024 * 1024
      ? { ...file, data: readFileSync(file.path).toString("base64") }
      : file,
  );
}

export function parseCommand(input: unknown): HostCommand {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("Invalid command");
  const v = input as Record<string, unknown>;
  const commandId = text(v.commandId, "command ID");
  if (v.type === "create") {
    if (
      !isRemoteProvider(v.harness) ||
      !RUNTIME_MODES.includes(v.runtimeMode as never)
    )
      throw new Error("Invalid provider or permission mode");
    if (
      v.autoWorktreeBranch !== undefined &&
      (v.worktreeCwd === undefined ||
        typeof v.autoWorktreeBranch !== "string" ||
        !/^irgat\/[a-z0-9]{8}$/.test(v.autoWorktreeBranch))
    )
      throw new Error("Invalid automatically created worktree branch");
    const account =
      v.providerAccountId === undefined || v.providerAccountId === "default"
        ? undefined
        : v.providerAccountId;
    if (account !== undefined && (v.harness !== "claude" || !isNamedAccountId(account)))
      throw new Error("Invalid provider account");
    if (
      v.resumeProviderSessionId !== undefined &&
      (typeof v.resumeProviderSessionId !== "string" ||
        !/^[A-Za-z0-9._:-]{1,200}$/.test(v.resumeProviderSessionId))
    )
      throw new Error("Invalid provider session to resume");
    return {
      type: "create",
      commandId,
      projectId: text(v.projectId, "project ID"),
      ...(v.worktreeCwd !== undefined
        ? { worktreeCwd: text(v.worktreeCwd, "working copy", 4096) }
        : {}),
      ...(v.autoWorktreeBranch !== undefined
        ? { autoWorktreeBranch: v.autoWorktreeBranch as string }
        : {}),
      harness: v.harness,
      model: text(v.model, "model", 200),
      ...(v.modelSettings !== undefined
        ? { modelSettings: modelSettings(v.modelSettings) }
        : {}),
      runtimeMode: v.runtimeMode as Session["runtimeMode"],
      ...(account ? { providerAccountId: account } : {}),
      ...(v.resumeProviderSessionId !== undefined
        ? { resumeProviderSessionId: v.resumeProviderSessionId as string }
        : {}),
    };
  }
  const sessionId = text(v.sessionId, "session ID");
  if (v.type === "queue") {
    if (v.intent !== undefined && !["default", "plan", "build"].includes(String(v.intent)))
      throw new Error("Invalid turn intent");
    return {
      type: "queue",
      commandId,
      sessionId,
      ...message(v),
      ...(v.intent ? { intent: v.intent as "default" | "plan" | "build" } : {}),
    };
  }
  if (v.type === "unqueue")
    return { type: "unqueue", commandId, sessionId, queuedId: text(v.queuedId, "queued message ID") };
  if (v.type === "fork")
    return {
      type: "fork",
      commandId,
      sessionId,
      ...(v.throughBlockId !== undefined
        ? { throughBlockId: text(v.throughBlockId, "block ID") }
        : {}),
    };
  if (v.type === "editLastUserMessage")
    return { type: "editLastUserMessage", commandId, sessionId, ...message(v) };
  if (v.type === "configure") {
    if (!RUNTIME_MODES.includes(v.runtimeMode as never))
      throw new Error("Invalid permission mode");
    return {
      type: "configure",
      commandId,
      sessionId,
      model: text(v.model, "model", 200),
      modelSettings: modelSettings(v.modelSettings),
      runtimeMode: v.runtimeMode as Session["runtimeMode"],
    };
  }
  if (v.type === "compact") return { type: "compact", commandId, sessionId };
  if (v.type === "send" || v.type === "draft") {
    const attachments = parseRemoteAttachments(v.attachments);
    if (
      typeof v.text !== "string" ||
      v.text.length > 256_000 ||
      v.text.includes("\0") ||
      (!v.text.trim() &&
        attachments.length === 0 &&
        !(v.type === "send" && v.draftBlockId !== undefined))
    )
      throw new Error("Invalid prompt");
    if (
      v.type === "send" &&
      v.intent !== undefined &&
      !["default", "plan", "build"].includes(String(v.intent))
    )
      throw new Error("Invalid turn intent");
    if (
      v.planBlockId !== undefined &&
      (v.type !== "send" || v.intent !== "build")
    )
      throw new Error("Invalid plan build");
    if (
      v.context !== undefined &&
      (v.type !== "send" ||
        typeof v.context !== "string" ||
        v.context.length > 32_000 ||
        v.context.includes("\0"))
    )
      throw new Error("Invalid turn context");
    return {
      type: v.type,
      commandId,
      sessionId,
      text: v.text,
      ...(attachments.length ? { attachments } : {}),
      ...(v.type === "send" && v.intent
        ? { intent: v.intent as "default" | "plan" | "build" }
        : {}),
      ...(v.type === "send" && v.draftBlockId !== undefined
        ? { draftBlockId: text(v.draftBlockId, "draft block ID") }
        : {}),
      ...(v.type === "send" && v.planBlockId !== undefined
        ? { planBlockId: text(v.planBlockId, "plan block ID") }
        : {}),
      ...(v.type === "send" && typeof v.context === "string" && v.context.trim()
        ? { context: v.context }
        : {}),
    };
  }
  if (v.type === "removeDraft")
    return {
      type: "removeDraft",
      commandId,
      sessionId,
      draftBlockId: text(v.draftBlockId, "draft block ID"),
    };
  const runId = text(v.runId, "run ID");
  if (v.type === "cancel")
    return { type: "cancel", commandId, sessionId, runId };
  if (v.type === "steer")
    return { type: "steer", commandId, sessionId, runId, ...message(v) };
  if (!Number.isSafeInteger(v.requestId) || Number(v.requestId) < 0)
    throw new Error("Invalid request ID");
  const requestId = Number(v.requestId);
  if (v.type === "approve" && (v.decision === "allow" || v.decision === "deny"))
    return {
      type: "approve",
      commandId,
      sessionId,
      runId,
      requestId,
      decision: v.decision,
    };
  if (v.type === "answer") {
    const reply = v.reply as
      { kind?: string; answers?: unknown; custom?: unknown } | undefined;
    if (reply?.kind === "skipped")
      return {
        type: "answer",
        commandId,
        sessionId,
        runId,
        requestId,
        reply: { kind: "skipped" },
      };
    if (
      reply?.kind === "answered" &&
      reply.answers &&
      typeof reply.answers === "object" &&
      !Array.isArray(reply.answers)
    ) {
      const entries = Object.entries(reply.answers);
      if (
        entries.length > 50 ||
        entries.some(
          ([key, value]) =>
            key.length > 10_000 ||
            !Array.isArray(value) ||
            value.length > 50 ||
            value.some((x) => typeof x !== "string" || x.length > 10_000),
        )
      )
        throw new Error("Invalid question answers");
      if (
        reply.custom != null &&
        (typeof reply.custom !== "object" ||
          Array.isArray(reply.custom) ||
          Object.values(reply.custom).some(
            (x) => typeof x !== "string" || x.length > 10_000,
          ))
      )
        throw new Error("Invalid custom answers");
      return {
        type: "answer",
        commandId,
        sessionId,
        runId,
        requestId,
        reply: {
          kind: "answered",
          answers: Object.fromEntries(entries),
          ...(reply.custom
            ? { custom: reply.custom as Record<string, string> }
            : {}),
        },
      };
    }
  }
  throw new Error("Unsupported command");
}

/** A persisted session change, published once its revision is committed.
 * `rev` is the session's revision, which the event journal is keyed by. */
export type HostLiveEvent =
  | {
      type: "session";
      sessionId: string;
      projectId: string;
      rev: number;
      /** What changed since revision `rev - 1`. */
      sync: SessionSync;
    }
  | { type: "deleted"; sessionId: string; projectId: string; rev: number };

/** Below the desktop's 30-second RPC timeout, so a queued write never starts
 * after its caller has given up on it. */
const GIT_QUEUE_WAIT_MS = 10_000;

export class HostEngine {
  private switchingProjects = new Map<string, Promise<void>>();
  private running = new Map<
    string,
    { runId: string; done: Promise<void>; cancelled: boolean; persistenceFailed: boolean }
  >();
  /** Running sessions, including streamed events not yet written to disk. */
  private live = new Map<
    string,
    {
      value: HostSession;
      events: HarnessEvent[];
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  private retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** The turn context each session's provider conversation last received (in memory: a restart hands it again). */
  private handedContext = new Map<string, string>();
  /** The turn context the user's app last offered, for sends it does not make (queued follow-ups, edits). */
  private lastContext = new Map<string, string>();
  private closing = false;
  private listeners = new Set<(event: HostLiveEvent) => void>();
  /** Extra turn context only the provider sees (the code graph hint). */
  turnHint?: (sessionId: string, cwd: string | undefined, harness: Session["harness"]) => Promise<string | null>;

  constructor(
    readonly store: HostStore,
    private readonly providers: Partial<Record<RemoteProvider, HostProvider>>,
  ) {
    // Provider dispatch is not transactional with SQLite. Never replay a send
    // automatically after a crash; its external effects may already exist.
    for (const value of store.sessions()) {
      if (value.status === "running") {
        this.save(
          this.settled(
            value,
            "interrupted",
            "Host restarted. This turn was interrupted; inspect its work before continuing.",
            value.updatedAt,
          ),
          { type: "interrupted" },
        );
      }
      // A fork still copying when the host stopped starts from its recap.
      if (value.forking)
        this.save({ ...this.store.session(value.session.id), forking: undefined }, { type: "session.forked", native: false });
      if (value.session.providerSessionId)
        this.provider(value.session.harness).bind(
          value.session.id,
          value.session.providerSessionId,
          value.session.cwd,
          value.session.providerAccountId,
        );
    }
  }

  async openProject(path: string) {
    if (!isAbsolute(path) || path.includes("\0"))
      throw new Error("Choose an absolute directory path on the host");
    const cwd = await realpath(path);
    if (!(await stat(cwd)).isDirectory())
      throw new Error("Project path is not a directory");
    return this.store.addProject(cwd, basename(cwd));
  }

  /** Runs `action` while no turn uses any of the projects, which together
   * expose one checkout. Concurrent Git writes queue behind each other instead
   * of failing, and new turns are refused until the queue drains. A write that
   * waits longer than `waitMs` fails rather than starting after the desktop
   * has stopped waiting for it. */
  async withIdleProject<T>(
    projectIds: string | readonly string[],
    action: () => Promise<T>,
    waitMs = GIT_QUEUE_WAIT_MS,
  ): Promise<T> {
    const ids = [...new Set(typeof projectIds === "string" ? [projectIds] : projectIds)];
    const idle = () => {
      if (
        ids.some((id) =>
          this.store.summaries(id).some((session) => session.status === "running"),
        )
      )
        throw new Error(
          "Wait for running host sessions before changing this working copy",
        );
    };
    idle();
    const previous = ids.flatMap((id) => this.switchingProjects.get(id) ?? []);
    let timedOut = false;
    const run = (async () => {
      if (previous.length) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finished = await Promise.race([
          Promise.all(previous).then(() => true),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), waitMs);
          }),
        ]);
        clearTimeout(timer);
        timedOut = !finished;
        if (timedOut)
          throw new Error(
            "Another Git operation is still running on the host. Try again shortly.",
          );
        idle();
      }
      return action();
    })();
    // Later writes wait for earlier ones even when this one gave up early.
    const tail = Promise.all([...previous, run.catch(() => {})]).then(() => {});
    for (const id of ids) this.switchingProjects.set(id, tail);
    const release = () => {
      for (const id of ids)
        if (this.switchingProjects.get(id) === tail)
          this.switchingProjects.delete(id);
    };
    try {
      return await run;
    } finally {
      // A write that gave up early holds its place until those before it end.
      if (timedOut) void tail.then(release);
      else release();
    }
  }

  private provider(id: string): HostProvider {
    const provider = this.providers[id as RemoteProvider];
    if (!provider) throw new Error(`${id} is not available on this host`);
    return provider;
  }

  /** Receives every committed session change until the returned function
   * is called. Listeners run synchronously and must not throw. */
  subscribe(listener: (event: HostLiveEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: HostLiveEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        console.debug("[irgat] live event listener", error);
      }
    }
  }

  /** Publishes the stored state of a session just after it was committed. */
  private publish(saved: HostSession): void {
    if (!this.listeners.size) return;
    const id = saved.session.id;
    this.emit({
      type: "session",
      sessionId: id,
      projectId: saved.projectId,
      rev: saved.revision,
      sync: this.store.sync(id, saved.revision > 1 ? saved.revision - 1 : undefined),
    });
  }

  private save(value: HostSession, event: unknown): HostSession {
    const saved = this.store.transaction(() =>
      this.store.save(
        { ...value, revision: value.revision + 1, updatedAt: Date.now() },
        event,
      ),
    );
    this.publish(saved);
    return saved;
  }

  updateSession(id: string, patch: Parameters<HostStore["updateSession"]>[1]) {
    this.flush(id);
    const summary = this.store.updateSession(id, patch);
    const saved = this.store.session(id);
    const live = this.live.get(id);
    if (live) live.value = saved;
    this.publish(saved);
    return summary;
  }

  deleteSession(id: string): void {
    const { projectId, revision } = this.store.session(id);
    this.store.deleteSession(id);
    this.handedContext.delete(id);
    this.lastContext.delete(id);
    this.emit({ type: "deleted", sessionId: id, projectId, rev: revision });
  }

  private flush(id: string): void {
    const live = this.live.get(id);
    if (!live) return;
    clearTimeout(live.timer);
    live.timer = undefined;
    if (!live.events.length) return;
    const events = live.events;
    live.value = this.save(live.value, { type: "events", events });
    live.events = [];
  }

  private scheduledFlush(id: string, provider: HostProvider): void {
    try {
      this.flush(id);
    } catch (error) {
      const active = this.running.get(id);
      if (active) active.persistenceFailed = true;
      console.error(
        "Session persistence failed; stopping its provider:",
        error instanceof Error ? error.message : "unknown error",
      );
      void provider.stop(id);
    }
  }

  private retrySettlement(
    id: string,
    runId: string,
    provider: HostProvider,
  ): void {
    if (this.closing || this.retryTimers.has(id)) return;
    const timer = setTimeout(() => {
      this.retryTimers.delete(id);
      void (async () => {
        try {
          await provider.stop(id);
          this.flush(id);
          const latest = this.store.session(id);
          if (latest.runId === runId && latest.status === "running")
            this.save(
              this.settled(
                latest,
                "interrupted",
                "Session storage failed during this turn. Inspect its work before continuing.",
                latest.updatedAt,
              ),
              { type: "interrupted", reason: "persistence failure" },
            );
          this.live.delete(id);
          this.running.delete(id);
          if (latest.session.providerSessionId)
            provider.bind(
              id,
              latest.session.providerSessionId,
              latest.session.cwd,
              latest.session.providerAccountId,
            );
        } catch (error) {
          console.error(
            "Retrying session persistence:",
            error instanceof Error ? error.message : "unknown error",
          );
          this.retrySettlement(id, runId, provider);
        }
      })();
    }, 1_000);
    timer.unref?.();
    this.retryTimers.set(id, timer);
  }

  command(raw: unknown): CommandReceipt {
    if (this.closing) throw new Error("Host is stopping");
    const command = parseCommand(raw);
    const signature = createHash("sha256")
      .update(JSON.stringify(command))
      .digest("hex");
    const previous = this.store.receipt(command.commandId, signature);
    if (previous) return previous;
    return this.execute(command, signature);
  }

  /** Applies a command. Follow-ups the host sends from a session's queue
   * carry no receipt: no client can retry them. */
  private execute(
    command: HostCommand,
    signature?: string,
    queued?: QueuedMessage,
  ): CommandReceipt {
    // Commands apply to the latest state, including batched stream output.
    if (command.type !== "create") this.flush(command.sessionId);
    let effect: ((saved: HostSession) => void) | undefined;
    const { receipt, saved } = this.store.transaction(() => {
      let value: HostSession;
      if (command.type === "create") {
        const project = this.store.project(command.projectId);
        if (this.switchingProjects.has(project.id))
          throw new Error("Wait for the Git operation on the host to finish");
        const provider = this.provider(command.harness);
        const cwd = resolveHostWorktree(project.cwd, command.worktreeCwd);
        const now = Date.now();
        value = {
          projectId: project.id,
          autoWorktreeBranch: command.autoWorktreeBranch,
          revision: 0,
          status: "idle",
          createdAt: now,
          updatedAt: now,
          session: {
            id: randomUUID(),
            cwd,
            harness: command.harness,
            model: command.model,
            runtimeMode: command.runtimeMode,
            modelSettings: command.modelSettings ?? {},
            ...(command.providerAccountId
              ? { providerAccountId: command.providerAccountId }
              : {}),
            title: "New remote session",
            ...(command.autoWorktreeBranch
              ? { branch: command.autoWorktreeBranch, worktreeCwd: cwd }
              : {}),
            ...(command.resumeProviderSessionId
              ? { providerSessionId: command.resumeProviderSessionId }
              : {}),
            blocks: [],
          },
        };
        // Continues a conversation the desktop started before it used this
        // host, so the provider keeps its context.
        const resume = command.resumeProviderSessionId;
        if (resume)
          effect = (saved) =>
            provider.bind(
              saved.session.id,
              resume,
              saved.session.cwd,
              saved.session.providerAccountId,
            );
      } else {
        value = this.store.session(command.sessionId);
        if (
          (command.type === "send" ||
            command.type === "compact" ||
            command.type === "editLastUserMessage") &&
          this.switchingProjects.has(value.projectId)
        )
          throw new Error("Wait for the Git operation on the host to finish");
        const provider = this.provider(value.session.harness);
        const sessionId = value.session.id;
        if (command.type === "configure") {
          // A running turn takes a new access mode live, if its provider can;
          // model and effort still wait for the turn to end.
          // Key order differs between the Rust snapshot and the stored session.
          const settings = (value: Record<string, string> = {}) =>
            JSON.stringify(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
          const modeOnly =
            command.model === value.session.model &&
            settings(command.modelSettings) === settings(value.session.modelSettings);
          if (value.status === "running") {
            if (!modeOnly || !provider.setRuntimeMode)
              throw new Error(
                "Wait for the current turn before changing settings",
              );
            const setMode = provider.setRuntimeMode;
            effect = () => setMode(sessionId, command.runtimeMode);
          }
          value = {
            ...value,
            session: {
              ...value.session,
              model: command.model,
              modelSettings: command.modelSettings,
              runtimeMode: command.runtimeMode,
            },
          };
        } else if (command.type === "draft") {
          if (
            value.status === "running" ||
            value.session.blocks.some((block) => block.draft)
          )
            throw new Error("This session cannot save another draft right now");
          const attachments = resolveAttachments(
            this.store,
            command.attachments ?? [],
          );
          value = {
            ...value,
            session: {
              ...value.session,
              title: value.session.blocks.length
                ? value.session.title
                : titleFromPrompt(
                    command.text,
                    value.session.harness,
                    attachments,
                  ),
              blocks: [
                ...value.session.blocks,
                {
                  id: command.commandId,
                  role: "user",
                  text: command.text,
                  ...(attachments.length ? { attachments } : {}),
                  draft: true,
                },
              ],
            },
          };
        } else if (command.type === "removeDraft") {
          const draft = value.session.blocks.find(
            (block) => block.id === command.draftBlockId && block.draft,
          );
          if (!draft) throw new Error("Draft not found");
          value = {
            ...value,
            session: {
              ...value.session,
              blocks: value.session.blocks.filter(
                (block) => block.id !== draft.id,
              ),
            },
          };
        } else if (command.type === "queue") {
          value = this.enqueue(value, {
            id: command.commandId,
            text: command.text,
            attachments: resolveAttachments(this.store, command.attachments ?? []),
            ...(command.intent ? { intent: command.intent } : {}),
          });
          // Adding a follow-up resumes a queue that a stop paused.
          value = { ...value, session: { ...value.session, queueStatus: undefined } };
          effect = () => this.drainQueue(sessionId);
        } else if (command.type === "unqueue") {
          const queue = value.session.queuedMessages ?? [];
          if (!queue.some((item) => item.id === command.queuedId))
            throw new Error("Queued message not found");
          const rest = queue.filter((item) => item.id !== command.queuedId);
          value = {
            ...value,
            session: {
              ...value.session,
              queuedMessages: rest.length ? rest : undefined,
              ...(rest.length ? {} : { queueStatus: undefined }),
            },
          };
        } else if (command.type === "fork") {
          const source = value;
          if (source.session.worktreeRemoved)
            throw new Error("Select a working copy before forking this session");
          const through = command.throughBlockId
            ? source.session.blocks.findIndex((block) => block.id === command.throughBlockId)
            : source.session.blocks.length - 1;
          if (through < 0) throw new Error("Fork point not found");
          // A fork keeps whole turns: Claude's transcript copy can only be cut
          // before a user prompt, so the visible copy ends there too.
          const nextTurn = source.session.blocks.findIndex(
            (block, index) => index > through && isUserTurn(block),
          );
          const end = nextTurn < 0 ? source.session.blocks.length - 1 : nextTurn - 1;
          const plan = planFork(source.session, [source.session.blocks[end]]);
          if (!plan) throw new Error("There is no message to fork from yet");
          const providerSessionId = source.session.providerSessionId;
          const native = !!provider.fork && !!providerSessionId;
          const now = Date.now();
          value = {
            projectId: source.projectId,
            revision: 0,
            status: "idle",
            createdAt: now,
            updatedAt: now,
            ...(source.folder ? { folder: source.folder } : {}),
            ...(native ? { forking: true } : {}),
            session: forkedSession({
              source: source.session,
              plan,
              fresh: {
                id: randomUUID(),
                cwd: source.session.cwd,
                harness: source.session.harness,
                model: source.session.model,
                runtimeMode: source.session.runtimeMode,
                modelSettings: source.session.modelSettings,
                title: "",
                blocks: [],
              },
              dividerId: randomUUID(),
              // The recap stays until the provider copy is in place.
              providerSessionId: null,
            }),
          };
          if (native)
            effect = (saved) => {
              void provider
                .fork!({
                  providerSessionId: providerSessionId!,
                  providerAccountId: source.session.providerAccountId,
                  keepTurns: plan.keepTurns,
                  nextPrompt: plan.nextPrompt,
                })
                .catch((error) => {
                  console.debug("[irgat] provider fork", error);
                  return null;
                })
                .then((forkId) => this.finishFork(saved.session.id, forkId));
            };
        } else if (
          command.type === "send" ||
          command.type === "compact" ||
          command.type === "editLastUserMessage"
        ) {
          if (value.status === "running")
            throw new Error("This session is already running");
          if (value.forking)
            throw new Error("Wait for the fork to finish copying the conversation");
          const editing = command.type === "editLastUserMessage";
          const original = value.session.blocks;
          const editIndex = editing ? lastUserTurnStartIndex(value.session.blocks) : -1;
          if (editing && !provider.rewindLastTurn)
            throw new Error(
              `${HARNESS_LABEL[value.session.harness]} cannot edit the last message`,
            );
          if (editing && editIndex < 0) throw new Error("There is no message to edit");
          const replaced = editing ? value.session.blocks[editIndex] : undefined;
          const kept = editing
            ? value.session.blocks.slice(0, editIndex)
            : value.session.blocks;
          const rewind = replaced
            ? {
                sessionId,
                cwd: value.session.cwd,
                providerSessionId: value.session.providerSessionId,
                providerAccountId: value.session.providerAccountId,
                keepTurns: kept.filter(isUserTurn).length,
                replacedPrompt: replaced.text,
              }
            : undefined;
          if (command.type === "compact" && !provider.compact)
            throw new Error(
              "Context compaction is unavailable for this provider",
            );
          const draft =
            command.type === "send" && command.draftBlockId
              ? value.session.blocks.find(
                  (block) => block.id === command.draftBlockId && block.draft,
                )
              : undefined;
          if (command.type === "send" && command.draftBlockId && !draft)
            throw new Error("Draft not found");
          const plan =
            command.type === "send" && command.planBlockId
              ? value.session.blocks.find(
                  (block) =>
                    block.id === command.planBlockId && block.role === "plan",
                )
              : undefined;
          if (
            command.type === "send" &&
            command.planBlockId &&
            (!plan ||
              !plan.text.trim() ||
              plan.streaming ||
              plan.plan?.status === "building" ||
              plan.plan?.status === "built")
          )
            throw new Error("Plan is not ready to build");
          const attachments: Attachment[] =
            command.type === "compact"
              ? []
              : (queued?.attachments ??
                (command.type === "send" ? draft?.attachments : undefined) ??
                resolveAttachments(this.store, command.attachments ?? []));
          const runId = randomUUID();
          const firstTurn =
            command.type === "send" &&
            !value.session.blocks.some((block) => !block.draft);
          const handoff = command.type === "compact" ? undefined : value.session.handoffCard;
          const queue = queued
            ? value.session.queuedMessages?.filter((item) => item.id !== queued.id)
            : value.session.queuedMessages;
          const placeholderTitle =
            value.session.title === "New remote session" ||
            canReplaceSessionTitle(
              value.session.title,
              value.session.harness,
              HARNESS_LABEL[value.session.harness],
            );
          const model = resolveModel(
            value.session.harness,
            value.session.model,
          );
          value = {
            ...value,
            status: "running",
            runId,
            session: {
              ...value.session,
              busy: true,
              pendingQuestion: undefined,
              // Compaction sends no message, so a fork's recap waits for the next one.
              handoffCard: command.type === "compact" ? value.session.handoffCard : undefined,
              queuedMessages: queue?.length ? queue : undefined,
              // A new turn resumes a queue that a stop paused.
              queueStatus: undefined,
              title:
                firstTurn && placeholderTitle
                  ? titleFromPrompt(
                      command.text,
                      value.session.harness,
                      attachments,
                    )
                  : value.session.title,
              blocks: [
                ...kept
                  .filter((block) => !block.draft)
                  .map((block) =>
                    block === plan
                      ? {
                          ...block,
                          plan: {
                            ...(block.plan ?? { status: "ready" as const }),
                            status: "building" as const,
                            approvedText: block.text,
                          },
                        }
                      : block,
                  ),
                {
                  id: command.commandId,
                  role: "user",
                  text: command.type === "compact" ? "/compact" : command.text,
                  ...(attachments.length ? { attachments } : {}),
                  startedAt: Date.now(),
                  turnModel: {
                    harness: value.session.harness,
                    id: value.session.model,
                    name:
                      model.id === value.session.model
                        ? model.name
                        : value.session.model.replace(/^[^:]+:/, ""),
                  },
                },
              ],
            },
          };
          // The turn context goes over on the first turn, when it changes,
          // after a compaction or failed turn may have dropped it, and with an
          // edit, whose rewind may remove the turn that carried it.
          if (command.type === "send")
            this.lastContext.set(sessionId, command.context ?? "");
          const offered =
            command.type === "send"
              ? command.context
              : command.type === "editLastUserMessage"
                ? this.lastContext.get(sessionId)
                : undefined;
          const context =
            offered &&
            (firstTurn || editing || this.handedContext.get(sessionId) !== offered)
              ? offered
              : undefined;
          if (command.type === "compact") this.handedContext.delete(sessionId);
          else if (context) this.handedContext.set(sessionId, context);
          const typed =
            command.type === "compact"
              ? null
              : context
                ? `${command.text}\n\n${context}`
                : command.text;
          // A fork the provider could not copy opens with the source's recap.
          const prompt =
            typed !== null && handoff
              ? wrapHandoffPrompt(handoff.brief, handoff.from, typed)
              : typed;
          effect = (saved) => {
            this.run(
              saved,
              prompt,
              command.type === "send" ? command.intent : undefined,
              attachments,
              rewind
                ? {
                    prepare: () => provider.rewindLastTurn!(rewind),
                    original,
                  }
                : undefined,
            );
            if (firstTurn && command.type === "send") {
              this.generateFirstTurnNames(
                saved,
                command.text,
                placeholderTitle,
              );
            }
          };
        } else {
          if (value.runId !== command.runId || value.status !== "running")
            throw new Error(
              "This request belongs to a finished or replaced turn",
            );
          if (command.type === "steer") {
            const attachments = resolveAttachments(this.store, command.attachments ?? []);
            if (provider.steer) {
              const steer = provider.steer;
              const input = {
                sessionId,
                cwd: value.session.cwd,
                model: value.session.model,
                modelSettings: value.session.modelSettings,
                text: command.text,
                attachments: withImageData(attachments),
              };
              value = {
                ...value,
                session: {
                  ...value.session,
                  blocks: [
                    ...value.session.blocks,
                    {
                      id: command.commandId,
                      role: "user",
                      text: command.text,
                      ...(attachments.length ? { attachments } : {}),
                      startedAt: Date.now(),
                    },
                  ],
                },
              };
              effect = () =>
                void steer(input).catch((error) =>
                  this.requeueSteer(sessionId, command.commandId, error),
                );
            } else {
              value = this.enqueue(value, {
                id: command.commandId,
                text: command.text,
                attachments,
              });
            }
          } else if (command.type === "cancel") {
            effect = () => {
              const active = this.running.get(command.sessionId);
              if (active) active.cancelled = true;
              void provider
                .cancel(command.sessionId)
                .catch(() => provider.stop(command.sessionId));
            };
          } else if (command.type === "approve") {
            const pending = value.session.blocks.some(
              (block) =>
                block.approval?.requestId === command.requestId &&
                !block.approval.decided,
            );
            if (!pending) throw new Error("Approval is already resolved");
            value = {
              ...value,
              session: applyHarnessEvent(value.session, {
                type: "approval.resolved",
                requestId: command.requestId,
                decision: command.decision,
              }),
            };
            effect = () =>
              provider.approve(
                command.sessionId,
                command.requestId,
                command.decision,
              );
          } else {
            if (value.session.pendingQuestion?.requestId !== command.requestId)
              throw new Error("Question is already resolved");
            value = {
              ...value,
              session: { ...value.session, pendingQuestion: undefined },
            };
            effect = () =>
              provider.answer(
                command.sessionId,
                command.requestId,
                command.reply,
              );
          }
        }
      }
      const saved = this.store.save(
        {
          ...value,
          revision: value.revision + 1,
          // Creation already initialized both timestamps from the same clock read.
          updatedAt: command.type === "create" ? value.updatedAt : Date.now(),
        },
        { type: "command", command },
      );
      const result = {
        commandId: command.commandId,
        sessionId: saved.session.id,
        revision: saved.revision,
      };
      if (signature) this.store.recordReceipt(signature, result);
      return { receipt: result, saved };
    });
    const live = this.live.get(saved.session.id);
    if (live) live.value = saved;
    this.publish(saved);
    // A receipt means durable host acceptance, not provider completion.
    effect?.(saved);
    return receipt;
  }

  private generateFirstTurnNames(
    value: HostSession,
    message: string,
    generateTitle: boolean,
  ): void {
    const provider = this.provider(value.session.harness);
    const { id, cwd, harness, title, providerAccountId } = value.session;
    if (generateTitle && provider.generateTitle) {
      void provider
        .generateTitle({ sessionId: id, cwd, message, providerAccountId })
        .then((generated) => {
          if (!generated) return;
          this.flush(id);
          const current = this.store.session(id);
          if (current.session.title !== title) return;
          const saved = this.save(
            {
              ...current,
              session: {
                ...current.session,
                title: formatSessionTitle(harness, generated.title),
              },
            },
            { type: "session.generatedTitle" },
          );
          const live = this.live.get(id);
          if (live) live.value = saved;
        })
        .catch((error) =>
          console.debug("[irgat] remote session title", error),
        );
    }
    const temporary = value.autoWorktreeBranch;
    if (temporary && provider.generateBranchName) {
      void provider
        .generateBranchName(cwd, message, providerAccountId)
        .then(async (fragment) => {
          const branch = fragment ? namedWorktreeBranch(fragment) : null;
          if (!branch) return;
          // A title/branch request may finish after the conversation was deleted.
          const currentBeforeRename = this.store.session(id);
          if (currentBeforeRename.autoWorktreeBranch !== temporary) return;
          const project = this.store.project(value.projectId);
          await renameHostWorktreeBranch(project.cwd, cwd, temporary, branch,
            () => this.store.session(id).autoWorktreeBranch === temporary);
          this.flush(id);
          const current = this.store.session(id);
          const saved = this.save(
            {
              ...current,
              autoWorktreeBranch: undefined,
              session: { ...current.session, branch },
            },
            { type: "session.generatedBranch", branch },
          );
          const live = this.live.get(id);
          if (live) live.value = saved;
        })
        .catch((error) =>
          console.debug("[irgat] remote worktree branch", error),
        );
    }
  }

  private run(
    value: HostSession,
    prompt: string | null,
    intent?: "default" | "plan" | "build",
    attachments: Session["blocks"][number]["attachments"] = [],
    /** Provider rewind before an edited resend, and the transcript to
     * restore when the provider refuses it. */
    rewind?: { prepare: () => Promise<void>; original: Session["blocks"] },
  ): void {
    const { session, runId } = value;
    const provider = this.provider(session.harness);
    const active = { runId: runId!, done: Promise.resolve(), cancelled: false, persistenceFailed: false };
    this.running.set(session.id, active);
    this.live.set(session.id, { value, events: [] });
    active.done = Promise.resolve()
      .then(async () => {
        let error: string | undefined;
        let rewindFailed = false;
        try {
          if (!this.closing && !active.cancelled && rewind)
            await rewind.prepare().catch((reason: unknown) => {
              rewindFailed = true;
              throw reason;
            });
          if (!this.closing && !active.cancelled) {
            const input: HarnessSessionInput = {
              sessionId: session.id,
              cwd: session.cwd,
              model: session.model,
              modelSettings: session.modelSettings,
              providerAccountId: session.providerAccountId,
              runtimeMode: session.runtimeMode,
              intent,
              onEvent: (event) => this.event(session.id, runId!, event),
            };
            // Never in the transcript: only the provider hears it, once.
            const hint =
              prompt === null || !this.turnHint
                ? null
                : await this.turnHint(session.id, session.cwd, session.harness).catch(() => null);
            if (prompt === null) await provider.compact!(input);
            else
              await provider.send({
                ...input,
                text: hint ? `${prompt}\n\n${hint}` : prompt,
                attachments: withImageData(attachments),
              });
          }
        } catch (reason) {
          error = reason instanceof Error ? reason.message : String(reason);
        }
        // The provider may not have kept a turn it failed or was stopped in.
        if (error || active.cancelled) this.handedContext.delete(session.id);
        // Keep the session running until the old process has stopped. Otherwise
        // a follow-up can race cleanup and have its newly spawned child killed.
        await provider.stop(session.id);
        this.flush(session.id);
        this.live.delete(session.id);
        const latest = this.store.session(session.id);
        if (latest.runId === runId) {
          const message = this.closing
            ? "Host stopped. This turn was interrupted."
            : active.persistenceFailed
              ? "Session storage failed during this turn. Inspect its work before continuing."
              : active.cancelled
              ? "Stopped by you."
              : error;
          const settled = this.settled(
            // The provider never saw the edit, so the original exchange stays.
            rewindFailed && rewind
              ? { ...latest, session: { ...latest.session, blocks: rewind.original } }
              : latest,
            this.closing || active.persistenceFailed ? "interrupted" : "idle",
            message,
          );
          // A stopped or failed turn holds its follow-ups for the user.
          if (message && settled.session.queuedMessages?.length)
            settled.session = { ...settled.session, queueStatus: "paused" };
          this.save(settled, { type: "settled", error, cancelled: active.cancelled });
        }
        this.running.delete(session.id);
        // stop/forget releases callbacks and native resources; bind only retained
        // provider conversation identity for an explicit future follow-up.
        const persisted = this.store.session(session.id).session;
        if (persisted.providerSessionId)
          provider.bind(
            session.id,
            persisted.providerSessionId,
            persisted.cwd,
            persisted.providerAccountId,
          );
        this.drainQueue(session.id);
      })
      .catch((error) => {
        clearTimeout(this.live.get(session.id)?.timer);
        console.error(
          "Session persistence failed; stopping its provider:",
          error instanceof Error ? error.message : "unknown error",
        );
        void provider.stop(session.id);
        this.retrySettlement(session.id, runId!, provider);
      });
  }

  private enqueue(value: HostSession, item: QueuedMessage): HostSession {
    const queue = value.session.queuedMessages ?? [];
    if (queue.length >= MAX_QUEUED)
      throw new Error("Too many queued messages for this session");
    return {
      ...value,
      session: { ...value.session, queuedMessages: [...queue, item] },
    };
  }

  /** Applies a host-side change to the latest state of a session. */
  mutate(
    id: string,
    change: (value: HostSession) => HostSession | undefined,
    event: unknown,
  ): void {
    this.flush(id);
    const next = change(this.store.session(id));
    if (!next) return;
    const saved = this.save(next, event);
    const live = this.live.get(id);
    if (live) live.value = saved;
  }

  /** A message the provider refused mid-turn waits for the turn to end. */
  private requeueSteer(id: string, blockId: string, error: unknown): void {
    try {
      this.mutate(
        id,
        (value) => {
          const block = value.session.blocks.find((item) => item.id === blockId);
          if (!block) return undefined;
          const queued = this.enqueue(value, {
            id: block.id,
            text: block.text,
            attachments: block.attachments ?? [],
          });
          return {
            ...queued,
            session: {
              ...queued.session,
              blocks: queued.session.blocks.filter((item) => item !== block),
            },
          };
        },
        {
          type: "steer.queued",
          blockId,
          reason: error instanceof Error ? error.message : String(error),
        },
      );
      this.drainQueue(id);
    } catch (reason) {
      console.debug("[irgat] queue steered message", reason);
    }
  }

  /** Sends the next queued follow-up once the session is free. */
  private drainQueue(id: string): void {
    if (this.closing) return;
    try {
      const value = this.store.session(id);
      const next = value.session.queuedMessages?.[0];
      if (
        !next ||
        value.status === "running" ||
        value.forking ||
        value.session.queueStatus === "paused"
      )
        return;
      const context = this.lastContext.get(id);
      this.execute(
        {
          type: "send",
          commandId: next.id,
          sessionId: id,
          text: next.text,
          ...(context ? { context } : {}),
          ...(next.intent === "plan" || next.intent === "build"
            ? { intent: next.intent }
            : {}),
        },
        undefined,
        next,
      );
    } catch (error) {
      console.debug("[irgat] queued follow-up", error);
    }
  }

  private finishFork(id: string, providerSessionId: string | null): void {
    try {
      this.mutate(
        id,
        (value) =>
          value.forking
            ? {
                ...value,
                forking: undefined,
                session: providerSessionId
                  ? { ...value.session, providerSessionId, handoffCard: undefined }
                  : value.session,
              }
            : undefined,
        { type: "session.forked", native: !!providerSessionId },
      );
      const { session } = this.store.session(id);
      if (providerSessionId)
        this.provider(session.harness).bind(
          id,
          providerSessionId,
          session.cwd,
          session.providerAccountId,
        );
      this.drainQueue(id);
    } catch (error) {
      // The fork may have been deleted while its copy was written.
      console.debug("[irgat] finish fork", error);
    }
  }

  private event(id: string, runId: string, event: HarnessEvent): void {
    const live = this.live.get(id);
    if (!live || live.value.runId !== runId || live.value.status !== "running")
      return;
    if (event.type === "status" && event.key === COMPACTED_STATUS_KEY)
      this.handedContext.delete(id);
    const session = applyHarnessEvent(live.value.session, event);
    if (session === live.value.session) return;
    live.value = { ...live.value, session };
    live.events.push(event);
    if (!BATCHED.has(event.type))
      this.scheduledFlush(id, this.provider(session.harness));
    else
      live.timer ??= setTimeout(
        () => this.scheduledFlush(id, this.provider(session.harness)),
        FLUSH_MS,
      );
  }

  private settled(
    value: HostSession,
    status: "idle" | "interrupted",
    message?: string,
    endedAt = Date.now(),
  ): HostSession {
    const stopped = stopStreaming(value.session, endedAt);
    const session = {
      ...stopped,
      blocks: stopped.blocks.map((block) =>
        block.role === "plan" && block.plan?.status === "building"
          ? {
              ...block,
              plan: {
                ...block.plan,
                status:
                  status === "idle" && !message
                    ? ("built" as const)
                    : ("ready" as const),
              },
            }
          : block,
      ),
    };
    if (message)
      session.blocks.push({
        id: randomUUID(),
        role: "system",
        text: message,
        streaming: false,
      });
    return { ...value, status, session };
  }

  async close(): Promise<void> {
    this.closing = true;
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    await Promise.all(
      [...this.running.keys()].map((id) =>
        this.provider(this.store.session(id).session.harness).stop(id),
      ),
    );
    await Promise.all([...this.running.values()].map((active) => active.done));
  }
}
