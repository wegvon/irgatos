import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { hostname, homedir } from "node:os";
import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { promisify } from "node:util";
import {
  HOST_PROTOCOL_VERSION,
  readHostRpcRequest,
  type HostRpcResponse,
} from "../src/contracts/hostRpc";
import {
  REMOTE_PROVIDERS,
  type HostModelCatalog,
  type RemoteProvider,
} from "../src/features/connections/model/protocol";
import { HostEngine, type HostLiveEvent } from "./engine";
import { writeAttachmentChunk, readAttachmentChunk } from "./attachments";
import type { LinkedWorkItem } from "../src/features/sessions/model/session";
import type { SessionMetadataPatch } from "./store";
import { parseGithubWorkItemUrl } from "../src/features/sessions/model/sessionWorkItem";
import { SyncTransfers } from "./sync-transfer";
import { browseHostDirectories } from "./browse";
import { copyGitProject, ProjectCopies } from "./project-copy";
import { gitSync } from "./project-sync";
import { DeployBridge } from "./deploy-bridge";
import { BrowserBridge } from "./browser-bridge";
import {
  createHostBranch,
  hostBranches,
  switchHostBranch,
} from "./git-branches";
import {
  createHostWorktree,
  hostWorktrees,
  removeHostWorktree,
  resolveHostWorktreeAsync,
} from "./git-worktrees";
import {
  createHostPath,
  hostFileDiff,
  hostGitAction,
  hostGitIndex,
  indexHostFiles,
  listHostFiles,
  readHostFile,
  searchHostContent,
  searchHostFiles,
  writeHostFile,
} from "./workspace";
import { WorkspaceCommands } from "./workspace-commands";
import { readClaudeUsage } from "./usage";
import { codeGraphRpc, type HostCodeGraph } from "./code-graph";
import { discoverCodexModels } from "../src/integrations/harness/providers/codex/codexCatalog";
import { discoverClaudeModels } from "../src/integrations/harness/providers/claude/claudeCatalog";
import { discoverCursorModels } from "../src/integrations/harness/providers/cursor/cursorCatalog";
import { discoverGrokModels } from "../src/integrations/harness/providers/grok/grokCatalog";
import { discoverOpenCodeModels } from "../src/integrations/harness/providers/opencode/opencodeCatalog";
import { discoverPiModels, discoverOmpModels } from "../src/integrations/harness/providers/pi/piCatalog";
import { discoverFxModels } from "../src/integrations/harness/providers/fx/fxCatalog";
import { discoverHermesModels } from "../src/integrations/harness/providers/hermes/hermesCatalog";
import { discoverVibeModels } from "../src/integrations/harness/providers/vibe/vibeCatalog";
import { discoverAntigravityModels } from "../src/integrations/harness/providers/antigravity/antigravityCatalog";
import { discoverDevinModels } from "../src/integrations/harness/providers/devin/devinCatalog";
import { setHarnessModels, type AgentModel } from "../src/features/sessions/model/models";
import {
  resolveAntigravityBinary,
  resolveClaudeBinary,
  resolveCodexBinary,
  resolveCursorBinary,
  resolveDevinBinary,
  resolveFxBinary,
  resolveGrokBinary,
  resolveHermesBinary,
  resolveOmpBinary,
  resolveOpenCodeBinary,
  resolvePiBinary,
  resolveVibeBinary,
} from "../src/integrations/harness/core/child";

const exec = promisify(execFile);
/**
 * `sessions.list` runs on every sidebar refresh and used to fork one
 * `git symbolic-ref` per distinct worktree each time. A short cache collapses a
 * burst of refreshes into one fork per directory while still noticing a
 * checkout within a few seconds. Non-repositories cache the empty answer too.
 */
const BRANCH_MAX_AGE_MS = 3_000;
const branchCache = new Map<string, { branch: string; at: number }>();
const branchInFlight = new Map<string, Promise<string>>();
const branchOf = (cwd: string): Promise<string> => {
  const cached = branchCache.get(cwd);
  if (cached && Date.now() - cached.at < BRANCH_MAX_AGE_MS)
    return Promise.resolve(cached.branch);
  const pending = branchInFlight.get(cwd);
  if (pending) return pending;
  const run = exec("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], {
    cwd,
    timeout: 2_000,
  })
    .then(({ stdout }) => stdout.trim())
    .catch(() => "")
    .then((branch) => {
      branchCache.set(cwd, { branch, at: Date.now() });
      return branch;
    })
    .finally(() => branchInFlight.delete(cwd));
  branchInFlight.set(cwd, run);
  return run;
};
// Providers also add models server-side, without a CLI update.
const CATALOG_MAX_AGE_MS = 5 * 60_000;
const resolveBinary: Record<RemoteProvider, () => Promise<{ path: string }>> = {
  codex: () => resolveCodexBinary(),
  claude: () => resolveClaudeBinary(),
  cursor: () => resolveCursorBinary(),
  grok: () => resolveGrokBinary(),
  opencode: () => resolveOpenCodeBinary(),
  pi: () => resolvePiBinary(),
  omp: () => resolveOmpBinary(),
  fx: () => resolveFxBinary(),
  hermes: () => resolveHermesBinary(),
  antigravity: () => resolveAntigravityBinary(),
  devin: () => resolveDevinBinary(),
  vibe: () => resolveVibeBinary(),
};
// A 1 MiB text file can expand to 6 MiB when JSON escapes control characters.
// Existing files.write sends both the original and replacement contents.
const MAX_BODY = 16 * 1024 * 1024;
const discoverModels: Record<RemoteProvider, (cwd: string) => Promise<AgentModel[]>> = {
  codex: discoverCodexModels,
  claude: discoverClaudeModels,
  cursor: discoverCursorModels,
  grok: discoverGrokModels,
  opencode: discoverOpenCodeModels,
  pi: discoverPiModels,
  omp: discoverOmpModels,
  fx: discoverFxModels,
  hermes: discoverHermesModels,
  antigravity: discoverAntigravityModels,
  devin: discoverDevinModels,
  vibe: discoverVibeModels,
};

async function body(
  request: IncomingMessage,
): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error("Request is too large");
    chunks.push(chunk);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid request");
  return value as Record<string, unknown>;
}

const EVENT_KEEPALIVE_MS = 15_000;
/** Larger changes are read through `sessions.sync`, which chunks them. */
const MAX_EVENT_BYTES = 1024 * 1024;
/** A client this far behind reading is told to resync instead of buffering. */
const MAX_PENDING_EVENT_BYTES = 4 * 1024 * 1024;

const bearer = (request: IncomingMessage) =>
  request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];

/**
 * `GET /events?afterRev=<n>&sessionId=<id>`: committed session changes as
 * server-sent events, for desktops that would otherwise poll `sessions.sync`.
 *
 * Every `session` event carries the session's revision as `rev` (and SSE
 * `id`) and a `sync` that applies on top of revision `rev - 1`. With a
 * `sessionId` and `afterRev`, the stream first catches the client up from the
 * event journal; a client outside that window, or one the host cannot keep up
 * with, receives `resync` and reads `sessions.sync` again. Without a
 * `sessionId`, every session's changes are sent live and an `afterRev` only
 * yields `resync`, because revisions are per session.
 */
function serveEvents(
  engine: HostEngine,
  request: IncomingMessage,
  response: ServerResponse,
  serialized: WeakMap<HostLiveEvent, string>,
  keepaliveMs: number,
  codeGraph?: HostCodeGraph,
  browser?: BrowserBridge,
): void {
  const deny = (status: number, error: string) =>
    response
      .writeHead(status, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      })
      .end(JSON.stringify({ error } satisfies HostRpcResponse));
  // As with `/rpc`: desktop native HTTP only, never a browser origin.
  if (request.headers.origin || request.method !== "GET")
    return void deny(403, "Unsupported request origin or route");
  const token = bearer(request);
  if (!token || !engine.store.authenticated(token))
    return void deny(401, "Device credential is invalid or revoked");
  const query = new URL(request.url ?? "", "http://host").searchParams;
  const environmentId = query.get("environmentId");
  if (environmentId !== null && environmentId !== engine.store.environmentId)
    return void deny(409, "Host identity changed; reconnect this machine explicitly");
  const cursor = query.get("afterRev");
  if (cursor !== null && !/^\d{1,15}$/.test(cursor))
    return void deny(400, "Invalid event cursor");
  const afterRev = cursor === null ? undefined : Number(cursor);
  const sessionId = query.get("sessionId") ?? undefined;
  if (
    sessionId !== undefined &&
    (!sessionId || sessionId.length > 128 || sessionId.includes("\0"))
  )
    return void deny(400, "Invalid session ID");
  let current: number | undefined;
  if (sessionId) {
    try {
      current = engine.store.session(sessionId).revision;
    } catch {
      return void deny(404, "Session not found on this machine");
    }
  }

  // Close-delimited rather than chunked: the desktop reads it with short read
  // timeouts, and a timeout between chunk headers could desynchronize it.
  response.removeHeader("Transfer-Encoding");
  response.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Accel-Buffering": "no",
    Connection: "close",
  });
  request.socket.setNoDelay(true);
  response.flushHeaders();

  /** The last revision this client holds, per session. */
  const known = new Map<string, number>();
  let behind = false;
  const write = (frame: string) => {
    if (!response.write(frame) && response.writableLength > MAX_PENDING_EVENT_BYTES)
      behind = true;
  };
  const resync = (reason: string, id = sessionId) => {
    if (id) known.delete(id);
    else known.clear();
    write(`event: resync\ndata: ${JSON.stringify({ sessionId: id, reason })}\n\n`);
  };
  const frame = (event: HostLiveEvent) => {
    let data = serialized.get(event);
    if (data === undefined) {
      data = JSON.stringify(event);
      serialized.set(event, data);
    }
    return data;
  };
  const deliver = (event: HostLiveEvent) => {
    if ((sessionId && event.sessionId !== sessionId) || behind) return;
    // A revoked device gets nothing more, not even until the next keepalive.
    if (!engine.store.authenticated(token)) return void response.end();
    if (event.type === "deleted") {
      known.delete(event.sessionId);
      write(`event: deleted\ndata: ${frame(event)}\n\n`);
      return;
    }
    const last = known.get(event.sessionId);
    if (last !== undefined && event.rev <= last) return;
    // A missed revision cannot be applied as a delta on what the client has.
    if (last !== undefined && event.sync.kind === "delta" && event.sync.base !== last)
      return resync("gap", event.sessionId);
    const data = frame(event);
    if (data.length > MAX_EVENT_BYTES) return resync("large", event.sessionId);
    known.set(event.sessionId, event.rev);
    write(`id: ${event.rev}\nevent: session\ndata: ${data}\n\n`);
  };
  // Subscribing and reading the catch-up happen in one turn of the event
  // loop, so no commit can fall between them.
  const unsubscribe = engine.subscribe(deliver);
  // Code graph builds and installs starting or ending, for every stream:
  // a desktop refreshes its code graph view (older ones just resync).
  const stopGraph = codeGraph?.subscribe((event) => {
    if (behind || !engine.store.authenticated(token)) return;
    write(`event: code-graph\ndata: ${JSON.stringify(event)}\n\n`);
  });
  // The Mac's Browser, for agents in this chat (session streams only).
  const stopBrowser =
    sessionId && browser
      ? browser.subscribe(sessionId, (request) => {
          if (behind || response.destroyed || !engine.store.authenticated(token)) return false;
          write(`event: browser\ndata: ${JSON.stringify(request)}\n\n`);
          return true;
        })
      : undefined;
  const onDrain = () => {
    if (!behind) return;
    behind = false;
    resync("overflow");
  };
  response.on("drain", onDrain);
  const keepalive = setInterval(() => {
    // A device revoked while streaming loses the stream with its credential.
    if (!engine.store.authenticated(token)) return void response.end();
    response.write(": keepalive\n\n");
  }, keepaliveMs);
  keepalive.unref?.();
  response.once("close", () => {
    clearInterval(keepalive);
    unsubscribe();
    stopGraph?.();
    stopBrowser?.();
    response.off("drain", onDrain);
  });

  if (afterRev !== undefined) {
    if (!sessionId) resync("cursor");
    else if (!engine.store.journalCovers(sessionId, afterRev)) resync("window");
    else if (afterRev < current!) {
      const value = engine.store.session(sessionId);
      deliver({
        type: "session",
        sessionId,
        projectId: value.projectId,
        rev: current!,
        sync: engine.store.sync(sessionId, afterRev),
      });
    } else known.set(sessionId, afterRev);
  }
  write(`event: ready\ndata: ${JSON.stringify({ sessionId, rev: current })}\n\n`);
}

/** Identifies each installed provider CLI. An update changes its real path or
 * modification time, which invalidates the catalog the old version reported. */
async function providerBinaries(providers: RemoteProvider[]): Promise<string> {
  const binaries = await Promise.all(
    providers.map(async (provider) => {
      try {
        const file = await realpath((await resolveBinary[provider]()).path);
        return `${file}:${(await stat(file)).mtimeMs}`;
      } catch {
        return "";
      }
    }),
  );
  return binaries.join("\n");
}

/** The provider CLIs installed on this host right now. */
export async function detectHostProviders(
  resolve: (provider: RemoteProvider) => Promise<unknown> = (provider) =>
    resolveBinary[provider](),
): Promise<RemoteProvider[]> {
  const found = await Promise.all(
    REMOTE_PROVIDERS.map((provider) =>
      resolve(provider).then(
        () => true,
        () => false,
      ),
    ),
  );
  return REMOTE_PROVIDERS.filter((_, index) => found[index]);
}

export function createHostServer(
  engine: HostEngine,
  initialProviders: RemoteProvider[],
  lifecycle?: (request: IncomingMessage, response: ServerResponse) => void,
  detectProviders: () => Promise<RemoteProvider[]> = detectHostProviders,
  options: { keepaliveMs?: number; codeGraph?: HostCodeGraph } = {},
) {
  const codeGraph = options.codeGraph;
  let providers = initialProviders;
  let refreshing: Promise<RemoteProvider[]> | undefined;
  // A CLI installed after the host started appears without a restart.
  const refreshProviders = () =>
    (refreshing ??= detectProviders()
      .then((found) => (providers = found))
      .finally(() => {
        refreshing = undefined;
      }));
  // Older clients validate this list against Codex and Claude only.
  const reported = (supported: unknown) =>
    providers.filter((provider) =>
      Array.isArray(supported)
        ? supported.includes(provider)
        : provider === "codex" || provider === "claude",
    );
  const catalogs = new Map<
    string,
    { binaries: string; probed: number; catalog: Promise<HostModelCatalog> }
  >();
  const transfers = new SyncTransfers();
  const projectCopies = new ProjectCopies();
  const deploys = new DeployBridge(engine);
  const browser = new BrowserBridge(engine.store);
  const openCopiedProject = (cwd: string) => engine.openProject(cwd);
  const serialized = new WeakMap<HostLiveEvent, string>();
  const workspace = new WorkspaceCommands(
    engine.store,
    (projectIds, action) => engine.withIdleProject(projectIds, action),
  );
  const models = async (projectId?: unknown) => {
    const cwd =
      typeof projectId === "string"
        ? engine.store.project(projectId).cwd
        : homedir();
    const binaries = await providerBinaries(providers);
    const cached = catalogs.get(cwd);
    let catalog =
      cached?.binaries === binaries &&
      Date.now() - cached.probed < CATALOG_MAX_AGE_MS
        ? cached.catalog
        : undefined;
    if (!catalog) {
      catalog = (async () => {
        const result: HostModelCatalog = { models: {}, errors: {} };
        await Promise.all(
          providers.map(async (provider) => {
            try {
              const discovered = await discoverModels[provider](cwd);
              result.models[provider] = discovered;
              if (discovered.length) setHarnessModels(provider, discovered);
            } catch (error) {
              result.errors[provider] =
                error instanceof Error ? error.message : String(error);
            }
          }),
        );
        return result;
      })().then(
        (result) => {
          if (
            Object.keys(result.errors).length &&
            catalogs.get(cwd)?.catalog === catalog
          )
            catalogs.delete(cwd);
          return result;
        },
        (error) => {
          if (catalogs.get(cwd)?.catalog === catalog) catalogs.delete(cwd);
          throw error;
        },
      );
      catalogs.set(cwd, { binaries, probed: Date.now(), catalog });
    }
    return catalog;
  };
  return createServer(
    { requestTimeout: 20_000, headersTimeout: 10_000, maxHeaderSize: 8192 },
    async (request, response) => {
      if (request.url === "/lifecycle" && lifecycle) {
        lifecycle(request, response);
        return;
      }
      // Agents on this host ask for a Mac deploy here (loopback + session token).
      if (request.url?.startsWith("/deploy/")) {
        await deploys.handle(request, response);
        return;
      }
      // Agents on this host use the Mac's Browser here (loopback + session token).
      if (request.url?.startsWith("/browser/")) {
        await browser.handle(request, response);
        return;
      }
      if (request.url?.split("?")[0] === "/events") {
        serveEvents(
          engine,
          request,
          response,
          serialized,
          options.keepaliveMs ?? EVENT_KEEPALIVE_MS,
          codeGraph,
          browser,
        );
        return;
      }
      response.setHeader("Content-Type", "application/json");
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("X-Content-Type-Options", "nosniff");
      try {
        // Desktop native HTTP supplies credentials. This endpoint intentionally
        // accepts no browser origin and provides no permissive CORS escape hatch.
        if (
          request.headers.origin ||
          request.method !== "POST" ||
          request.url !== "/rpc"
        ) {
          response
            .writeHead(403)
            .end(
              JSON.stringify({ error: "Unsupported request origin or route" }),
            );
          return;
        }
        const token = bearer(request);
        if (!token || !engine.store.authenticated(token)) {
          response.writeHead(401).end(
            JSON.stringify({
              error: "Device credential is invalid or revoked",
            }),
          );
          return;
        }
        const input = await body(request);
        // Reading a request body yields: a device may have been revoked since
        // the headers arrived. Reject it before dispatching any operation.
        if (!engine.store.authenticated(token)) {
          response.writeHead(401).end(JSON.stringify({
            error: "Device credential is invalid or revoked",
          }));
          return;
        }
        const { method, environmentId, params } = readHostRpcRequest(input);
        if (
          method !== "environment.describe" &&
          environmentId !== engine.store.environmentId
        )
          throw new Error(
            "Host identity changed; reconnect this machine explicitly",
          );
        let result: unknown;
        switch (method) {
          case "environment.describe":
            result = {
              protocolVersion: HOST_PROTOCOL_VERSION,
              environmentId: engine.store.environmentId,
              name: hostname(),
              platform: process.platform,
              providers: reported(params.supportedProviders),
              capabilities: [
                "sessions",
                "projects.browse",
                // `projects.copyGit` and `projects.copyArchive{Begin,Chunk,Finish}`.
                "projects.copy",
                // `projects.gitSync` (status / pull --ff-only / push, never forced).
                "projects.gitSync",
                // `deploy.instructions` / `deploy.resolve` and the agents' `/deploy/*` endpoint.
                "deploy.bridge",
                // `browser.instructions` / `browser.resolve`, `/browser/*` and `browser` events.
                "browser.bridge",
                "models.list",
                "providers.refresh",
                "approvals",
                "questions",
                // Answers keyed by full question text (Claude), up to 10,000 characters.
                "questions.longIds",
                "diff",
                "git.branches",
                "git.switch",
                "git.createBranch",
                "git.worktrees",
                "git.worktreeCreate",
                "git.worktreeCreate.busy",
                "git.worktreeRemove",
                "files.read",
                "files.list",
                "files.index",
                "workspace.run",
                "files.search",
                "files.searchContent",
                "files.create",
                "files.write",
                "codePipeline.workspace",
                "git.index",
                "git.fileDiff",
                "git.action",
                "attachments.upload",
                "attachments.read",
                "sessions.draft",
                "sessions.plan",
                // `commands.dispatch` types: steer, queue/unqueue, fork, editLastUserMessage.
                "sessions.steer",
                "sessions.queue",
                "sessions.fork",
                "sessions.editLast",
                // `sessions.list` with `query`, and folder/worktreeRemoved metadata.
                "sessions.search",
                "sessions.metadata",
                // `create.providerAccountId` for named Claude logins.
                "accounts.claude",
                "usage.claude",
                // Usage on a setup-token or ended login, read through Claude Code.
                "usage.claudeCode",
                // `GET /events`: live session changes as server-sent events.
                "events.sse",
                // `workspace.run` git_github_* commands: the GitHub Inbox on this machine.
                "github.inbox",
                // `codeGraph.*`: Graphify code graphs built on this machine.
                ...(codeGraph ? ["codeGraph"] : []),
              ],
            };
            break;
          case "projects.list":
            result = engine.store.projects();
            break;
          case "projects.browse":
            result = await browseHostDirectories(params.path);
            break;
          case "projects.open":
            result = await engine.openProject(String(params.cwd ?? ""));
            break;
          case "projects.copyGit":
            result = await copyGitProject(params, openCopiedProject);
            break;
          case "projects.copyArchiveBegin":
            result = await projectCopies.begin(params);
            break;
          case "projects.copyArchiveChunk":
            result = await projectCopies.chunk(params);
            break;
          case "projects.copyArchiveFinish":
            result = await projectCopies.finish(params, openCopiedProject);
            break;
          case "projects.gitSync": {
            const project = engine.store.project(String(params.projectId ?? ""));
            result = await gitSync(project.cwd, params.direction);
            break;
          }
          case "deploy.instructions":
            engine.store.session(String(params.sessionId ?? ""));
            result = {
              text: deploys.instructions(String(params.sessionId), request.socket.localPort ?? 0),
            };
            break;
          case "deploy.resolve":
            result = deploys.resolve(params);
            break;
          case "browser.instructions":
            engine.store.session(String(params.sessionId ?? ""));
            result = {
              text: browser.instructions(String(params.sessionId), request.socket.localPort ?? 0),
            };
            break;
          case "browser.resolve":
            result = await browser.resolve(params);
            break;
          case "models.list":
            result = await models(params.projectId);
            break;
          case "providers.refresh":
            await refreshProviders();
            result = { providers: reported(params.supportedProviders) };
            break;
          case "sessions.list": {
            const projectId = String(params.projectId ?? "");
            const project = engine.store.project(projectId);
            if (params.query !== undefined && (typeof params.query !== "string" || params.query.length > 1_000))
              throw new Error("Invalid search query");
            // A query searches titles, metadata and messages with SQLite FTS5.
            const summaries = typeof params.query === "string" && params.query.trim()
              ? engine.store.search(projectId, params.query)
              : engine.store.summaries(projectId);
            const paths = [...new Set(summaries.map((session) => session.cwd ?? project.cwd))];
            const branches = new Map(await Promise.all(paths.map(async (cwd) => {
              return [cwd, await branchOf(cwd)] as const;
            })));
            result = summaries.map((session) => ({
              ...session,
              repo: project.name,
              branch: branches.get(session.cwd ?? project.cwd) || undefined,
              worktreeCwd: session.cwd && session.cwd !== project.cwd
                ? session.cwd : undefined,
            }));
            break;
          }
          case "sessions.update": {
            const sessionId = String(params.sessionId ?? "");
            const current = engine.store.session(sessionId);
            if (current.projectId !== params.projectId)
              throw new Error("Session does not belong to this project");
            const patch: SessionMetadataPatch = {};
            if (params.title !== undefined) {
              if (typeof params.title !== "string") throw new Error("Invalid session title");
              patch.title = params.title;
            }
            if (params.archived !== undefined) {
              if (typeof params.archived !== "boolean") throw new Error("Invalid archive value");
              patch.archived = params.archived;
            }
            if (params.pinned !== undefined) {
              if (typeof params.pinned !== "boolean") throw new Error("Invalid pin value");
              patch.pinned = params.pinned;
            }
            if (params.folder !== undefined) {
              if (params.folder !== null && typeof params.folder !== "string") throw new Error("Invalid session folder");
              patch.folder = params.folder;
            }
            if (params.worktreeRemoved !== undefined) {
              if (typeof params.worktreeRemoved !== "boolean") throw new Error("Invalid worktree value");
              patch.worktreeRemoved = params.worktreeRemoved;
            }
            if (params.linkedWorkItem !== undefined) {
              const item = params.linkedWorkItem;
              const parsed = item && typeof item === "object" && !Array.isArray(item)
                ? parseGithubWorkItemUrl(String((item as LinkedWorkItem).url ?? ""))
                : null;
              if (item !== null && (
                typeof item !== "object" || Array.isArray(item) ||
                !parsed ||
                parsed.kind !== (item as LinkedWorkItem).kind ||
                parsed.repo !== (item as LinkedWorkItem).repo ||
                parsed.number !== (item as LinkedWorkItem).number ||
                parsed.url !== (item as LinkedWorkItem).url
              )) throw new Error("Invalid linked work item");
              patch.linkedWorkItem = item as LinkedWorkItem | null;
            }
            if (Object.keys(patch).length === 0) throw new Error("No session changes supplied");
            result = engine.updateSession(sessionId, patch);
            break;
          }
          case "sessions.delete": {
            const sessionId = String(params.sessionId ?? "");
            const current = engine.store.session(sessionId);
            if (current.projectId !== params.projectId)
              throw new Error("Session does not belong to this project");
            engine.deleteSession(sessionId);
            result = { deleted: true };
            break;
          }
          case "sessions.sync": {
            const sessionId = String(params.sessionId ?? "");
            result = transfers.respond(
              sessionId,
              engine.store.sync(
                sessionId,
                Number.isSafeInteger(params.revision)
                  ? Number(params.revision)
                  : undefined,
              ),
            );
            break;
          }
          case "sessions.syncChunk":
            result = transfers.chunk(
              String(params.sessionId ?? ""),
              String(params.transfer ?? ""),
              Number(params.offset),
            );
            break;
          case "sessions.get": {
            const value = engine.store.session(String(params.sessionId ?? ""));
            result = value.revision === params.revision ? null : value;
            break;
          }
          case "events.read": {
            if (!Number.isSafeInteger(params.after) || Number(params.after) < 0)
              throw new Error("Invalid event cursor");
            result = engine.store.events(
              String(params.sessionId ?? ""),
              Number(params.after),
            );
            break;
          }
          case "commands.dispatch":
            result = engine.command(params);
            break;
          case "attachments.upload":
            result = writeAttachmentChunk(engine.store, params);
            break;
          case "attachments.read":
            result = readAttachmentChunk(engine.store, params);
            break;
          case "devices.revokeSelf":
            // Only the caller's own credential. Sessions and other devices
            // are unaffected; the host keeps running.
            result = { revoked: engine.store.revokeToken(token) };
            break;
          case "git.diff": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            const diff = await exec(
              "git",
              [
                "-c",
                "core.pager=cat",
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "HEAD",
                "--",
              ],
              {
                cwd: await resolveHostWorktreeAsync(project.cwd, params.cwd),
                timeout: 10_000,
                maxBuffer: 2 * 1024 * 1024,
              },
            );
            result = diff.stdout;
            break;
          }
          case "git.branches": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            result = await hostBranches(
              await resolveHostWorktreeAsync(project.cwd, params.cwd),
            );
            break;
          }
          case "git.switch": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            const cwd = await resolveHostWorktreeAsync(project.cwd, params.cwd);
            result = await workspace.withIdleCheckout(
              cwd,
              () => switchHostBranch(cwd, params.branch, params.remote),
              project.id,
            );
            break;
          }
          case "git.createBranch": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            const cwd = await resolveHostWorktreeAsync(project.cwd, params.cwd);
            result = await workspace.withIdleCheckout(
              cwd,
              () => createHostBranch(cwd, params.branch),
              project.id,
            );
            break;
          }
          case "git.worktrees": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            result = await hostWorktrees(project.cwd);
            break;
          }
          case "git.worktreeCreate": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            const cwd = await resolveHostWorktreeAsync(project.cwd, params.cwd);
            // A new working copy is a new folder: it leaves every existing
            // checkout alone, so chats that are running need not finish first.
            result = await createHostWorktree(
              project.cwd,
              params.branch,
              params.base,
              params.existing,
              cwd,
            );
            workspace.invalidateRoots();
            break;
          }
          case "git.worktreeRemove": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            // Every chat of the project counts, archived ones too: a chat
            // whose folder is gone cannot be opened again.
            const cwds = engine.store
              .sessions(project.id)
              .map((snapshot) => snapshot.session.cwd);
            result = await removeHostWorktree(
              project.cwd,
              params.path,
              params.force ?? false,
              cwds,
            );
            workspace.invalidateRoots();
            break;
          }
          case "files.read": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            result = await readHostFile(
              await resolveHostWorktreeAsync(project.cwd, params.cwd),
              params.path,
            );
            break;
          }
          case "files.list": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            result = await listHostFiles(
              await resolveHostWorktreeAsync(project.cwd, params.cwd),
              params.path,
            );
            break;
          }
          case "files.index": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            result = await indexHostFiles(
              await resolveHostWorktreeAsync(project.cwd, params.cwd),
            );
            break;
          }
          case "workspace.run":
            result = (await workspace.run(params.command, params.args)) ?? null;
            break;
          case "files.search": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            result = await searchHostFiles(
              await resolveHostWorktreeAsync(project.cwd, params.cwd),
              params.query,
            );
            break;
          }
          case "files.searchContent": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            result = await searchHostContent(
              await resolveHostWorktreeAsync(project.cwd, params.cwd),
              params,
            );
            break;
          }
          case "files.create": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            result = await createHostPath(
              await resolveHostWorktreeAsync(project.cwd, params.cwd),
              params.parent,
              params.name,
              params.isDir,
            );
            break;
          }
          case "files.write": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            result =
              (await writeHostFile(
                await resolveHostWorktreeAsync(project.cwd, params.cwd),
                params.path,
                params.expected,
                params.content,
              )) ?? null;
            break;
          }
          case "git.index": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            result = await hostGitIndex(
              await resolveHostWorktreeAsync(project.cwd, params.cwd),
            );
            break;
          }
          case "git.fileDiff": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            result = await hostFileDiff(
              await resolveHostWorktreeAsync(project.cwd, params.cwd),
              params.path,
              params.staged === true,
            );
            break;
          }
          case "git.action": {
            const project = engine.store.project(
              String(params.projectId ?? ""),
            );
            const cwd = await resolveHostWorktreeAsync(project.cwd, params.cwd);
            result =
              (await workspace.withIdleCheckout(
                cwd,
                () =>
                  hostGitAction(
                    cwd,
                    params.action,
                    params.path,
                    params.message,
                    params.content,
                  ),
                project.id,
              )) ?? null;
            break;
          }
          case "usage.read": {
            if (params.provider !== "claude")
              throw new Error("Unsupported host method");
            result = await readClaudeUsage();
            break;
          }
          default:
            if (!codeGraph || !method.startsWith("codeGraph."))
              throw new Error("Unsupported host method");
            result = await codeGraphRpc(codeGraph, method, params);
        }
        response.end(JSON.stringify({ result } satisfies HostRpcResponse));
      } catch (error) {
        if (!response.destroyed)
          response.writeHead(400).end(
            JSON.stringify({
              error:
                error instanceof Error ? error.message : "Host request failed",
            } satisfies HostRpcResponse),
          );
      }
    },
  );
}
