/**
 * Irgatos MCP server: lets an outside agent (Google Antigravity, Claude
 * Desktop, any MCP client) hand work to Irgatos and follow it.
 *
 * It is a thin stdio client of the app's own browser-access API (port 47620),
 * the same one the phone page uses, so every chat it starts shows up in the
 * desktop Fleet like any other. Projects on connected machines are part of
 * that API as `remote://<host>/<path>`, so delegating to a remote host is just
 * picking one of its projects. Other Macs running Irgatos are reached the same
 * way over Tailscale, listed as extra instances in the config file.
 *
 * Zero dependencies: JSON-RPC 2.0, one message per line, on stdin/stdout.
 */
import { readFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

import {
  isJsonObject,
  JSON_RPC_ERRORS,
  jsonRpcIdOf,
  readJsonRpcRequest,
  readWebApiEnvelope,
  WEB_OVERVIEW_BUCKETS,
  type JsonObject,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type WebAutoReviewInfoWire,
  type WebAutoReviewOverviewWire,
  type WebAutoReviewStatusWire,
  type WebBlockWire,
  type WebDeployWaitWire,
  type WebFleetEntryWire,
  type WebIrgatChatWire,
  type WebIrgatNewChatResult,
  type WebIrgatsWire,
  type WebIrgatWire,
  type WebModelsWire,
  type WebNewChatResult,
  type WebOverviewBucket,
  type WebOverviewWire,
  type WebProjectsWire,
  type WebQuestionWire,
  type WebReadAction,
  type WebRequestWire,
  type WebSecretWaitWire,
  type WebSessionWire,
  type WebWriteAction,
} from '../src/contracts';
import { IRGAT_MANAGEMENT_TOOLS } from './tools/irgats';
import { OPERATIONS_TOOLS } from './tools/operations';
import {
  DESTRUCTIVE_ANNOTATIONS,
  IDEMPOTENT_WRITE_ANNOTATIONS,
  instanceArg,
  instanceProp,
  matchIrgats,
  READ_ONLY_ANNOTATIONS,
  resolveIrgat,
  str,
  type Tool,
  WRITE_ANNOTATIONS,
} from './tools/shared';
import { filesProp, uploadFiles, WORK_TOOLS } from './tools/work';
import { WORKSPACE_TOOLS } from './tools/workspace';

export {
  DESTRUCTIVE_ANNOTATIONS,
  IDEMPOTENT_WRITE_ANNOTATIONS,
  instanceArg,
  instanceProp,
  matchIrgats,
  READ_ONLY_ANNOTATIONS,
  resolveIrgat,
  str,
  type Tool,
  WRITE_ANNOTATIONS,
};

export const SERVER_NAME = 'irgatos';
declare const __IRGATOS_VERSION__: string | undefined;
/** The app version the bundle was built with (set by mcp/build.mjs). */
export const SERVER_VERSION = typeof __IRGATOS_VERSION__ === 'string' ? __IRGATOS_VERSION__ : 'dev';
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_URL = 'http://127.0.0.1:47620';
const REMOTE_PREFIX = 'remote://';
const REQUEST_TIMEOUT_MS = 25_000;
/** The app answers newChat once the first turn is taken (up to 60 s on a remote host). */
const LAUNCH_TIMEOUT_MS = 70_000;
const WAIT_MAX_SECONDS = 50;
const POLL_MS = 1_500;
/** With the change stream up, a chat is read again at least this often anyway. */
const STREAM_RECHECK_MS = 5_000;
/** Notes for a streaming chat come many times a second; reads stay this far apart. */
const STREAM_READ_GAP_MS = 250;
/** A chat just delegated may not be busy yet; it counts as settled once idle this long. */
const START_GRACE_MS = 6_000;
/** How long the change stream may take to answer before the wait polls without it. */
const STREAM_OPEN_MS = 3_000;
const TEXT_LIMIT = 4_000;
/** The app sends a reply up to 20,000 characters; a report should arrive whole. */
const REPLY_LIMIT = 20_000;
const TOOL_OUTPUT_LIMIT = 600;

// ---------------------------------------------------------------- config --

export type Instance = { name: string; url: string; token?: string; tokenFile?: string };

/** Where the app keeps `web-access.token`, per OS (Tauri's app data dir). */
export function defaultTokenFile(home = homedir(), os = platform(), env = process.env): string {
  const id = 'com.irgatos.desktop';
  if (os === 'darwin') return join(home, 'Library/Application Support', id, 'web-access.token');
  if (os === 'win32') return join(env.APPDATA ?? join(home, 'AppData/Roaming'), id, 'web-access.token');
  return join(env.XDG_DATA_HOME ?? join(home, '.local/share'), id, 'web-access.token');
}

export function defaultConfigFile(home = homedir(), env = process.env): string {
  return env.IRGATOS_MCP_CONFIG ?? join(home, '.irgatos', 'mcp-instances.json');
}

/**
 * The local app always comes first as "local". The config file may add other
 * Irgatos instances (another Mac over Tailscale) or override "local":
 * `{"instances":[{"name":"studio","url":"http://100.x.y.z:47620","token":"…"}]}`.
 */
export function loadInstances(
  read: (path: string) => string = (path) => readFileSync(path, 'utf8'),
  env = process.env,
): Instance[] {
  const local: Instance = {
    name: 'local',
    url: env.IRGATOS_URL ?? DEFAULT_URL,
    ...(env.IRGATOS_TOKEN ? { token: env.IRGATOS_TOKEN } : { tokenFile: defaultTokenFile() }),
  };
  let extra: Instance[] = [];
  try {
    const parsed = JSON.parse(read(defaultConfigFile(undefined, env))) as { instances?: unknown };
    if (Array.isArray(parsed.instances)) {
      extra = parsed.instances.flatMap((entry): Instance[] => {
        const item = (entry ?? {}) as Record<string, unknown>;
        if (typeof item.name !== 'string' || !item.name.trim()) return [];
        if (typeof item.url !== 'string' || !/^https?:\/\//.test(item.url)) return [];
        return [
          {
            name: item.name.trim(),
            url: item.url.replace(/\/+$/, ''),
            ...(typeof item.token === 'string' ? { token: item.token } : {}),
            ...(typeof item.tokenFile === 'string' ? { tokenFile: item.tokenFile } : {}),
          },
        ];
      });
    }
  } catch {
    // No config file: only the local app.
  }
  const overridesLocal = extra.find((entry) => entry.name === 'local');
  return [overridesLocal ?? local, ...extra.filter((entry) => entry.name !== 'local')];
}

// ---------------------------------------------------------------- client --

export type Fetch = typeof fetch;

export class IrgatosClient {
  constructor(
    readonly instance: Instance,
    private readonly fetchImpl: Fetch = fetch,
    private readonly readToken: (path: string) => string = (path) => readFileSync(path, 'utf8'),
  ) {}

  private token(): string {
    if (this.instance.token) return this.instance.token;
    if (!this.instance.tokenFile) throw new Error(`Instance "${this.instance.name}" has no token.`);
    try {
      return this.readToken(this.instance.tokenFile).trim();
    } catch {
      throw new Error(
        `Irgatos access token not found for "${this.instance.name}". Open Irgatos and turn on ` +
          'Settings > Browser access (it creates the token), then try again.',
      );
    }
  }

  async read<T = unknown>(action: WebReadAction, params: Record<string, string> = {}): Promise<T> {
    const query = new URLSearchParams(params).toString();
    return this.call<T>('GET', `${action}${query ? `?${query}` : ''}`);
  }

  async write<T = unknown>(action: WebWriteAction, body: Record<string, unknown>): Promise<T> {
    return this.call<T>('POST', action, body);
  }

  /**
   * Opens the app's change stream (`GET /api/events`); null when the app has
   * none (an older build answers 404) or it does not answer within
   * `openMs`, so the caller polls instead. `signal` closes it.
   */
  async events(signal: AbortSignal, openMs = STREAM_OPEN_MS): Promise<ChangeStream | null> {
    const opening = new AbortController();
    const cancel = () => opening.abort();
    signal.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(cancel, openMs);
    try {
      if (signal.aborted) return null;
      const response = await this.fetchImpl(`${this.instance.url}/api/events`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${this.token()}`, Accept: 'text/event-stream' },
        signal: opening.signal,
      });
      clearTimeout(timer);
      const type = response.headers.get('content-type') ?? '';
      if (!response.ok || !type.startsWith('text/event-stream') || !response.body) {
        await response.body?.cancel().catch(() => {});
        return null;
      }
      return new ChangeStream(response.body, opening.signal);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.token()}` };
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
      headers['X-Irgatos-Web'] = '1';
    }
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.instance.url}/api/${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(path === 'newChat' ? LAUNCH_TIMEOUT_MS : REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new Error(
        `Cannot reach Irgatos "${this.instance.name}" at ${this.instance.url}: ` +
          `${error instanceof Error ? error.message : String(error)}. Is the app running with ` +
          'Browser access on?',
      );
    }
    if (response.status === 401 || response.status === 403)
      throw new Error(`Irgatos "${this.instance.name}" refused the access token.`);
    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      throw new Error(`Irgatos "${this.instance.name}" answered HTTP ${response.status}.`);
    }
    const payload = readWebApiEnvelope<T>(raw);
    if (!payload?.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`);
    return payload.result;
  }
}

/** A change note from the app: a chat changed, or the lists did. */
export type ChangeNote = { type: string; sessionId?: string };

/**
 * The app's change stream, read in the background. It remembers which chats
 * changed since `clear`, so a note that lands between a read and the next
 * `wait` still wakes it.
 */
export class ChangeStream {
  closed = false;
  private readonly changed = new Set<string>();
  private wake: (() => void) | null = null;

  constructor(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
    void this.pump(body, signal);
  }

  private async pump(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const onAbort = () => void reader.cancel().catch(() => {});
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, '\n');
        let end: number;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          this.take(buffer.slice(0, end));
          buffer = buffer.slice(end + 2);
        }
      }
    } catch {
      // Aborted or dropped: `closed` sends the waiter back to polling.
    } finally {
      signal.removeEventListener('abort', onAbort);
      this.closed = true;
      this.wake?.();
    }
  }

  /** One SSE event: its `data:` lines, skipping comments and named events. */
  private take(event: string) {
    const lines = event.split('\n');
    if (lines.some((line) => line.startsWith('event:') && line.slice(6).trim() !== 'message')) return;
    const data = lines
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n');
    if (!data) return;
    let note: ChangeNote;
    try {
      note = JSON.parse(data) as ChangeNote;
    } catch {
      return;
    }
    if (note?.type !== 'session' || typeof note.sessionId !== 'string') return;
    this.changed.add(note.sessionId);
    this.wake?.();
  }

  clear(sessionId: string) {
    this.changed.delete(sessionId);
  }

  /** Resolves once one of `sessionIds` has changed since `clear`, the stream ends, or `timeout` does. */
  async wait(sessionIds: string | string[], timeout: Promise<unknown>): Promise<void> {
    const ids = typeof sessionIds === 'string' ? [sessionIds] : sessionIds;
    while (!this.closed && !ids.some((id) => this.changed.has(id))) {
      const woken = new Promise<'note'>((resolve) => (this.wake = () => resolve('note')));
      const why = await Promise.race([woken, timeout.then(() => 'timeout' as const)]);
      this.wake = null;
      if (why === 'timeout') return;
    }
  }
}

// ------------------------------------------------------------- shaping --

const BUCKETS = WEB_OVERVIEW_BUCKETS;

/** `remote://host/path` → its host id; local paths → "local". */
export function hostOf(path: string, names: HostNames = {}): string {
  if (!path.startsWith(REMOTE_PREFIX)) return 'local';
  const id = path.slice(REMOTE_PREFIX.length).split('/')[0];
  return id ? (names[id] ?? id) : 'local';
}

/** Remote environment id → the machine's name, as Settings > Remote shows it. */
export type HostNames = Record<string, string>;

/**
 * The desktop keeps connected machines next to the access token. Only their
 * ids and names are read here; their tokens stay where they are.
 */
export function readHostNames(dataDir: string, read: (path: string) => string): HostNames {
  try {
    const machines = JSON.parse(read(join(dataDir, 'remote-machines.json'))) as unknown;
    if (!Array.isArray(machines)) return {};
    const names: HostNames = {};
    for (const machine of machines)
      if (isJsonObject(machine) && typeof machine.environmentId === 'string' && typeof machine.name === 'string')
        names[machine.environmentId] = machine.name;
    return names;
  } catch {
    return {};
  }
}

function clip(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  return value.length > limit ? `${value.slice(0, limit)}… [${value.length - limit} more chars]` : value;
}

type RawQuestion = WebQuestionWire;

/** What the tools answer with: shaped for an outside agent, not the app's own shapes. */
export type McpQuestion = {
  key: string;
  header?: string;
  question: string;
  multiSelect: boolean;
  allowsFreeText: boolean;
  options: { key: string; label: string; description?: string; recommended?: true }[];
};
export type McpRequest =
  | { kind: 'approval'; requestId?: number; label?: string; detail?: string; howToAnswer: string }
  | { kind: 'question'; requestId?: number; title?: string; questions: McpQuestion[]; howToAnswer: string }
  | { kind: 'secretApproval' | 'secretRequest'; blockId?: string; secret?: string; detail?: string; howToAnswer: string }
  | { kind: 'deploy'; requestId?: string; target?: string; detail?: string; howToAnswer: string };
export type McpEntry = {
  sessionId?: string;
  state?: string;
  title?: string;
  harness?: string;
  project?: string;
  host: string;
  branch?: string;
  irgat?: string;
  doing?: string;
  waitingOn?: McpRequest[];
  edited?: string[];
  turnAt?: number;
  autoReview?: WebAutoReviewStatusWire;
};
export type McpOverview = Partial<Record<WebOverviewBucket, McpEntry[]>> & {
  idleCount?: number;
  irgatTasksWaitingOnUser?: JsonObject[];
};
export type McpBlock = {
  id?: string;
  at?: number;
  files?: string[];
  role?: string;
  text?: string;
  tool?: { label?: string; status?: string; detail?: string; output?: string };
  approval?: WebBlockWire['approval'];
  streaming?: true;
};
export type McpSession = {
  sessionId?: string;
  title?: string;
  harness?: string;
  model?: string;
  effort?: string;
  project?: string;
  host: string;
  cwd?: string;
  workCwd?: string;
  branch?: string;
  state: 'needsInput' | 'running' | 'idle';
  doing?: string;
  waitingOn?: McpRequest[];
  autoReview?: WebAutoReviewInfoWire;
  lastReply?: string;
  olderMessagesOmitted?: number;
  transcript: McpBlock[];
};

function isAutoReviewActive(status?: WebAutoReviewStatusWire): boolean {
  return status?.state === 'reviewing' || status?.state === 'patching';
}

function autoReviewDoing(status: WebAutoReviewStatusWire): string {
  const round = status.round ? ` #${status.round}` : '';
  const who = status.reviewerHarness ? `, ${status.reviewerHarness}` : '';
  if (status.state === 'patching') {
    const count =
      typeof status.findingsCount === 'number' ? `, ${status.findingsCount} findings` : '';
    return `Auto Review${round} (patching${count})`;
  }
  return `Auto Review${round} (${status.state}${who})`;
}

/**
 * Questions as an outside agent can answer them: harness ids are often the
 * whole question or option text, which agents retype wrong, so each question
 * gets a short key (q1, q2…) and each option a number (1, 2…).
 */
function shapeQuestion(question: RawQuestion, index: number): McpQuestion {
  return {
    key: `q${index + 1}`,
    ...(question.header ? { header: question.header } : {}),
    question: question.prompt ?? question.id,
    multiSelect: !!question.multiSelect,
    allowsFreeText: !!question.allowCustom,
    options: (question.options ?? []).map((option, at) => ({
      key: String(at + 1),
      label: option.label ?? option.id,
      ...(option.description ? { description: option.description } : {}),
      ...(option.recommended ? { recommended: true } : {}),
    })),
  };
}

function shapeRequest(request: WebRequestWire): McpRequest {
  if (request.kind === 'approval')
    return {
      kind: 'approval',
      requestId: request.requestId,
      label: request.label,
      ...(request.detail ? { detail: request.detail } : {}),
      howToAnswer: 'irgatos_respond with decision allow, deny or allowAll',
    };
  const prompt = request.prompt ?? {};
  const questions = Array.isArray(prompt.questions) ? prompt.questions : [];
  return {
    kind: 'question',
    requestId: request.requestId,
    ...(prompt.title ? { title: prompt.title } : {}),
    questions: questions.map(shapeQuestion),
    howToAnswer:
      'irgatos_answer with answers {"q1":["2"]} (question key -> option keys; labels work too), ' +
      'free text in custom {"q1":"..."} when allowsFreeText, or skip:true',
  };
}

/**
 * Vault cards and deploys: the agent ended its turn and waits on them, so
 * the chat is not finished. Only the user may type a secret in.
 */
export function shapeWaits(secrets: unknown, deploys: unknown): McpRequest[] {
  const cards = (Array.isArray(secrets) ? secrets : []) as WebSecretWaitWire[];
  const asked = (Array.isArray(deploys) ? deploys : []) as WebDeployWaitWire[];
  return [
    ...cards.map((card): McpRequest => {
      if (card.kind === 'secretRequest')
        return {
          kind: 'secretRequest',
          blockId: card.blockId,
          secret: card.request?.label || card.request?.name,
          ...(card.request?.description ? { detail: card.request.description } : {}),
          howToAnswer:
            'Only the user can type this value, on the card in Irgatos (Mac or phone). Tell them; ' +
            'never ask for or send the secret in a message.',
        };
      const approval = card.approval ?? {};
      return {
        kind: 'secretApproval',
        blockId: card.blockId,
        secret: approval.label || approval.name,
        detail: [approval.action, approval.program ?? approval.target].filter(Boolean).join(': '),
        howToAnswer:
          'irgatos_chat_permissions action secret_approval with this blockId and answer once, chat, ' +
          `${approval.program && !approval.interpreter ? 'always, ' : ''}or deny — only if the user ` +
          'allowed it; otherwise ask the user.',
      };
    }),
    ...asked.map((deploy): McpRequest => ({
      kind: 'deploy',
      requestId: deploy.id,
      target: deploy.target,
      detail: [
        deploy.branch && `branch ${deploy.branch}`,
        deploy.commit && `commit ${deploy.commit.slice(0, 12)}`,
        deploy.dirty && 'uncommitted changes',
        deploy.note,
      ]
        .filter(Boolean)
        .join(', '),
      howToAnswer: 'irgatos_deploy with decision deploy or deny — only when the user asked for this deploy.',
    })),
  ];
}

const norm = (text: unknown) =>
  String(text ?? '')
    .replace(/\s*\(recommended\)\s*$/i, '')
    .trim()
    .toLowerCase();

/**
 * Maps what an agent wrote (q1 / 1 / header / the real id; option 2 / its
 * label / its id) to the harness's own ids. Throws with the valid choices
 * rather than let a mismatch go through as a silent skip.
 */
export function resolveAnswers(
  questions: RawQuestion[],
  answers: Record<string, unknown> = {},
  custom: Record<string, unknown> = {},
): { answers: Record<string, string[]>; custom: Record<string, string> } {
  const findQuestion = (key: string) => {
    const k = norm(key);
    const byIndex = /^q?(\d+)$/.exec(k);
    if (byIndex) return questions[Number(byIndex[1]) - 1];
    return questions.find(
      (q) => norm(q.id) === k || norm(q.header) === k || norm(q.prompt) === k,
    ) ?? (questions.length === 1 ? questions[0] : undefined);
  };
  const choices = (q: RawQuestion) =>
    (q.options ?? []).map((o, i) => `${i + 1}=${o.label ?? o.id}`).join(', ');
  const outAnswers: Record<string, string[]> = {};
  const outCustom: Record<string, string> = {};
  for (const [key, value] of Object.entries(answers)) {
    const question = findQuestion(key);
    if (!question)
      throw new Error(`No question "${key}". Use ${questions.map((_, i) => `q${i + 1}`).join(', ')}.`);
    const picked = (Array.isArray(value) ? value : [value]).map(String);
    outAnswers[question.id] = picked.map((pick) => {
      const p = norm(pick);
      const options = question.options ?? [];
      const option = /^\d+$/.test(p)
        ? options[Number(p) - 1]
        : options.find((o) => [o.id, o.label, o.wireLabel].some((name) => norm(name) === p));
      if (!option)
        throw new Error(
          `"${pick}" is not an option of ${key}. Options: ${choices(question)}` +
            (question.allowCustom ? '; or put free text in custom.' : '.'),
        );
      return option.id;
    });
    if (!question.multiSelect && outAnswers[question.id].length > 1)
      throw new Error(`${key} takes one option.`);
  }
  for (const [key, value] of Object.entries(custom)) {
    const text = String(value ?? '').trim();
    if (!text) continue;
    const question = findQuestion(key);
    if (!question) throw new Error(`No question "${key}" for custom text.`);
    if (!question.allowCustom) throw new Error(`${key} takes only its options: ${choices(question)}.`);
    outCustom[question.id] = text;
  }
  const missing = questions
    .map((q, i) => ({ q, key: `q${i + 1}` }))
    .filter(({ q }) => !outAnswers[q.id]?.length && !outCustom[q.id]);
  if (missing.length === questions.length)
    throw new Error('Nothing answered. Give answers (or custom text), or pass skip:true to skip.');
  if (missing.length)
    throw new Error(`Answer every question; missing ${missing.map((m) => m.key).join(', ')}.`);
  return { answers: outAnswers, custom: outCustom };
}

export function shapeEntry(entry: WebFleetEntryWire, names: HostNames = {}): McpEntry {
  const requests = [
    ...(Array.isArray(entry.requests) ? entry.requests : []).map(shapeRequest),
    ...shapeWaits(entry.secrets, entry.deploys),
  ];
  const project = typeof entry.project === 'string' ? entry.project : '';
  return {
    sessionId: entry.sessionId,
    state: entry.bucket,
    title: entry.title,
    harness: entry.harness,
    project: entry.projectLabel,
    host: hostOf(project || String(entry.workCwd ?? ''), names),
    ...(entry.branch ? { branch: entry.branch } : {}),
    ...(entry.irgat ? { irgat: entry.irgat } : {}),
    ...(entry.activity ? { doing: clip(entry.activity, 300) } : {}),
    ...(requests.length ? { waitingOn: requests } : {}),
    ...(Array.isArray(entry.editedPaths) && entry.editedPaths.length
      ? { edited: entry.editedPaths }
      : {}),
    ...(entry.bucket === 'review' && entry.turnAt ? { turnAt: entry.turnAt } : {}),
    ...(entry.autoReview ? { autoReview: entry.autoReview } : {}),
  };
}

export function shapeOverview(
  overview: WebOverviewWire,
  host?: string,
  includeIdle = false,
  names: HostNames = {},
): McpOverview {
  const out: McpOverview = {};
  for (const bucket of BUCKETS) {
    const listed = overview[bucket];
    const rows = (Array.isArray(listed) ? listed : [])
      .map((entry) => shapeEntry(entry, names))
      .filter((row) => !host || row.host === host);
    // Idle chats pile up by the hundred; only their count unless asked.
    if (bucket === 'idle' && !includeIdle) out.idleCount = rows.length;
    else out[bucket] = rows;
  }
  const tasks = Array.isArray(overview.waitingTasks) ? overview.waitingTasks : [];
  if (tasks.length && !host)
    out.irgatTasksWaitingOnUser = tasks.map((entry) => ({
      irgat: entry.irgatName ?? entry.irgatId ?? '',
      ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
      taskId: entry.task?.id ?? '',
      title: entry.task?.title ?? '',
      ...(entry.task?.nextStep ? { nextStep: entry.task.nextStep } : {}),
    }));
  return out;
}

export function shapeBlock(block: WebBlockWire): McpBlock {
  const tool = block.tool;
  return {
    ...(block.id ? { id: block.id } : {}),
    ...(block.at ? { at: block.at } : {}),
    role: block.role,
    ...(clip(block.text, TEXT_LIMIT) ? { text: clip(block.text, TEXT_LIMIT) } : {}),
    ...(tool
      ? {
          tool: {
            label: tool.label,
            ...(tool.status ? { status: tool.status } : {}),
            ...(clip(tool.detail, TOOL_OUTPUT_LIMIT) ? { detail: clip(tool.detail, TOOL_OUTPUT_LIMIT) } : {}),
            ...(clip(tool.output, TOOL_OUTPUT_LIMIT) ? { output: clip(tool.output, TOOL_OUTPUT_LIMIT) } : {}),
          },
        }
      : {}),
    ...(block.approval ? { approval: block.approval } : {}),
    ...(Array.isArray(block.files) && block.files.length ? { files: block.files } : {}),
    ...(block.streaming ? { streaming: true } : {}),
  };
}

export function shapeSession(session: WebSessionWire, names: HostNames = {}): McpSession {
  const blocks = Array.isArray(session.blocks) ? session.blocks : [];
  const requests = [
    ...(Array.isArray(session.requests) ? session.requests : []).map(shapeRequest),
    ...shapeWaits(session.secrets, session.deploys),
  ];
  const lastReply = [...blocks].reverse().find((block) => block.role === 'assistant' && block.text);
  const reviewStatus = session.autoReview?.status;
  const reviewActive = isAutoReviewActive(reviewStatus);
  const state: McpSession['state'] = requests.length
    ? 'needsInput'
    : session.busy || reviewActive
      ? 'running'
      : 'idle';
  const doing = session.activity
    ? clip(session.activity, 300)
    : reviewActive && reviewStatus
      ? autoReviewDoing(reviewStatus)
      : undefined;
  return {
    sessionId: session.id,
    title: session.title,
    harness: session.harness,
    model: session.model,
    ...(session.effort?.value ? { effort: session.effort.value } : {}),
    project: session.projectLabel,
    host: hostOf(String(session.cwd ?? ''), names),
    cwd: session.cwd,
    ...(session.workCwd ? { workCwd: session.workCwd } : {}),
    ...(session.branch ? { branch: session.branch } : {}),
    state,
    ...(doing ? { doing } : {}),
    ...(requests.length ? { waitingOn: requests } : {}),
    ...(session.autoReview ? { autoReview: session.autoReview } : {}),
    ...(lastReply ? { lastReply: clip(lastReply.text, REPLY_LIMIT) } : {}),
    olderMessagesOmitted: session.omitted,
    transcript: blocks.map(shapeBlock),
  };
}

// --------------------------------------------------------------- irgats --

const shapeIrgatChat = (chat: WebIrgatChatWire) => ({
  sessionId: chat.sessionId,
  title: chat.title ?? '',
  status: chat.status ?? 'idle',
});

export function shapeIrgat(irgat: WebIrgatWire): JsonObject {
  return {
    id: irgat.id,
    name: irgat.name ?? '',
    ...(irgat.paused ? { paused: true } : {}),
    projects: irgat.projects ?? [],
    status: irgat.status ?? 'idle',
    ...(irgat.activity ? { activity: irgat.activity } : {}),
    // Builds before 2.14 do not send the main chat.
    ...(irgat.mainChat ? { mainChat: shapeIrgatChat(irgat.mainChat) } : {}),
    chats: (irgat.chats ?? []).map(shapeIrgatChat),
  };
}

const irgatProp = {
  irgat: {
    type: 'string',
    description: 'Irgat id or name from irgatos_irgats (e.g. LocalAI); case is ignored.',
  },
};

// --------------------------------------------------------------- models --

const slug = (text: unknown) =>
  String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/**
 * Finds the model an agent meant: its id (claude:sonnet), the part after the
 * colon (sonnet), its name (Sonnet 5.5) or an API-style id
 * (claude-sonnet-5-5), case and punctuation ignored. Throws with the choices
 * rather than let a near miss start the work on another model.
 */
export function pickModel(
  models: WebModelsWire,
  asked: string,
  harness?: string,
): { harness: string; model: string } {
  const want = slug(asked);
  const groups = (models.harnesses ?? []).filter(
    (entry) => !harness || entry.harness === harness,
  );
  if (harness && !groups.length) {
    const ids = (models.harnesses ?? []).map((entry) => entry.harness);
    throw new Error(`No harness "${harness}". Use one of: ${ids.join(', ')}.`);
  }
  const hits: { harness: string; model: string; exact: boolean }[] = [];
  for (const group of groups)
    for (const model of group.models ?? []) {
      const id = String(model.id);
      const keys = [
        id,
        id.slice(id.indexOf(':') + 1),
        model.name,
        `${group.harness} ${model.name}`,
      ].map(slug);
      if (keys.includes(want))
        hits.push({ harness: String(group.harness), model: id, exact: id === asked });
    }
  const exact = hits.filter((hit) => hit.exact);
  const found = exact.length ? exact : hits;
  if (found.length === 1) return { harness: found[0].harness, model: found[0].model };
  const listed = (found.length ? found.map((hit) => ({ harness: hit.harness, id: hit.model })) : groups.flatMap(
    (group) => (group.models ?? []).map((model) => ({
      harness: String(group.harness),
      id: `${model.id} (${model.name})`,
    })),
  )).map((entry) => entry.id);
  throw new Error(
    found.length
      ? `"${asked}" matches several models: ${listed.join(', ')}. Give the full id or a harness.`
      : `No model "${asked}"${harness ? ` for ${harness}` : ''}. Use one of: ${listed.join(', ')}.`,
  );
}

/** What irgatos_delegate starts on when the caller names no model, harness or effort. */
const DEFAULT_HARNESS = 'claude';
const DEFAULT_MODEL = 'claude:opus';
const DEFAULT_EFFORT = 'medium';

const modelProps = {
  model: {
    type: 'string',
    description:
      'Model from irgatos_projects: its id (claude:sonnet), short name (sonnet) or display ' +
      'name (Sonnet 5.5). The harness follows from the model when you leave it out. ' +
      `irgatos_delegate defaults to the latest Opus (${DEFAULT_MODEL}, currently Opus 5.5) ` +
      'when neither model nor harness is given.',
  },
  effort: {
    type: 'string',
    description:
      'Thinking effort for models that have it (e.g. low, medium, high, max). irgatos_projects ' +
      `lists each model's levels. irgatos_delegate defaults to "${DEFAULT_EFFORT}" on ${DEFAULT_MODEL}.`,
  },
};

// ---------------------------------------------------------------- tools --

export type Context = {
  instances: () => Instance[];
  client: (name?: string) => IrgatosClient;
  /** Remote machine names known to that instance (only the local app's). */
  hostNames: (name?: string) => HostNames;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Set when the client can be told a chat settled (a stdio channel). */
  watch?: (instance: string | undefined, sessionId: string) => void;
};

const sessionProps = {
  ...instanceProp,
  sessionId: { type: 'string', description: 'The chat id irgatos_delegate returned.' },
};

async function readSessionRaw(ctx: Context, args: JsonObject, limit = 30): Promise<WebSessionWire> {
  return ctx
    .client(instanceArg(args))
    .read<WebSessionWire>('session', { id: str(args, 'sessionId'), limit: String(limit) });
}

async function readSession(ctx: Context, args: JsonObject, limit = 30): Promise<McpSession> {
  const session = await readSessionRaw(ctx, args, limit);
  return shapeSession(session, ctx.hostNames(instanceArg(args)));
}

export const TOOLS: Tool[] = [
  {
    name: 'irgatos_instances',
    description:
      'List the Irgatos apps this server can reach (the local Mac plus any configured over ' +
      'Tailscale) and whether each answers. Start here when unsure which instance to use.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: READ_ONLY_ANNOTATIONS,
    run: async (_args, ctx) =>
      Promise.all(
        ctx.instances().map(async (instance) => {
          try {
            const overview = await ctx.client(instance.name).read<WebOverviewWire>('overview');
            const counts = Object.fromEntries(
              BUCKETS.map((bucket) => [bucket, overview[bucket]?.length ?? 0]),
            );
            return { name: instance.name, url: instance.url, reachable: true, chats: counts };
          } catch (error) {
            return { name: instance.name, url: instance.url, reachable: false, error: String((error as Error).message) };
          }
        }),
      ),
  },
  {
    name: 'irgatos_projects',
    description:
      'Projects you can delegate to, grouped by host ("local" or a connected remote machine ' +
      'id), with the default agent for each, plus every available harness and its models ' +
      '(id, name and thinking-effort levels). ' +
      'Use a project path from here as irgatos_delegate\'s "project".',
    inputSchema: { type: 'object', properties: { ...instanceProp }, additionalProperties: false },
    annotations: READ_ONLY_ANNOTATIONS,
    run: async (args, ctx) => {
      const client = ctx.client(instanceArg(args));
      const [projects, models] = await Promise.all([
        client.read<WebProjectsWire>('projects'),
        client.read<WebModelsWire>('models'),
      ]);
      const rows = projects.projects ?? [];
      const names = ctx.hostNames(instanceArg(args));
      const hosts: Record<string, JsonObject[]> = {};
      for (const project of rows) {
        const path = String(project.path ?? '');
        const host = path ? hostOf(path, names) : 'local';
        const choice = project.choice ?? {};
        (hosts[host] ??= []).push({
          project: path || '(free chat, no project)',
          label: project.label,
          defaultHarness: choice.harness,
          defaultModel: choice.model,
          ...(typeof project.autoReview === 'boolean' ? { autoReview: project.autoReview } : {}),
        });
      }
      return {
        hosts,
        defaultAccessMode: projects.mode,
        harnesses: (models.harnesses ?? []).map((entry) => ({
          harness: entry.harness,
          title: entry.title,
          models: (entry.models ?? []).map((model) => {
            const effort = model.effort;
            return {
              id: model.id,
              name: model.name,
              ...(effort ? { efforts: effort.options, defaultEffort: effort.default } : {}),
            };
          }),
        })),
      };
    },
  },
  {
    name: 'irgatos_delegate',
    description:
      'Hand a task to Irgatos: it starts a new agent chat in the given project (local or on a ' +
      'remote host) and returns its sessionId at once. The work runs inside Irgatos and shows ' +
      'in its Fleet. Follow it with irgatos_wait / irgatos_status. Write a self-contained prompt: ' +
      'the agent does not see your conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        ...instanceProp,
        prompt: { type: 'string', description: 'Complete, self-contained instructions.' },
        project: {
          type: 'string',
          description:
            'Project path from irgatos_projects (e.g. /Users/me/app or remote://host/home/me/app). ' +
            'Omit for a free chat with no project.',
        },
        title: { type: 'string', description: 'Optional short chat title.' },
        harness: { type: 'string', description: 'Agent harness id from irgatos_projects (e.g. claude, codex).' },
        ...modelProps,
        mode: {
          type: 'string',
          enum: ['supervised', 'auto-accept-edits', 'auto', 'full-access'],
          description:
            'Access mode. Default "auto". Supervised asks for approvals, which you answer with ' +
            'irgatos_respond.',
        },
        worktree: {
          type: 'string',
          description:
            'Where the agent works. Default "auto": a new git worktree from the current branch ' +
            '(the project checkout is left untouched, so parallel tasks never collide; a non-git ' +
            'project uses its folder). A branch name starts the worktree from that branch. ' +
            '"current" works directly in the project checkout. Clean up finished worktrees with ' +
            'irgatos_remove_worktree.',
        },
        plan: { type: 'boolean', description: 'Ask the agent to plan first instead of editing.' },
        ...filesProp,
        autoReview: {
          type: 'string',
          enum: ['inherit', 'on', 'off'],
          description:
            'Per-chat Auto Review override: "inherit" (use project default), "on", or "off".',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    annotations: WRITE_ANNOTATIONS,
    run: async (args, ctx) => {
      const client = ctx.client(instanceArg(args));
      const body: JsonObject = { text: str(args, 'prompt') };
      for (const key of ['harness', 'mode', 'worktree', 'effort', 'autoReview'] as const)
        if (str(args, key, false)) body[key] = args[key];
      body.mode ??= 'auto';
      const asked = str(args, 'model', false);
      const project = str(args, 'project', false);
      // A remote project runs what its own machine offers, not the local catalog.
      const catalog = asked || !body.harness
        ? await client
            .read<WebModelsWire>('models', project.startsWith(REMOTE_PREFIX) ? { cwd: project } : {})
            .catch((error: unknown) => {
              if (asked) throw error;
              return {} as WebModelsWire; // no catalog: start on the app's own default
            })
        : {};
      if (asked) Object.assign(body, pickModel(catalog, asked, str(args, 'harness', false) || undefined));
      const entry = catalog.harnesses
        ?.find((group) => group.harness === DEFAULT_HARNESS)
        ?.models?.find((model) => model.id === DEFAULT_MODEL);
      // Only a catalog that lists the default may get it; otherwise the app picks as before.
      if (!asked && !body.harness && entry) Object.assign(body, { harness: DEFAULT_HARNESS, model: DEFAULT_MODEL });
      if (!body.effort && body.model === DEFAULT_MODEL && entry?.effort?.options?.includes(DEFAULT_EFFORT))
        body.effort = DEFAULT_EFFORT;
      if (project) {
        body.cwd = project;
        body.worktree ??= 'auto';
      }
      if (args.plan === true) body.plan = true;
      const files = await uploadFiles(client, args.files);
      if (files.length) body.files = files;
      const { sessionId } = await client.write<WebNewChatResult>('newChat', body);
      const title = str(args, 'title', false);
      if (title) await client.write('renameChat', { id: sessionId, title }).catch(() => undefined);
      return {
        sessionId,
        instance: client.instance.name,
        host: project ? hostOf(project, ctx.hostNames(instanceArg(args))) : 'local',
      };
    },
  },
  {
    name: 'irgatos_worktrees',
    description:
      'The git worktrees of a project, local or on a remote host: the main checkout and each ' +
      'linked worktree with its branch. Local ones also say whether they have uncommitted ' +
      'changes or unpushed commits and which chats work in them.',
    inputSchema: {
      type: 'object',
      properties: {
        ...instanceProp,
        project: { type: 'string', description: 'Project path from irgatos_projects.' },
      },
      required: ['project'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
    run: async (args, ctx) => {
      const project = str(args, 'project');
      const listed = await ctx
        .client(instanceArg(args))
        .read<{ worktrees: unknown[] }>('worktrees', { cwd: project });
      return { host: hostOf(project, ctx.hostNames(instanceArg(args))), ...listed };
    },
  },
  {
    name: 'irgatos_remove_worktree',
    description:
      'Delete a linked git worktree of a project, local or remote; its branch is kept. Refused ' +
      'for the main checkout, a locked or detached worktree, and one a chat still works in ' +
      '(delete those chats first). Uncommitted or untracked changes need force, which discards ' +
      'them for good. Only delete worktrees you created or were asked to remove.',
    inputSchema: {
      type: 'object',
      properties: {
        ...instanceProp,
        project: { type: 'string', description: 'Project path from irgatos_projects.' },
        path: { type: 'string', description: 'Worktree path from irgatos_worktrees.' },
        force: {
          type: 'boolean',
          description: 'Also delete uncommitted and untracked changes in it. Default false.',
        },
      },
      required: ['project', 'path'],
      additionalProperties: false,
    },
    annotations: DESTRUCTIVE_ANNOTATIONS,
    run: async (args, ctx) =>
      ctx.client(instanceArg(args)).write('removeWorktree', {
        cwd: str(args, 'project'),
        path: str(args, 'path'),
        force: args.force === true,
      }),
  },
  {
    name: 'irgatos_overview',
    description:
      'Every chat Irgatos is tracking, by state: needsYou (blocked on an approval or question), ' +
      'running, review (finished, unread), interrupted, idle. Filter by host to watch one machine.',
    inputSchema: {
      type: 'object',
      properties: {
        ...instanceProp,
        host: { type: 'string', description: 'Only chats on this host ("local" or a remote machine name).' },
        includeIdle: { type: 'boolean', description: 'List idle chats too (otherwise only their count).' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
    run: async (args, ctx) =>
      shapeOverview(
        await ctx.client(instanceArg(args)).read<WebOverviewWire>('overview'),
        str(args, 'host', false) || undefined,
        args.includeIdle === true,
        ctx.hostNames(instanceArg(args)),
      ),
  },
  {
    name: 'irgatos_irgats',
    description:
      'The Irgats (named long-lived agents such as Infra, LocalAI, Asistan) with their main chat ' +
      'and topic chats, each with its title and state. Call this before talking to an Irgat, to ' +
      'find the chat that matches your topic.',
    inputSchema: {
      type: 'object',
      properties: {
        ...instanceProp,
        irgat: { type: 'string', description: 'Only this Irgat: its id or (part of) its name.' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
    run: async (args, ctx) => {
      const listed = await ctx.client(instanceArg(args)).read<WebIrgatsWire>('irgats');
      const asked = str(args, 'irgat', false);
      const irgats = asked ? matchIrgats(listed.irgats ?? [], asked) : (listed.irgats ?? []);
      return { enabled: listed.enabled !== false, irgats: irgats.map(shapeIrgat) };
    },
  },
  {
    name: 'irgatos_irgat_open',
    description:
      'Open an Irgat chat so you can continue it with irgatos_send / irgatos_status: its main ' +
      'chat, or one of its topic chats from irgatos_irgats. Loads chats that are not open yet.',
    inputSchema: {
      type: 'object',
      properties: {
        ...instanceProp,
        ...irgatProp,
        sessionId: {
          type: 'string',
          description: 'A main or topic chat id from irgatos_irgats. Omit for the main chat.',
        },
      },
      required: ['irgat'],
      additionalProperties: false,
    },
    annotations: IDEMPOTENT_WRITE_ANNOTATIONS,
    run: async (args, ctx) => {
      const client = ctx.client(instanceArg(args));
      const irgat = await resolveIrgat(client, str(args, 'irgat'));
      const chat = str(args, 'sessionId', false);
      const { sessionId } = await client.write<WebNewChatResult>('irgatOpen', {
        irgatId: irgat.id,
        ...(chat ? { sessionId: chat } : {}),
      });
      return { sessionId, irgatId: irgat.id, irgatName: irgat.name };
    },
  },
  {
    name: 'irgatos_irgat_new_chat',
    description:
      'Start a new topic chat with an Irgat, titled by its topic, and optionally send its first ' +
      'message. Use it when no chat from irgatos_irgats fits your topic. Follow it with ' +
      'irgatos_wait.',
    inputSchema: {
      type: 'object',
      properties: {
        ...instanceProp,
        ...irgatProp,
        title: { type: 'string', description: 'Short topic title for the chat (max 120 characters).' },
        prompt: { type: 'string', description: 'First message, sent right away. Omit to only create it.' },
        ...modelProps,
      },
      required: ['irgat'],
      additionalProperties: false,
    },
    annotations: WRITE_ANNOTATIONS,
    run: async (args, ctx) => {
      const client = ctx.client(instanceArg(args));
      const irgat = await resolveIrgat(client, str(args, 'irgat'));
      const asked = str(args, 'title', false);
      const created = await client.write<WebIrgatNewChatResult>('irgatNewChat', {
        irgatId: irgat.id,
        ...(asked ? { title: asked } : {}),
      });
      const id = created.sessionId;
      // Builds before 2.14 ignore the title and do not echo one back.
      if (asked && created.title === undefined)
        await client.write('renameChat', { id, title: asked }).catch(() => undefined);
      const model = str(args, 'model', false);
      const effort = str(args, 'effort', false);
      if (model)
        await client.write('setModel', {
          id,
          ...pickModel(await client.read<WebModelsWire>('models'), model),
          ...(effort ? { effort } : {}),
        });
      else if (effort) await client.write('setEffort', { id, value: effort });
      const prompt = str(args, 'prompt', false);
      if (prompt) await client.write('send', { id, text: prompt });
      return {
        sessionId: id,
        irgatId: irgat.id,
        irgatName: irgat.name,
        title: created.title ?? asked,
        sent: !!prompt,
      };
    },
  },
  {
    name: 'irgatos_status',
    description:
      'One chat: state (running / needsInput / idle), what it is doing now, pending approvals or ' +
      'questions, Auto Review config & live verdict/findings (including reviewerSessionId), its ' +
      'last reply and the recent transcript.',
    inputSchema: {
      type: 'object',
      properties: {
        ...sessionProps,
        limit: { type: 'number', description: 'How many recent messages to include (1-200, default 30).' },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
    run: async (args, ctx) => {
      const limit = Math.min(200, Math.max(1, Math.floor(Number(args.limit) || 30)));
      return readSession(ctx, args, limit);
    },
  },
  {
    name: 'irgatos_wait',
    description:
      'Block until a chat stops running or needs input (approval, question, secret or deploy card), ' +
      `or until the timeout (max ${WAIT_MAX_SECONDS}s). Give sessionIds instead of sessionId to wait ` +
      'for several chats at once: it returns as soon as any of them settles (pass only chats still ' +
      'running), with that chat\'s status and the state of the others. By default also waits while ' +
      'per-chat Auto Review is reviewing or bouncing a patch round (waitForAutoReview:false returns ' +
      'as soon as the chat turn itself finishes). Returns only the latest messages. Call again while ' +
      'state is still "running".',
    inputSchema: {
      type: 'object',
      properties: {
        ...sessionProps,
        sessionIds: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 20,
          description: 'Several chat ids: wait until any one of them settles.',
        },
        timeoutSeconds: { type: 'number', description: `0-${WAIT_MAX_SECONDS}, default 40.` },
        waitForAutoReview: {
          type: 'boolean',
          description:
            'Wait while Auto Review is actively reviewing or patching this chat. Default true.',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
    run: async (args, ctx) => {
      const seconds = Math.min(WAIT_MAX_SECONDS, Math.max(0, Number(args.timeoutSeconds ?? 40) || 0));
      const waitForAutoReview = args.waitForAutoReview !== false;
      const deadline = ctx.now() + seconds * 1000;
      const listed = Array.isArray(args.sessionIds)
        ? args.sessionIds.filter((id): id is string => typeof id === 'string' && !!id.trim())
        : [];
      const ids = [...new Set(listed.length ? listed : [str(args, 'sessionId')])];
      if (ids.length > 20) throw new Error('Wait for at most 20 chats at once.');
      const client = ctx.client(instanceArg(args));
      // Woken by the app's change stream once it is open, polled until then
      // and without it. The first read never waits for the stream.
      const abort = new AbortController();
      const live: { stream: ChangeStream | null } = { stream: null };
      if (seconds > 0) void client.events(abort.signal).then((opened) => void (live.stream = opened));
      // A chat just delegated may not be busy yet; give it a moment to start.
      const seenRunning = new Set<string>();
      const startedAt = ctx.now();
      const names = ctx.hostNames(instanceArg(args));
      try {
        for (;;) {
          for (const id of ids) live.stream?.clear(id);
          const readAt = ctx.now();
          const read = await Promise.all(
            ids.map(async (id) => {
              const raw = await client.read<WebSessionWire>('session', { id, limit: '8' });
              const status = shapeSession(raw, names);
              const state: McpSession['state'] =
                !waitForAutoReview && !raw.busy && status.state === 'running' ? 'idle' : status.state;
              if (state === 'running') seenRunning.add(id);
              const settled =
                state === 'needsInput' ||
                (state === 'idle' && (seenRunning.has(id) || ctx.now() - startedAt > START_GRACE_MS));
              return { id, status: { ...status, state }, settled };
            }),
          );
          const done = read.find((entry) => entry.settled);
          const brief = (entry: (typeof read)[number]) => ({
            sessionId: entry.id,
            title: entry.status.title,
            state: entry.status.state,
            ...(entry.status.doing ? { doing: entry.status.doing } : {}),
          });
          if (done || ctx.now() >= deadline) {
            if (ids.length === 1) return { ...read[0].status, timedOut: !done };
            if (!done) return { timedOut: true, sessions: read.map(brief) };
            const others = read.filter((entry) => entry !== done).map(brief);
            return { ...done.status, timedOut: false, others };
          }
          const left = Math.max(0, deadline - ctx.now());
          // A stream that opened during the read kept every note since.
          const stream = live.stream;
          if (!stream || stream.closed) {
            await ctx.sleep(Math.min(POLL_MS, left));
            continue;
          }
          // Still in its grace: look again when it ends, if no note comes first.
          const grace = ids.every((id) => seenRunning.has(id))
            ? Infinity
            : startedAt + START_GRACE_MS + 1 - ctx.now();
          await stream.wait(ids, ctx.sleep(Math.max(0, Math.min(STREAM_RECHECK_MS, left, grace))));
          const gap = readAt + STREAM_READ_GAP_MS - ctx.now();
          if (gap > 0) await ctx.sleep(Math.min(gap, Math.max(0, deadline - ctx.now())));
        }
      } finally {
        abort.abort();
      }
    },
  },
  {
    name: 'irgatos_auto_review',
    description:
      'Inspect Auto Review and Code Pipeline state: global reviewer settings (enabled, reviewer ' +
      'harness/model, targetScore, maxPatchRounds), per-project defaults, every chat with active ' +
      'or recent Auto Review (state, round, score, summary, findings, reviewerSessionId), and ' +
      'recent Code Pipeline runs. Filter by sessionId or project.',
    inputSchema: {
      type: 'object',
      properties: {
        ...instanceProp,
        sessionId: { type: 'string', description: 'Optional chat id to inspect.' },
        project: { type: 'string', description: 'Optional project path to filter by.' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
    run: async (args, ctx) => {
      const params: Record<string, string> = {};
      const sessionId = str(args, 'sessionId', false);
      const project = str(args, 'project', false);
      if (sessionId) params.id = sessionId;
      if (project) params.cwd = project;
      const data = await ctx
        .client(instanceArg(args))
        .read<WebAutoReviewOverviewWire>('autoReview', params);
      const names = ctx.hostNames(instanceArg(args));
      return {
        ...data,
        ...(Array.isArray(data.projects)
          ? {
              projects: data.projects.map((entry) => ({
                ...entry,
                host: hostOf(entry.path, names),
              })),
            }
          : {}),
        ...(Array.isArray(data.sessions)
          ? {
              sessions: data.sessions.map((entry) => ({
                ...entry,
                host: hostOf(entry.project ?? '', names),
              })),
            }
          : {}),
        ...(Array.isArray(data.pipelines)
          ? {
              pipelines: data.pipelines.map((entry) => ({
                ...entry,
                host: hostOf(entry.projectCwd ?? '', names),
              })),
            }
          : {}),
      };
    },
  },
  {
    name: 'irgatos_set_auto_review',
    description:
      'Configure or control Auto Review: set per-chat mode ("inherit", "on", "off") with ' +
      'sessionId + mode; stop or clear an active review with sessionId + action ("stop" | ' +
      '"clear"); or toggle a project default with project + enabled.',
    inputSchema: {
      type: 'object',
      properties: {
        ...instanceProp,
        sessionId: { type: 'string', description: 'Chat id for per-chat mode or stop/clear.' },
        mode: {
          type: 'string',
          enum: ['inherit', 'on', 'off'],
          description: 'Per-chat Auto Review override.',
        },
        action: {
          type: 'string',
          enum: ['stop', 'clear'],
          description: 'Stop an active Auto Review or clear its status banner on sessionId.',
        },
        project: {
          type: 'string',
          description: 'Project path from irgatos_projects (used with enabled).',
        },
        enabled: {
          type: 'boolean',
          description: 'Turn Auto Review on or off by default for project.',
        },
      },
      additionalProperties: false,
    },
    annotations: IDEMPOTENT_WRITE_ANNOTATIONS,
    run: async (args, ctx) => {
      const client = ctx.client(instanceArg(args));
      const project = str(args, 'project', false);
      if (project && typeof args.enabled === 'boolean') {
        return client.write('setAutoReview', { cwd: project, enabled: args.enabled });
      }
      const id = str(args, 'sessionId');
      const action = str(args, 'action', false);
      if (action) return client.write('setAutoReview', { id, action });
      const mode = str(args, 'mode', false);
      if (!mode) {
        throw new Error(
          'Pass sessionId with mode ("inherit"|"on"|"off") or action ("stop"|"clear"), or project with enabled.',
        );
      }
      return client.write('setAutoReview', { id, mode });
    },
  },
  {
    name: 'irgatos_send',
    description:
      'Send a follow-up message to a chat (corrections, next step). Queued if it is still running.',
    inputSchema: {
      type: 'object',
      properties: {
        ...sessionProps,
        text: { type: 'string' },
        plan: { type: 'boolean', description: 'Ask for a plan instead of edits.' },
        ...filesProp,
      },
      required: ['sessionId', 'text'],
      additionalProperties: false,
    },
    annotations: WRITE_ANNOTATIONS,
    run: async (args, ctx) => {
      const client = ctx.client(instanceArg(args));
      const files = await uploadFiles(client, args.files);
      return client.write('send', {
        id: str(args, 'sessionId'),
        text: str(args, 'text'),
        ...(args.plan === true ? { plan: true } : {}),
        ...(files.length ? { files } : {}),
      });
    },
  },
  {
    name: 'irgatos_respond',
    description:
      'Answer an approval a chat is blocked on (waitingOn kind "approval"). allowAll also switches ' +
      'the chat to full access so it stops asking.',
    inputSchema: {
      type: 'object',
      properties: {
        ...sessionProps,
        requestId: { type: 'number' },
        decision: { type: 'string', enum: ['allow', 'deny', 'allowAll'] },
      },
      required: ['sessionId', 'requestId', 'decision'],
      additionalProperties: false,
    },
    annotations: WRITE_ANNOTATIONS,
    run: async (args, ctx) =>
      ctx.client(instanceArg(args)).write('approval', {
        id: str(args, 'sessionId'),
        requestId: args.requestId,
        decision: str(args, 'decision'),
      }),
  },
  {
    name: 'irgatos_answer',
    description:
      'Answer a question a chat asked (waitingOn kind "question"). answers maps each question key ' +
      '(q1, q2…) to the chosen option keys (["2"]); option labels also work. custom maps a ' +
      'question key to free text when allowsFreeText. Or skip:true to skip the question.',
    inputSchema: {
      type: 'object',
      properties: {
        ...sessionProps,
        requestId: { type: 'number' },
        answers: {
          type: 'object',
          description: 'e.g. {"q1":["2"]}',
          additionalProperties: { type: 'array', items: { type: 'string' } },
        },
        custom: { type: 'object', description: 'e.g. {"q1":"free text"}', additionalProperties: { type: 'string' } },
        skip: { type: 'boolean' },
      },
      required: ['sessionId', 'requestId'],
      additionalProperties: false,
    },
    annotations: WRITE_ANNOTATIONS,
    run: async (args, ctx) => {
      const client = ctx.client(instanceArg(args));
      const id = str(args, 'sessionId');
      if (args.skip === true) return client.write('answer', { id, requestId: args.requestId, skip: true });
      const session = await client.read<WebSessionWire>('session', { id, limit: '1' });
      const request = (session.requests ?? []).find(
        (entry) => entry.kind === 'question' && entry.requestId === Number(args.requestId),
      );
      if (!request) throw new Error('That question is no longer open. Check irgatos_status.');
      const questions = request.prompt?.questions ?? [];
      const resolved = resolveAnswers(
        questions,
        (args.answers ?? {}) as JsonObject,
        (args.custom ?? {}) as JsonObject,
      );
      return client.write('answer', { id, requestId: Number(args.requestId), ...resolved });
    },
  },
  {
    name: 'irgatos_stop',
    description: 'Stop a running chat. Its history and checkout stay; irgatos_send continues it.',
    inputSchema: {
      type: 'object',
      properties: { ...sessionProps },
      required: ['sessionId'],
      additionalProperties: false,
    },
    annotations: IDEMPOTENT_WRITE_ANNOTATIONS,
    run: async (args, ctx) => ctx.client(instanceArg(args)).write('stop', { id: str(args, 'sessionId') }),
  },
  {
    name: 'irgatos_set_model',
    description:
      'Change the model and/or thinking effort of an existing chat. It applies from the next ' +
      'message (irgatos_send); a turn already running finishes on its current model. A model ' +
      'of another harness switches the chat the way the app\'s model picker does.',
    inputSchema: {
      type: 'object',
      properties: {
        ...sessionProps,
        harness: { type: 'string', description: 'Harness id, only to tell apart models with the same name.' },
        ...modelProps,
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
    annotations: IDEMPOTENT_WRITE_ANNOTATIONS,
    run: async (args, ctx) => {
      const client = ctx.client(instanceArg(args));
      const id = str(args, 'sessionId');
      const asked = str(args, 'model', false);
      const effort = str(args, 'effort', false);
      if (!asked && !effort) throw new Error('Give a model, an effort, or both.');
      if (!asked) return client.write('setEffort', { id, value: effort });
      // A chat on another machine picks from that machine's catalog, within its provider.
      const session = await client.read<WebSessionWire>('session', { id, limit: '1' });
      const cwd = typeof session.cwd === 'string' ? session.cwd : '';
      const remote = cwd.startsWith(REMOTE_PREFIX);
      const harness =
        str(args, 'harness', false) || (remote && typeof session.harness === 'string' ? session.harness : undefined);
      const picked = pickModel(await client.read<WebModelsWire>('models', remote ? { cwd } : {}), asked, harness);
      return client.write('setModel', { id, ...picked, ...(effort ? { effort } : {}) });
    },
  },
  {
    name: 'irgatos_delete',
    description:
      'Permanently delete a chat you no longer need, stopping it first. On a remote host its ' +
      'conversation is deleted there too. Cannot be undone; only delete chats you started or were ' +
      'asked to remove.',
    inputSchema: {
      type: 'object',
      properties: { ...sessionProps },
      required: ['sessionId'],
      additionalProperties: false,
    },
    annotations: DESTRUCTIVE_ANNOTATIONS,
    run: async (args, ctx) =>
      ctx.client(instanceArg(args)).write('deleteChat', { id: str(args, 'sessionId') }),
  },
  ...WORK_TOOLS,
  ...IRGAT_MANAGEMENT_TOOLS,
  ...WORKSPACE_TOOLS,
  ...OPERATIONS_TOOLS,
];

// -------------------------------------------------------------- JSON-RPC --

export function createContext(fetchImpl: Fetch = fetch): Context {
  const clients = new Map<string, IrgatosClient>();
  const find = (name = 'local') => loadInstances().find((entry) => entry.name === name);
  return {
    instances: () => loadInstances(),
    hostNames: (name) => {
      const tokenFile = find(name)?.tokenFile;
      return tokenFile ? readHostNames(dirname(tokenFile), (path) => readFileSync(path, 'utf8')) : {};
    },
    client: (name = 'local') => {
      const instance = find(name);
      if (!instance) throw new Error(`Unknown Irgatos instance "${name}". See irgatos_instances.`);
      const key = JSON.stringify(instance);
      let client = clients.get(key);
      if (!client) clients.set(key, (client = new IrgatosClient(instance, fetchImpl)));
      return client;
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  };
}

const INSTRUCTIONS =
  'Irgatos runs coding agents (Claude Code, Antigravity, Mistral Vibe, …) and autonomous Irgats on ' +
  'this Mac and connected remote hosts. Delegate with irgatos_projects -> irgatos_delegate (unless ' +
  `you name a model or harness it starts on the latest Opus, ${DEFAULT_MODEL} (currently Opus 5.5), at ` +
  `${DEFAULT_EFFORT} effort when that machine offers it), then ` +
  'loop irgatos_wait until state is idle or needsInput (irgatos_wait also waits through active Auto ' +
  'Review rounds by default, and takes sessionIds to wait for several parallel chats at once); ' +
  'unblock what waitingOn lists with irgatos_respond / irgatos_answer / irgatos_deploy / ' +
  'irgatos_chat_permissions (a secretRequest only the user can fill), steer with irgatos_send ' +
  '(files attach to it and to irgatos_delegate). Judge finished code with irgatos_changes; keep it ' +
  'by telling the chat to commit, merge or open a PR, or drop it with irgatos_remove_worktree. ' +
  'A <channel source="irgatos"> event means a chat you started or wrote to finished or needs input: ' +
  'read it with irgatos_status; it needs no reply. irgatos_project_manage adds new projects; ' +
  'irgatos_irgat_habits schedules recurring work. ' +
  'irgatos_overview shows live runs, and irgatos_auto_review / irgatos_set_auto_review control Auto ' +
  'Review & Code Pipeline. For named Irgats (e.g. Infra, LocalAI, Asistan), call irgatos_irgats ' +
  'first to see main and topic chats, then irgatos_irgat_open or irgatos_irgat_new_chat; manage ' +
  'their profiles/files, habits, tasks, chat history, and permissions with irgatos_irgat_manage, ' +
  'irgatos_irgat_habits, irgatos_irgat_tasks, irgatos_chat_manage, and irgatos_chat_permissions. ' +
  'Manage workspace surfaces with irgatos_board, irgatos_notes, irgatos_ideas, irgatos_feed, and ' +
  'irgatos_artifacts, and operations/group rooms with irgatos_mail, irgatos_inbox, ' +
  'irgatos_automations, irgatos_goals, irgatos_system, irgatos_groups, and irgatos_group_delete.';

/** Tools after which a chat works on its own, and so may settle later. */
const WATCHED_TOOLS = new Set([
  'irgatos_delegate',
  'irgatos_send',
  'irgatos_respond',
  'irgatos_answer',
  'irgatos_irgat_new_chat',
  'irgatos_deploy',
  'irgatos_chat_permissions',
]);

function watchedChat(tool: string, args: JsonObject, result: unknown): string | undefined {
  if (!WATCHED_TOOLS.has(tool)) return undefined;
  const out = isJsonObject(result) ? result : {};
  if (tool === 'irgatos_irgat_new_chat' && out.sent !== true) return undefined;
  // A mode change starts nothing; an answered secret card lets the chat go on.
  if (tool === 'irgatos_chat_permissions' && args.action !== 'secret_approval') return undefined;
  const id = typeof args.sessionId === 'string' && args.sessionId ? args.sessionId : out.sessionId;
  return typeof id === 'string' && id ? id : undefined;
}

/** Handles one JSON-RPC message; returns the response, or null for notifications. */
export async function handleMessage(message: JsonRpcRequest, ctx: Context): Promise<JsonRpcResponse | null> {
  const { id, method, params = {} } = message;
  const isNotification = id === undefined || id === null;
  const reply = (result: unknown): JsonRpcResponse => ({ jsonrpc: '2.0', id, result });
  const fail = (code: number, text: string): JsonRpcResponse => ({
    jsonrpc: '2.0',
    id,
    error: { code, message: text },
  });

  switch (method) {
    case 'initialize': {
      const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: {
          tools: { listChanged: false },
          ...(ctx.watch ? { experimental: { 'claude/channel': {} } } : {}),
        },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({
        tools: TOOLS.map(({ name, description, inputSchema, annotations }) => ({
          name,
          description,
          inputSchema,
          ...(annotations ? { annotations } : {}),
        })),
      });
    case 'tools/call': {
      const tool = TOOLS.find((entry) => entry.name === params.name);
      if (!tool) return fail(JSON_RPC_ERRORS.invalidParams, `Unknown tool: ${String(params.name)}`);
      try {
        const args = (params.arguments ?? {}) as JsonObject;
        const result = await tool.run(args, ctx);
        const started = watchedChat(tool.name, args, result);
        if (started) ctx.watch?.(instanceArg(args), started);
        return reply({ content: [{ type: 'text', text: JSON.stringify(result, null, 1) }] });
      } catch (error) {
        return reply({
          content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        });
      }
    }
    default:
      if (isNotification) return null;
      return fail(JSON_RPC_ERRORS.methodNotFound, `Method not found: ${method}`);
  }
}

/** Serves stdio; the returned `notify` sends the client a notification. */
export function serve(ctx = createContext()): { notify: (method: string, params: JsonObject) => void } {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const write = (value: JsonRpcResponse | JsonObject) => process.stdout.write(`${JSON.stringify(value)}\n`);
  lines.on('line', (line) => {
    if (!line.trim()) return;
    let decoded: unknown;
    try {
      decoded = JSON.parse(line);
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: JSON_RPC_ERRORS.parse, message: 'Parse error' } });
      return;
    }
    const message = readJsonRpcRequest(decoded);
    if (!message) {
      // Without an id it reads as a notification, which gets no answer.
      const id = jsonRpcIdOf(decoded);
      if (id !== null)
        write({ jsonrpc: '2.0', id, error: { code: JSON_RPC_ERRORS.invalidRequest, message: 'Invalid Request' } });
      return;
    }
    void handleMessage(message, ctx).then(
      (response) => response && write(response),
      (error) =>
        write({
          jsonrpc: '2.0',
          id: message.id ?? null,
          error: { code: JSON_RPC_ERRORS.internal, message: String(error) },
        }),
    );
  });
  lines.on('close', () => process.exit(0));
  return { notify: (method, params) => write({ jsonrpc: '2.0', method, params }) };
}
