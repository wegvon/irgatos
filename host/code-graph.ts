/**
 * Graphify code graphs for projects on this host: the same offline build the
 * desktop runs (`src-tauri/src/code_graph/`), on this machine's own disk.
 *
 * Artifacts live under `~/.irgatos/code-graph/<sha256 of the canonical root>/`,
 * never inside the project, and both build steps run with a cleared
 * environment (no API key can reach Graphify), so a build never makes an LLM
 * call, never touches `git status`, and sends no source code anywhere.
 */
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { codeGraphAttached } from "../src/integrations/harness/core/sharedMcp";
import {
  CODE_GRAPH_HARNESSES,
  codeGraphContext,
} from "../src/features/code-graph/model/codeGraphHint";
import type { HarnessId } from "../src/features/sessions/model/session";

export const PACKAGE = "graphifyy[mcp]";
export const UV_INSTALLER = "https://astral.sh/uv/install.sh";
/** Same cap as the desktop viewer (`code_graph/mod.rs`). */
export const MAX_HTML_BYTES = 64 * 1024 * 1024;
/** Base64 grows this to ~5.3 MiB, below the desktop's 16 MiB response cap. */
export const HTML_CHUNK_BYTES = 4 * 1024 * 1024;
export const SUMMARY_CHARS = 1_500;
const SUMMARY_SECTIONS = ["Summary", "God Nodes", "Community Hubs"];
const STEP_TIMEOUT_MS = 30 * 60_000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;
const ERROR_TAIL_CHARS = 600;
const TOOL_DIR = ".local/share/uv/tools/graphifyy/bin";
const GRAPH_ID = /^[0-9a-f]{64}$/;

export type CodeGraphEvent = {
  kind: "build" | "install";
  state: "running" | "done" | "error" | "cancelled";
  root?: string;
  step?: "extract" | "cluster";
  message?: string;
};

export type CodeGraphEnv = {
  uvPath: string | null;
  graphifyPath: string | null;
  mcpPath: string | null;
  installed: boolean;
  installing: boolean;
  installError: string | null;
};

export type CodeGraphStatus = {
  root: string;
  state: "none" | "building" | "ready" | "error";
  nodes: number;
  edges: number;
  communities: number;
  updatedAt: number | null;
  lastError: string | null;
  hasHtml: boolean;
  htmlTooLarge: boolean;
  hasReport: boolean;
  graphId: string | null;
};

type Meta = {
  root: string;
  nodes: number;
  edges: number;
  communities: number;
  updatedAt: number | null;
  lastError: string | null;
};

export type McpLaunch = {
  name: string;
  command: string;
  args: string[];
  env: [string, string][];
};

export type CodeGraphOptions = {
  /** Defaults to the user's home; tests point it at a temporary folder. */
  home?: string;
  /** A folder holding `code-graph/` and `code-graph.json` instead of
   * `~/.irgatos` (the desktop's app data, for its local engine). */
  dataDir?: string;
  /** Replaces every searched folder (tests). */
  searchPath?: string[];
  platform?: NodeJS.Platform;
};

const exists = (path: string) =>
  access(path, constants.X_OK).then(
    () => true,
    () => false,
  );
const isFile = (path: string) =>
  stat(path).then(
    (info) => info.isFile(),
    () => false,
  );
const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

async function writeJsonAtomic(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** Node, edge and community counts of a networkx node-link `graph.json`. */
export function graphCounts(raw: string) {
  const value = JSON.parse(raw) as {
    nodes?: { community?: unknown }[];
    links?: unknown[];
    edges?: unknown[];
  };
  const nodes = Array.isArray(value.nodes) ? value.nodes : [];
  const edges = Array.isArray(value.links)
    ? value.links.length
    : Array.isArray(value.edges)
      ? value.edges.length
      : 0;
  const communities = new Set(
    nodes
      .filter((node) => node?.community !== undefined && node.community !== null)
      .map((node) => JSON.stringify(node.community)),
  );
  return { nodes: nodes.length, edges, communities: communities.size };
}

/** The report's summary, hubs and core nodes, capped at `SUMMARY_CHARS`. */
export function reportExcerpt(report: string): string {
  const kept: string[] = [];
  let keep = false;
  for (const line of report.split("\n")) {
    if (line.startsWith("## "))
      keep = SUMMARY_SECTIONS.some((name) => line.slice(3).startsWith(name));
    if (keep) kept.push(line);
  }
  const out = kept.join("\n").trim();
  const chars = [...out];
  return chars.length <= SUMMARY_CHARS
    ? out
    : `${chars.slice(0, SUMMARY_CHARS - 1).join("")}…`;
}

export class HostCodeGraph {
  readonly home: string;
  readonly store: string;
  private readonly settingsFile: string;
  private readonly platform: NodeJS.Platform;
  private readonly fixedPath?: string[];
  private loginPath?: Promise<string[]>;
  private jobs = new Map<string, { cancelled: boolean; kill?: () => void }>();
  private installing: Promise<void> | null = null;
  private installError: string | null = null;
  private listeners = new Set<(event: CodeGraphEvent) => void>();

  constructor(options: CodeGraphOptions = {}) {
    this.home = options.home ?? homedir();
    const data = options.dataDir ?? join(this.home, ".irgatos");
    this.store = join(data, "code-graph");
    this.settingsFile = join(data, "code-graph.json");
    this.platform = options.platform ?? process.platform;
    this.fixedPath = options.searchPath;
  }

  subscribe(listener: (event: CodeGraphEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: CodeGraphEvent) {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A broken listener never stops a build.
      }
    }
  }

  async settings(): Promise<{ enabled: boolean }> {
    try {
      const value = JSON.parse(await readFile(this.settingsFile, "utf8"));
      return { enabled: value?.enabled !== false };
    } catch {
      return { enabled: true };
    }
  }

  async saveSettings(params: { enabled?: unknown }) {
    if (typeof params.enabled !== "boolean")
      throw new Error("Invalid code graph settings");
    const next = { enabled: params.enabled };
    await writeJsonAtomic(this.settingsFile, next);
    return next;
  }

  /** The login shell's PATH (a service starts with a bare one), once. */
  private login(): Promise<string[]> {
    if (this.platform === "win32") return Promise.resolve([]);
    this.loginPath ??= new Promise((done) => {
      const shell = process.env.SHELL || "/bin/sh";
      execFile(
        shell,
        ["-lc", 'printf %s "$PATH"'],
        { timeout: 3_000, env: { HOME: this.home, PATH: process.env.PATH } },
        (error, stdout) =>
          done(error ? [] : String(stdout).split(":").filter(Boolean)),
      );
    });
    return this.loginPath;
  }

  /** Folders searched for `uv`, `graphify` and `curl`, login PATH first.
   * shortcut: Windows hosts get only their PATH (no `.exe` or tool dirs);
   * add them if a Windows host ever needs code graphs. */
  async searchPath(): Promise<string[]> {
    if (this.fixedPath) return this.fixedPath;
    const separator = this.platform === "win32" ? ";" : ":";
    return [
      ...new Set([
        ...(await this.login()),
        ...(process.env.PATH ?? "").split(separator).filter(Boolean),
        join(this.home, ".local/bin"),
        "/usr/local/bin",
        "/opt/homebrew/bin",
        join(this.home, ".cargo/bin"),
        join(this.home, TOOL_DIR),
      ]),
    ];
  }

  async find(name: string): Promise<string | null> {
    for (const dir of await this.searchPath()) {
      const path = join(dir, name);
      if ((await isFile(path)) && (await exists(path))) return path;
    }
    return null;
  }

  /** `graphify-mcp`, or the tool venv's Python running `graphify.serve`. */
  async mcpRunner(): Promise<[string, string[]] | null> {
    const bin = await this.find("graphify-mcp");
    if (bin) return [bin, []];
    const python = join(this.home, TOOL_DIR, "python");
    return (await isFile(python)) ? [python, ["-m", "graphify.serve"]] : null;
  }

  async env(): Promise<CodeGraphEnv> {
    const [uv, graphify, mcp] = await Promise.all([
      this.find("uv"),
      this.find("graphify"),
      this.mcpRunner(),
    ]);
    return {
      uvPath: uv,
      graphifyPath: graphify,
      mcpPath: mcp?.[0] ?? null,
      installed: !!graphify,
      installing: !!this.installing,
      installError: this.installError,
    };
  }

  /** Installs Graphify with uv (and uv itself first, when `curl` can), in
   * the background; one install at a time. */
  async install(): Promise<{ started: boolean }> {
    if (this.installing) return { started: false };
    let uv = await this.find("uv");
    const curl = uv || this.platform === "win32" ? null : await this.find("curl");
    if (!uv && !curl)
      throw new Error(
        "uv is not installed on this machine and curl is missing to install it. Install uv, then try again.",
      );
    this.installError = null;
    this.emit({ kind: "install", state: "running" });
    this.installing = (async () => {
      await mkdir(this.store, { recursive: true, mode: 0o700 });
      const log = join(this.store, "install.log");
      const path = (await this.searchPath()).join(":");
      if (!uv) {
        await this.run(
          "/bin/sh",
          ["-c", `"$CURL" -LsSf ${UV_INSTALLER} | sh`],
          { HOME: this.home, PATH: path, CURL: curl!, UV_NO_MODIFY_PATH: "1" },
          this.store,
          log,
          INSTALL_TIMEOUT_MS,
        );
        uv = await this.find("uv");
        if (!uv) throw new Error("The uv installer finished but uv was not found");
      }
      await this.run(
        uv,
        ["tool", "install", "--upgrade", PACKAGE],
        { HOME: this.home, PATH: path },
        this.store,
        log,
        INSTALL_TIMEOUT_MS,
      );
    })()
      .then(
        () => this.emit({ kind: "install", state: "done" }),
        (error: unknown) => {
          this.installError = message(error);
          this.emit({ kind: "install", state: "error", message: this.installError });
        },
      )
      .finally(() => {
        this.installing = null;
      });
    return { started: true };
  }

  /** The canonical folder a project is stored under; a folder that no
   * longer exists keeps its resolved path, so it can still be removed. */
  async key(root: unknown): Promise<string> {
    const raw = typeof root === "string" ? root.trim() : "";
    if (!raw || raw.includes("\0")) throw new Error("No project folder");
    const expanded = raw === "~" || raw.startsWith("~/")
      ? join(this.home, raw.slice(1))
      : raw;
    const resolved = resolve(expanded);
    return realpath(resolved).catch(() => resolved);
  }

  graphId(key: string): string {
    return createHash("sha256").update(key).digest("hex");
  }

  private dir(key: string) {
    return join(this.store, this.graphId(key));
  }

  private async meta(out: string): Promise<Meta | null> {
    try {
      return JSON.parse(await readFile(join(out, "meta.json"), "utf8")) as Meta;
    } catch {
      return null;
    }
  }

  async status(roots: unknown): Promise<CodeGraphStatus[]> {
    if (!Array.isArray(roots) || roots.length > 200)
      throw new Error("Invalid project list");
    return Promise.all(roots.map((root) => this.statusOf(String(root))));
  }

  private async statusOf(root: string): Promise<CodeGraphStatus> {
    const key = await this.key(root).catch(() => null);
    const out = key ? this.dir(key) : null;
    const meta = out ? await this.meta(out) : null;
    const html = out ? await stat(join(out, "graph.html")).catch(() => null) : null;
    const hasGraph = !!out && (await isFile(join(out, "graph.json")));
    const state = key && this.jobs.has(key)
      ? "building"
      : hasGraph
        ? "ready"
        : meta?.lastError
          ? "error"
          : "none";
    return {
      root,
      state,
      nodes: meta?.nodes ?? 0,
      edges: meta?.edges ?? 0,
      communities: meta?.communities ?? 0,
      updatedAt: meta?.updatedAt ?? null,
      lastError: meta?.lastError ?? null,
      hasHtml: !!html?.isFile(),
      htmlTooLarge: !!html && html.size > MAX_HTML_BYTES,
      hasReport: !!out && (await isFile(join(out, "GRAPH_REPORT.md"))),
      graphId: key ? this.graphId(key) : null,
    };
  }

  /** Starts a build (with `rebuild`, a full re-scan); returns at once. */
  async build(root: unknown, rebuild: unknown): Promise<{ started: boolean }> {
    if (!(await this.settings()).enabled)
      throw new Error("Code graphs are turned off on this machine");
    const key = await this.key(root);
    if (!(await stat(key).then((info) => info.isDirectory(), () => false)))
      throw new Error(`${key} is not a folder`);
    const graphify = await this.find("graphify");
    if (!graphify)
      throw new Error("Graphify is not installed on this machine. Install it first.");
    if (this.jobs.has(key)) return { started: false };
    const job: { cancelled: boolean; kill?: () => void } = { cancelled: false };
    this.jobs.set(key, job);
    const out = this.dir(key);
    const name = String(root);
    this.emit({ kind: "build", state: "running", root: name });
    void this.runBuild(graphify, key, out, rebuild === true, job)
      .then(async (meta) => {
        // Stop or Remove is not a failure: keep the last good meta, and
        // never re-create a store Remove just deleted.
        if (!job.cancelled) await writeJsonAtomic(join(out, "meta.json"), meta);
        this.emit({ kind: "build", state: job.cancelled ? "cancelled" : "done", root: name });
      }, async (error: unknown) => {
        if (!job.cancelled) {
          const last = await this.meta(out);
          await writeJsonAtomic(join(out, "meta.json"), {
            ...(last ?? { root: key, nodes: 0, edges: 0, communities: 0, updatedAt: null }),
            lastError: message(error),
          }).catch(() => {});
        }
        this.emit(job.cancelled
          ? { kind: "build", state: "cancelled", root: name }
          : { kind: "build", state: "error", root: name, message: message(error) });
      })
      .finally(() => this.jobs.delete(key));
    return { started: true };
  }

  private async runBuild(
    graphify: string,
    key: string,
    out: string,
    rebuild: boolean,
    job: { cancelled: boolean; kill?: () => void },
  ): Promise<Meta> {
    await mkdir(out, { recursive: true, mode: 0o700 });
    const env: Record<string, string> = {
      PATH: [dirname(graphify), "/usr/bin", "/bin", "/usr/sbin", "/sbin", "/usr/local/bin", "/opt/homebrew/bin"].join(":"),
      HOME: this.home,
      GRAPHIFY_OUT: out,
      GRAPHIFY_QUERY_LOG_DISABLE: "1",
      LANG: "en_US.UTF-8",
      PYTHONIOENCODING: "utf-8",
      ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    };
    const steps: [CodeGraphEvent["step"], string[]][] = [
      ["extract", ["extract", key, "--code-only", ...(rebuild ? ["--force"] : [])]],
      ["cluster", ["cluster-only", key, "--graph", join(out, "graph.json"), "--no-label"]],
    ];
    for (const [step, args] of steps) {
      if (job.cancelled) throw new Error("Cancelled");
      this.emit({ kind: "build", state: "running", root: key, step });
      await this.run(graphify, args, env, out, join(out, "build.log"), STEP_TIMEOUT_MS, job);
    }
    const raw = await readFile(join(out, "graph.json"), "utf8").catch((error: unknown) => {
      throw new Error(`Graphify wrote no graph: ${message(error)}`);
    });
    return { root: key, ...graphCounts(raw), updatedAt: Date.now(), lastError: null };
  }

  /** Runs one command in its own process group with exactly `env`; output
   * goes to `log`, and a failure reports its tail. */
  private run(
    command: string,
    args: string[],
    env: Record<string, string>,
    cwd: string,
    log: string,
    timeoutMs: number,
    job?: { cancelled: boolean; kill?: () => void },
  ): Promise<void> {
    return open(log, "w", 0o600).then(
      (file) =>
        new Promise<void>((done, fail) => {
          const group = this.platform !== "win32";
          const child = spawn(command, args, {
            cwd,
            env,
            stdio: ["ignore", file.fd, file.fd],
            detached: group,
            windowsHide: true,
          });
          const kill = () => {
            try {
              if (group && child.pid) process.kill(-child.pid, "SIGKILL");
              else child.kill("SIGKILL");
            } catch {
              child.kill("SIGKILL");
            }
          };
          if (job) job.kill = kill;
          // A cancel that landed while the log was opening.
          if (job?.cancelled) kill();
          const timer = setTimeout(() => {
            kill();
            finish(new Error("Graphify took too long and was stopped"));
          }, timeoutMs);
          let settled = false;
          const finish = (error?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (job) job.kill = undefined;
            void file.close().finally(() => (error ? fail(error) : done()));
          };
          child.once("error", (error) => finish(error));
          child.once("exit", (code, signal) => {
            if (job?.cancelled) return finish(new Error("Cancelled"));
            if (code === 0) return finish();
            void readFile(log, "utf8")
              .catch(() => "")
              .then((text) => {
                const tail = [...text.trim()].slice(-ERROR_TAIL_CHARS).join("").trim();
                finish(new Error(tail || `Process exited with ${code ?? signal}`));
              });
          });
        }),
    );
  }

  async cancel(root: unknown) {
    const job = this.jobs.get(await this.key(root));
    if (job) {
      job.cancelled = true;
      job.kill?.();
    }
    return { cancelled: !!job };
  }

  /** Stops a running build, then deletes the project's stored graph. */
  async remove(root: unknown) {
    const key = await this.key(root);
    if (this.jobs.has(key)) {
      await this.cancel(root);
      for (let i = 0; i < 100 && this.jobs.has(key); i++)
        await new Promise((done) => setTimeout(done, 100));
      if (this.jobs.has(key))
        throw new Error("The build is still stopping. Try again in a moment.");
    }
    await rm(this.dir(key), { recursive: true, force: true });
    return { removed: true };
  }

  /** The nearest store at or above `cwd` with a built graph. */
  private async readyDir(cwd: unknown): Promise<string | null> {
    let dir = await this.key(cwd).catch(() => null);
    while (dir) {
      const out = this.dir(dir);
      if (await isFile(join(out, "graph.json"))) return out;
      const parent = dirname(dir);
      dir = parent === dir ? null : parent;
    }
    return null;
  }

  /** The `graphify` MCP server for a session in `cwd`, when code graphs
   * are on here and its project has a built graph. */
  async mcpSpec(cwd: unknown): Promise<McpLaunch | null> {
    if (!(await this.settings()).enabled) return null;
    const out = await this.readyDir(cwd);
    const runner = out ? await this.mcpRunner() : null;
    if (!out || !runner) return null;
    return {
      name: "graphify",
      command: runner[0],
      args: [...runner[1], join(out, "graph.json")],
      env: [
        ["GRAPHIFY_OUT", out],
        ["GRAPHIFY_QUERY_LOG_DISABLE", "1"],
      ],
    };
  }

  /** The report excerpt, only when the session would also get the server. */
  async summary(cwd: unknown): Promise<string | null> {
    if (!(await this.mcpSpec(cwd))) return null;
    const out = await this.readyDir(cwd);
    const report = out
      ? await readFile(join(out, "GRAPH_REPORT.md"), "utf8").catch(() => "")
      : "";
    return reportExcerpt(report) || null;
  }

  /** One base64 chunk of a stored `graph.html`; anything but a hash is refused. */
  async readHtml(graphId: unknown, offset: unknown = 0) {
    if (typeof graphId !== "string" || !GRAPH_ID.test(graphId))
      throw new Error("Invalid graph");
    const at = Number(offset);
    if (!Number.isSafeInteger(at) || at < 0) throw new Error("Invalid offset");
    const path = join(this.store, graphId, "graph.html");
    const info = await stat(path).catch(() => null);
    if (!info?.isFile()) throw new Error("This project has no graph yet");
    if (info.size > MAX_HTML_BYTES)
      throw new Error("The graph is too large to show here");
    const file = await open(path, "r");
    try {
      const length = Math.max(0, Math.min(HTML_CHUNK_BYTES, info.size - at));
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await file.read(buffer, 0, length, at);
      return {
        size: info.size,
        offset: at,
        data: buffer.subarray(0, bytesRead).toString("base64"),
        done: at + bytesRead >= info.size,
      };
    } finally {
      await file.close();
    }
  }

  /** Stops every build (host shutdown). */
  close() {
    for (const job of this.jobs.values()) {
      job.cancelled = true;
      job.kill?.();
    }
  }
}

/**
 * The `<code_graph>` hint for a remote session's turn, once per session per
 * host run, only for a provider that gets the server and only when the
 * session's live process did not start without it. The host relaunches the
 * provider for every turn with the same `mcpSpec` check, so a session that
 * has not launched yet gets the server whenever it gets this hint.
 */
export function codeGraphTurnHint(
  graph: Pick<HostCodeGraph, "summary">,
  attached: (sessionId: string) => boolean | undefined = codeGraphAttached,
) {
  const hinted = new Set<string>();
  return async (sessionId: string, cwd: string | undefined, harness: HarnessId) => {
    if (hinted.has(sessionId) || !CODE_GRAPH_HARNESSES.includes(harness)) return null;
    if (attached(sessionId) === false) return null;
    const summary = await graph.summary(cwd).catch(() => null);
    if (summary === null) return null;
    hinted.add(sessionId);
    return codeGraphContext(summary);
  };
}

/** The host's `codeGraph.*` RPC methods. Roots are this machine's paths. */
export function codeGraphRpc(
  graph: HostCodeGraph,
  method: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  switch (method) {
    case "codeGraph.env":
      return graph.env();
    case "codeGraph.install":
      return graph.install();
    case "codeGraph.settings":
      return graph.settings();
    case "codeGraph.saveSettings":
      return graph.saveSettings(params);
    case "codeGraph.status":
      return graph.status(params.roots);
    case "codeGraph.build":
      return graph.build(params.root, params.rebuild);
    case "codeGraph.cancel":
      return graph.cancel(params.root);
    case "codeGraph.remove":
      return graph.remove(params.root);
    case "codeGraph.readHtml":
      return graph.readHtml(params.graphId, params.offset ?? 0);
    default:
      return Promise.reject(new Error("Unsupported host method"));
  }
}
