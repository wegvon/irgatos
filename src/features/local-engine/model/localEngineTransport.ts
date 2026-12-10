import {
  applySessionSync,
  type CommandReceipt,
  type HostCommand,
  type HostSession,
  type RemoteProvider,
  type SessionSync,
  type SessionSyncChunk,
  type SessionSyncResponse,
} from "../../connections/model/protocol";
import { uploadHostAttachments } from "../../connections/model/remoteAttachments";
import type { RemoteAttachment } from "../../connections/model/protocol";
import {
  attachmentPathText,
  isAttachmentFolder,
} from "../../sessions/model/attachments";
import type {
  Attachment,
  Block,
  RuntimeMode,
  Session,
} from "../../sessions/model/session";
import { INTERRUPT_MESSAGE } from "../../sessions/model/inFlight";
import type {
  ApprovalDecision,
  HarnessEvent,
} from "../../../integrations/harness/core/types";
import type { UserQuestionReply } from "../../sessions/model/userQuestion";
import { pathKey } from "../../../shared/lib/paths";
import { tauriLocalEngineClient, type LocalEngineClient } from "./localEngine";
import { loadLocalEngineMode } from "../../settings/model/settings";

/** The providers whose local chats can run in the engine (AGENTS.md scope). */
export const LOCAL_ENGINE_HARNESSES = [
  "claude",
  "antigravity",
  "vibe",
] as const satisfies readonly RemoteProvider[];
export type LocalEngineHarness = (typeof LOCAL_ENGINE_HARNESSES)[number];

export function isLocalEngineHarness(
  harness: string,
): harness is LocalEngineHarness {
  return (LOCAL_ENGINE_HARNESSES as readonly string[]).includes(harness);
}

const BINDINGS_KEY = "irgat.local-engine.sessions.v1";

/** The engine session a desktop chat runs in. The chat itself, with its whole
 * history, stays in `irgat.db`; the engine only holds what it ran. */
type Binding = { hostSessionId: string; harness: RemoteProvider; cwd: string };

/** Session fields the engine owns while it runs a turn. */
const MIRRORED_FIELDS = [
  "pendingQuestion",
  "context",
  "backgroundTasks",
  "usageLimit",
  "turnReady",
] as const satisfies readonly (keyof Session)[];

export type LocalEngineUpdate = {
  /** Everything the engine produced in this turn so far, in order. */
  blocks: Block[];
  /** Every block ID this turn has shown; older copies are replaced. */
  shownIds: ReadonlySet<string>;
  session: Pick<Session, (typeof MIRRORED_FIELDS)[number]>;
};

/** Puts the engine's view of the running turn into the desktop chat. The
 * user's own blocks, and everything before the turn, stay as they are. */
export function mergeLocalEngineTurn(
  local: Session,
  update: LocalEngineUpdate,
): Session {
  const next: Session = {
    ...local,
    blocks: [
      ...local.blocks.filter((block) => !update.shownIds.has(block.id)),
      ...update.blocks,
    ],
  };
  for (const field of MIRRORED_FIELDS) {
    if (update.session[field] === undefined) delete next[field];
    else (next as Record<string, unknown>)[field] = update.session[field];
  }
  return next;
}

/**
 * One update equal to applying `held` then `next`: later copies of a block
 * replace earlier ones, so holding a whole turn's updates stays flat in size.
 */
export function foldLocalEngineUpdates(
  held: LocalEngineUpdate | undefined,
  next: LocalEngineUpdate,
): LocalEngineUpdate {
  if (!held) return next;
  return {
    blocks: [
      ...held.blocks.filter((block) => !next.shownIds.has(block.id)),
      ...next.blocks,
    ],
    // One turn's pushes share its growing set: no per-push copy.
    shownIds:
      held.shownIds === next.shownIds
        ? next.shownIds
        : new Set([...held.shownIds, ...next.shownIds]),
    session: next.session,
  };
}

export type LocalEngineTurn = {
  sessionId: string;
  /** The chat's project folder. */
  projectCwd: string;
  /** Where the turn works: the project or one of its worktrees. */
  cwd: string;
  harness: LocalEngineHarness;
  model: string;
  modelSettings?: Record<string, string>;
  runtimeMode: RuntimeMode;
  providerAccountId?: string;
  /** The provider conversation the chat already has, to continue it. */
  providerSessionId?: string | null;
  text: string;
  attachments?: Attachment[];
  intent?: "default" | "plan" | "build";
  onUpdate: (update: LocalEngineUpdate) => void;
  /** Lifecycle events the turn pipeline also gets from in-window adapters. */
  onEvent?: (event: HarnessEvent) => void;
};

type Follow = {
  hostSessionId: string;
  known: HostSession;
  /** The turn is over once the engine is idle at or past this revision. */
  until?: number;
  runId?: string;
  closed: boolean;
  check: () => void;
  abort: (error: Error) => void;
};

const settingsKey = (settings: Record<string, string> = {}) =>
  JSON.stringify(
    Object.entries(settings).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );

/** Stream ends after which the engine will not come back by itself. */
const PERMANENT = /local engine (was turned off|is off)|Irgatos is quitting/i;

/** The host's own size cap for an uploaded attachment. */
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

/** The engine runs on this Mac, so what it cannot take as an upload (a
 * folder, a file over the cap) is handed to the provider by path, as the
 * in-window adapters do. */
async function engineAttachments(
  request: <T>(method: "attachments.upload", params: unknown) => Promise<T>,
  text: string,
  attachments: Attachment[] = [],
): Promise<{ text: string; attachments: RemoteAttachment[] }> {
  const byPath = attachments.filter(
    (file) =>
      isAttachmentFolder(file) || (file.size > MAX_UPLOAD_BYTES && !!file.path),
  );
  const uploads = attachments.filter((file) => !byPath.includes(file));
  return {
    text: byPath.length
      ? [text, ...byPath.map(attachmentPathText)].filter(Boolean).join("\n\n")
      : text,
    attachments: uploads.length
      ? await uploadHostAttachments(request, uploads)
      : [],
  };
}

/** The assistant's reply in a turn's blocks, for callers that need its text. */
function replyText(blocks: Block[]): string {
  return blocks
    .filter((block) => block.role === "assistant" && block.text)
    .map((block) => block.text)
    .join("\n")
    .trim();
}

const lastOf = <T>(items: readonly T[]): T | undefined =>
  items[items.length - 1];

const isInterruptNote = (block: Block | undefined) =>
  block?.role === "system" && block.text === INTERRUPT_MESSAGE;

const missing = (error: unknown) =>
  /session not found/i.test(
    error instanceof Error ? error.message : String(error),
  );

/** Runs desktop chats in the local engine: requests go through
 * `local_engine_request`, progress arrives as server-sent events, and a
 * dropped stream is reopened from the last revision it delivered. */
export class LocalEngineTransport {
  private projects = new Map<string, Promise<string>>();
  private live = new Map<string, Follow>();
  private handedOut = new Set<string>();

  constructor(
    private client: LocalEngineClient,
    private storage: Pick<Storage, "getItem" | "setItem"> = localStorage,
    private retry = { initialMs: 250, maxMs: 5_000 },
  ) {}

  /** Whether a turn of this chat is running in the engine right now. */
  owns(sessionId: string): boolean {
    return this.live.has(sessionId);
  }

  private bindings(): Record<string, Binding> {
    try {
      const value: unknown = JSON.parse(
        this.storage.getItem(BINDINGS_KEY) ?? "{}",
      );
      return value && typeof value === "object"
        ? (value as Record<string, Binding>)
        : {};
    } catch {
      return {};
    }
  }

  binding(sessionId: string): Binding | undefined {
    const value = this.bindings()[sessionId];
    return typeof value?.hostSessionId === "string" ? value : undefined;
  }

  private remember(sessionId: string, binding: Binding) {
    try {
      this.storage.setItem(
        BINDINGS_KEY,
        JSON.stringify({ ...this.bindings(), [sessionId]: binding }),
      );
    } catch {
      /* the next turn starts a new engine session that resumes the provider */
    }
  }

  private request<T>(
    method: Parameters<LocalEngineClient["request"]>[0],
    params?: unknown,
  ) {
    return this.client.request<T>(method, params);
  }

  private dispatch(command: HostCommand) {
    return this.request<CommandReceipt>("commands.dispatch", command);
  }

  private project(cwd: string): Promise<string> {
    const key = pathKey(cwd);
    let id = this.projects.get(key);
    if (!id) {
      id = this.request<{ id: string }>("projects.open", { cwd }).then(
        (p) => p.id,
      );
      id.catch(() => this.projects.delete(key));
      this.projects.set(key, id);
    }
    return id;
  }

  private async read(
    sessionId: string,
    revision?: number,
  ): Promise<SessionSync> {
    const response = await this.request<SessionSyncResponse>("sessions.sync", {
      sessionId,
      revision,
    });
    if (response.kind !== "chunked") return response;
    const pieces: string[] = [];
    let offset = 0;
    while (offset < response.length) {
      const { data } = await this.request<SessionSyncChunk>(
        "sessions.syncChunk",
        {
          sessionId,
          transfer: response.transfer,
          offset,
        },
      );
      if (!data) throw new Error("Session transfer ended early");
      pieces.push(data);
      offset += data.length;
    }
    return JSON.parse(pieces.join("")) as SessionSync;
  }

  private async sync(
    sessionId: string,
    known?: HostSession,
  ): Promise<HostSession> {
    const update = await this.read(sessionId, known?.revision);
    try {
      return applySessionSync(known, update);
    } catch {
      return applySessionSync(undefined, await this.read(sessionId));
    }
  }

  /** The engine session for this chat: the bound one when it still fits,
   * otherwise a new one that continues the chat's provider conversation. */
  private async hostSession(turn: LocalEngineTurn): Promise<HostSession> {
    const saved = this.binding(turn.sessionId);
    if (
      saved &&
      saved.harness === turn.harness &&
      pathKey(saved.cwd) === pathKey(turn.cwd)
    ) {
      try {
        let known = await this.sync(saved.hostSessionId);
        const provider = known.session.providerSessionId;
        // A turn run in the window since then moved the conversation on.
        if (
          !turn.providerSessionId ||
          !provider ||
          provider === turn.providerSessionId
        ) {
          if (
            known.status !== "running" &&
            (known.session.model !== turn.model ||
              known.session.runtimeMode !== turn.runtimeMode ||
              settingsKey(known.session.modelSettings) !==
                settingsKey(turn.modelSettings))
          ) {
            await this.dispatch({
              type: "configure",
              commandId: crypto.randomUUID(),
              sessionId: known.session.id,
              model: turn.model,
              modelSettings: turn.modelSettings ?? {},
              runtimeMode: turn.runtimeMode,
            });
            known = await this.sync(known.session.id, known);
          }
          return known;
        }
      } catch (error) {
        if (!missing(error)) throw error;
      }
    }
    const projectId = await this.project(turn.projectCwd);
    const receipt = await this.dispatch({
      type: "create",
      commandId: crypto.randomUUID(),
      projectId,
      ...(pathKey(turn.cwd) !== pathKey(turn.projectCwd)
        ? { worktreeCwd: turn.cwd }
        : {}),
      harness: turn.harness,
      model: turn.model,
      ...(turn.modelSettings ? { modelSettings: turn.modelSettings } : {}),
      runtimeMode: turn.runtimeMode,
      ...(turn.providerAccountId && turn.providerAccountId !== "default"
        ? { providerAccountId: turn.providerAccountId }
        : {}),
      ...(turn.providerSessionId
        ? { resumeProviderSessionId: turn.providerSessionId }
        : {}),
    });
    this.remember(turn.sessionId, {
      hostSessionId: receipt.sessionId,
      harness: turn.harness,
      cwd: turn.cwd,
    });
    return this.sync(receipt.sessionId);
  }

  /** Follows an engine session until its turn ends, reopening the event
   * stream (and catching up with `sessions.sync`) whenever it drops. */
  private follow(
    sessionId: string,
    known: HostSession,
    onChange: (known: HostSession) => void,
  ): { state: Follow; done: Promise<HostSession> } {
    let resolveDone!: (value: HostSession) => void;
    let rejectDone!: (error: Error) => void;
    const done = new Promise<HostSession>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    let stopStream: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let reading: Promise<void> | undefined;
    const state: Follow = {
      hostSessionId: known.session.id,
      known,
      runId: known.runId,
      closed: false,
      check: () => {
        const current = state.known;
        if (
          state.until !== undefined &&
          current.revision >= state.until &&
          current.status !== "running"
        )
          finish(() => resolveDone(current));
      },
      abort: (error) => finish(() => rejectDone(error)),
    };
    const finish = (settle: () => void) => {
      if (state.closed) return;
      state.closed = true;
      stopStream?.();
      clearTimeout(timer);
      if (this.live.get(sessionId) === state) this.live.delete(sessionId);
      settle();
    };
    const update = (next: HostSession) => {
      if (state.closed) return;
      if (next !== state.known) {
        state.known = next;
        if (next.runId) state.runId = next.runId;
        onChange(next);
      }
      state.check();
    };
    const reload = () =>
      (reading ??= this.sync(state.hostSessionId, state.known)
        .then(update)
        .catch((error: unknown) => {
          if (missing(error))
            state.abort(
              new Error("The local engine no longer has this chat's session"),
            );
        })
        .finally(() => {
          reading = undefined;
        }));
    const reconnect = () => {
      if (state.closed) return;
      const delay = Math.min(
        this.retry.maxMs,
        this.retry.initialMs * 2 ** attempt++,
      );
      timer = setTimeout(() => {
        void reload().finally(() => void open());
      }, delay);
    };
    const open = async () => {
      if (state.closed) return;
      try {
        const close = await this.client.openEvents(
          state.hostSessionId,
          state.known.revision,
          {
            onEvent: (event, data) => {
              if (event === "ready") attempt = 0;
              else if (event === "resync") void reload();
              else if (event === "deleted")
                state.abort(
                  new Error(
                    "The local engine no longer has this chat's session",
                  ),
                );
              else if (event === "session") {
                const pushed = data as { rev?: number; sync?: SessionSync };
                if (!pushed?.sync || (pushed.rev ?? 0) <= state.known.revision)
                  return;
                try {
                  update(applySessionSync(state.known, pushed.sync));
                } catch {
                  void reload();
                }
              }
            },
            onEnd: (error) => {
              stopStream = undefined;
              if (error && PERMANENT.test(error)) state.abort(new Error(error));
              else reconnect();
            },
          },
        );
        if (state.closed) close();
        else stopStream = close;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (PERMANENT.test(message)) state.abort(new Error(message));
        else reconnect();
      }
    };
    this.live.set(sessionId, state);
    void open();
    return { state, done };
  }

  private mirror(
    turn: Pick<LocalEngineTurn, "onUpdate" | "onEvent">,
    before: ReadonlySet<string>,
    shown: Set<string>,
    providerSessionId: string | null | undefined,
  ) {
    let provider = providerSessionId;
    return (known: HostSession, drop?: string) => {
      const blocks = known.session.blocks.filter(
        (block) =>
          !before.has(block.id) && block.role !== "user" && block.id !== drop,
      );
      for (const block of blocks) shown.add(block.id);
      const session = Object.fromEntries(
        MIRRORED_FIELDS.map((field) => [field, known.session[field]]),
      ) as LocalEngineUpdate["session"];
      turn.onUpdate({ blocks, shownIds: shown, session });
      const bound = known.session.providerSessionId;
      if (bound && bound !== provider) {
        provider = bound;
        turn.onEvent?.({
          type: "session.providerBound",
          providerSessionId: bound,
        });
      }
    };
  }

  /** How a turn ended. The engine settles a failed turn as idle with its
   * error as the last block, and an interrupted one as `interrupted`; the
   * error is taken out of the mirror so the turn pipeline shows it once. */
  private outcome(
    known: HostSession,
    before: ReadonlySet<string>,
    mirror: (known: HostSession, drop?: string) => void,
  ): { text: string } {
    const blocks = known.session.blocks.filter(
      (block) => !before.has(block.id),
    );
    const last = lastOf(blocks);
    const failed = last?.role === "system" && !isInterruptNote(last);
    if (known.status !== "interrupted" && !failed)
      return { text: replyText(blocks) };
    if (failed) mirror(known, last.id);
    throw new Error(
      (failed && last.text) || "The local engine interrupted this turn",
    );
  }

  /** Runs one turn of a desktop chat in the engine; resolves with the reply
   * once it ends, and rejects when the turn failed or was interrupted. */
  async runTurn(turn: LocalEngineTurn): Promise<{ text: string }> {
    if (this.live.has(turn.sessionId))
      throw new Error("A local engine turn is already running in this chat");
    const known = await this.hostSession(turn);
    const input = await engineAttachments(
      (method, params) => this.request(method, params),
      turn.text,
      turn.attachments,
    );
    const before = new Set(known.session.blocks.map((block) => block.id));
    const mirror = this.mirror(turn, before, new Set(), turn.providerSessionId);
    // Listening before sending: nothing the turn writes can be missed.
    const { state, done } = this.follow(turn.sessionId, known, (next) =>
      mirror(next),
    );
    this.handedOut.add(turn.sessionId);
    try {
      const receipt = await this.dispatch({
        type: "send",
        commandId: crypto.randomUUID(),
        sessionId: known.session.id,
        text: input.text,
        ...(input.attachments.length ? { attachments: input.attachments } : {}),
        ...(turn.intent && turn.intent !== "default"
          ? { intent: turn.intent }
          : {}),
      });
      state.until = receipt.revision;
      state.check();
    } catch (error) {
      state.abort(error instanceof Error ? error : new Error(String(error)));
    }
    return this.outcome(await done, before, mirror);
  }

  /**
   * Picks up the chat's latest engine turn after its window closed and
   * another opened: one still running is followed until it ends; one that
   * ended meanwhile is shown in full when the chat stopped at its
   * interruption note. Resolves `false` when there is nothing to pick up.
   */
  async resume(
    local: Session,
    handlers: Pick<LocalEngineTurn, "onUpdate" | "onEvent"> & {
      onAttached?: () => void;
    },
  ): Promise<boolean> {
    const sessionId = local.id;
    const saved = this.binding(sessionId);
    if (!saved || this.live.has(sessionId)) return false;
    let known: HostSession;
    try {
      known = await this.sync(saved.hostSessionId);
    } catch {
      return false;
    }
    const blocks = known.session.blocks;
    let start = blocks.length - 1;
    while (
      start >= 0 &&
      !(blocks[start].role === "user" && !blocks[start].draft)
    )
      start--;
    const before = new Set(blocks.slice(0, start + 1).map((block) => block.id));
    if (known.status !== "running") {
      if (!isInterruptNote(lastOf(local.blocks))) return false;
      // Only the chat's own last turn: what follows its last message must be
      // this engine turn's output, and none of it may sit earlier.
      const turnIds = new Set(blocks.slice(start + 1).map((block) => block.id));
      let userIndex = local.blocks.length - 1;
      while (userIndex >= 0 && local.blocks[userIndex].role !== "user")
        userIndex--;
      const tail = local.blocks
        .slice(userIndex + 1)
        .filter((block) => !isInterruptNote(block));
      const tailIds = new Set(tail.map((block) => block.id));
      const earlier = new Set(
        local.blocks.slice(0, userIndex + 1).map((block) => block.id),
      );
      if (
        !tail.every((block) => turnIds.has(block.id)) ||
        [...turnIds].some((id) => earlier.has(id) && !tailIds.has(id))
      )
        return false;
    }
    const mirror = this.mirror(
      handlers,
      before,
      new Set(),
      known.session.providerSessionId,
    );
    const { state, done } = this.follow(sessionId, known, (next) =>
      mirror(next),
    );
    this.handedOut.add(sessionId);
    state.until = known.revision;
    handlers.onAttached?.();
    mirror(known);
    state.check();
    this.outcome(await done, before, mirror);
    return true;
  }

  /** True once after this window ran the chat's turns in the engine: the
   * in-window adapter must then be bound to the conversation the engine
   * moved on before it takes the chat back. */
  handBack(sessionId: string): boolean {
    return this.handedOut.delete(sessionId);
  }

  /** Stops the chat's engine turn, whichever window started it, and waits
   * until the engine has stopped its provider; for a chat being deleted. */
  async stopHosted(sessionId: string, timeoutMs = 10_000): Promise<void> {
    const live = this.live.get(sessionId);
    const hostSessionId =
      live?.hostSessionId ?? this.binding(sessionId)?.hostSessionId;
    if (!hostSessionId) return;
    live?.abort(new Error("Stopped"));
    try {
      let known = await this.sync(hostSessionId);
      if (known.status !== "running" || !known.runId) return;
      await this.dispatch({
        type: "cancel",
        commandId: crypto.randomUUID(),
        sessionId: hostSessionId,
        runId: known.runId,
      });
      const deadline = Date.now() + timeoutMs;
      while (known.status === "running" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        known = await this.sync(hostSessionId, known);
      }
    } catch (error) {
      if (!missing(error)) console.error(error);
    }
  }

  private target(sessionId: string) {
    const state = this.live.get(sessionId);
    return state?.runId ? { state, runId: state.runId } : undefined;
  }

  /** Answers an approval the engine's turn asked for; false when this chat
   * has no engine turn. */
  approve(
    sessionId: string,
    requestId: number,
    decision: ApprovalDecision,
  ): boolean {
    const target = this.target(sessionId);
    if (!target) return false;
    void this.dispatch({
      type: "approve",
      commandId: crypto.randomUUID(),
      sessionId: target.state.hostSessionId,
      runId: target.runId,
      requestId,
      decision,
    }).catch(console.error);
    return true;
  }

  answer(
    sessionId: string,
    requestId: number,
    reply: UserQuestionReply,
  ): boolean {
    const target = this.target(sessionId);
    if (!target) return false;
    void this.dispatch({
      type: "answer",
      commandId: crypto.randomUUID(),
      sessionId: target.state.hostSessionId,
      runId: target.runId,
      requestId,
      reply,
    }).catch(console.error);
    return true;
  }

  /** Sends a message into the running turn; the engine queues it when the
   * provider cannot steer. */
  async steer(
    sessionId: string,
    text: string,
    attachments: Attachment[] = [],
  ): Promise<boolean> {
    const target = this.target(sessionId);
    if (!target) return false;
    const input = await engineAttachments(
      (method, params) => this.request(method, params),
      text,
      attachments,
    );
    await this.dispatch({
      type: "steer",
      commandId: crypto.randomUUID(),
      sessionId: target.state.hostSessionId,
      runId: target.runId,
      text: input.text,
      ...(input.attachments.length ? { attachments: input.attachments } : {}),
    });
    return true;
  }

  /** Stops this chat's engine turn. Following ends at once, so a stop works
   * even while the engine is unreachable. */
  cancel(sessionId: string): boolean {
    const state = this.live.get(sessionId);
    if (!state) return false;
    if (state.runId)
      void this.dispatch({
        type: "cancel",
        commandId: crypto.randomUUID(),
        sessionId: state.hostSessionId,
        runId: state.runId,
      }).catch(console.error);
    state.abort(new Error("Stopped"));
    return true;
  }
}

/** Removes the note an interrupted window left on a turn the engine kept
 * running, and marks the chat busy again while it is followed. */
export function prepareLocalEngineResume(session: Session): Session {
  return {
    ...session,
    blocks: isInterruptNote(lastOf(session.blocks))
      ? session.blocks.slice(0, -1)
      : session.blocks,
    busy: true,
  };
}

let shared: LocalEngineTransport | undefined;

/** The window's transport to the desktop's local engine. */
export function localEngineTransport(): LocalEngineTransport {
  return (shared ??= new LocalEngineTransport(tauriLocalEngineClient));
}

/** Whether a turn of this local chat runs in the engine: the setting is on
 * and the provider is one the engine runs for the desktop. */
export function routesToLocalEngine(
  session: Pick<Session, "harness" | "ephemeral">,
): boolean {
  return (
    loadLocalEngineMode() &&
    isLocalEngineHarness(session.harness) &&
    session.ephemeral !== true
  );
}
