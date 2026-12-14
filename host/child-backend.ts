import {
  execFile,
  spawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { EventEmitter } from "node:events";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { fileURLToPath } from "node:url";
import type { ChildBackend } from "../src/integrations/harness/core/child";
import { devinAskEditsConfig } from "../src/integrations/harness/providers/devin/devinProtocol";
import {
  isRemoteProvider,
  type RemoteProvider,
} from "../src/features/connections/model/protocol";
import { providerLaunch, resolveProvider } from "./process";
import { claudeAccountEnv } from "./claude-accounts";
import type { HostCodeGraph } from "./code-graph";

export type HostEndpointGrant = { endpoint: string; token: string };

export type HostChildOptions = {
  /** Irgatos control endpoint (`/operator`), when the host runs beside the
   * desktop on the same Mac. */
  control?: HostEndpointGrant;
  /** Irgatos app endpoint (the vault and app CLI), likewise local only. */
  app?: HostEndpointGrant;
  /** Git hooks directory every agent commit runs through (commit_guard). */
  commitGuardHooks?: string;
  /** JSON file of the desktop's shared MCP bridge launches (Settings > MCP),
   * kept current by the desktop that started this host. */
  sharedMcpFile?: string;
  /** This machine's code graphs; for the desktop's local engine, the
   * desktop's own store. */
  codeGraph?: Pick<HostCodeGraph, "mcpSpec" | "summary">;
};

/** Variables only the host process reads; children never inherit them. */
export const HOST_ONLY_ENV = [
  "IRGAT_HOST_CONTROL_ENDPOINT",
  "IRGAT_HOST_CONTROL_TOKEN",
  "IRGAT_HOST_APP_ENDPOINT",
  "IRGAT_HOST_APP_TOKEN",
  "IRGAT_HOST_COMMIT_GUARD_HOOKS",
  "IRGAT_HOST_SHARED_MCP_FILE",
  "IRGAT_HOST_CODE_GRAPH_DIR",
] as const;

function grant(endpoint?: string, token?: string): HostEndpointGrant | undefined {
  return endpoint && token ? { endpoint, token } : undefined;
}

/** Local-mode passthrough the desktop sets when it starts a host itself. */
export function hostChildOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): HostChildOptions {
  const control = grant(env.IRGAT_HOST_CONTROL_ENDPOINT, env.IRGAT_HOST_CONTROL_TOKEN);
  const app = grant(env.IRGAT_HOST_APP_ENDPOINT, env.IRGAT_HOST_APP_TOKEN);
  return {
    ...(control ? { control } : {}),
    ...(app ? { app } : {}),
    ...(env.IRGAT_HOST_COMMIT_GUARD_HOOKS
      ? { commitGuardHooks: env.IRGAT_HOST_COMMIT_GUARD_HOOKS }
      : {}),
    ...(env.IRGAT_HOST_SHARED_MCP_FILE
      ? { sharedMcpFile: env.IRGAT_HOST_SHARED_MCP_FILE }
      : {}),
  };
}

/** The host, not the provider child, exchanges its bootstrap credential for
 * one bound to the session's live turn. */
async function sessionGrant(
  options: HostChildOptions,
  sessionId: string,
  cwd: unknown,
): Promise<string | undefined> {
  const bootstrap = options.control;
  if (!bootstrap || !options.app) return undefined;
  const parsed = new URL(
    bootstrap.endpoint.includes("://")
      ? bootstrap.endpoint
      : `tcp://${bootstrap.endpoint}`,
  );
  if (!["127.0.0.1", "::1", "localhost"].includes(parsed.hostname)) {
    throw new Error("Irgatos control only connects to localhost");
  }
  return new Promise((resolve, reject) => {
    const socket = connect({
      host: parsed.hostname,
      port: Number(parsed.port),
    });
    let raw = "";
    const fail = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    const timer = setTimeout(
      () => fail(new Error("Irgatos session grant timed out")),
      5_000,
    );
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({
        token: bootstrap.token,
        namespace: "engine",
        action: "session.grant",
        sessionId,
        input: { cwd: typeof cwd === "string" ? cwd : "" },
        requestId: randomUUID(),
      })}\n`);
    });
    socket.on("data", (chunk) => {
      raw += chunk.toString("utf8");
      const end = raw.indexOf("\n");
      if (end < 0) return;
      try {
        const reply = JSON.parse(raw.slice(0, end));
        const token = reply.result?.token;
        if (reply.ok !== true || typeof token !== "string") {
          throw new Error(reply.error ?? "Irgatos refused the session grant");
        }
        clearTimeout(timer);
        socket.end();
        resolve(token);
      } catch (error) {
        clearTimeout(timer);
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on("close", () => clearTimeout(timer));
  });
}

/** The environment of a provider process (harness.rs `harness_spawn`). */
export function providerChildEnv(
  base: NodeJS.ProcessEnv,
  account: { provider?: string; id?: string } | undefined,
  options: HostChildOptions = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, IRGAT_HOST: "1" };
  for (const key of [
    ...HOST_ONLY_ENV,
    "IRGAT_CONTROL_ENDPOINT",
    "IRGAT_CONTROL_TOKEN",
    "IRGAT_APP_ENDPOINT",
    "IRGAT_APP_TOKEN",
    "IRGAT_SESSION_ID",
  ])
    delete env[key];
  if (account?.id && account.id !== "default") {
    if (account.provider !== "claude")
      throw new Error("Named provider accounts are only supported for Claude on this host");
    for (const [key, value] of Object.entries(claudeAccountEnv(account.id))) {
      if (value === null) delete env[key];
      else env[key] = value;
    }
  }
  if (options.control) {
    env.IRGAT_CONTROL_ENDPOINT = options.control.endpoint;
    env.IRGAT_CONTROL_TOKEN = options.control.token;
  }
  if (options.app) {
    env.IRGAT_APP_ENDPOINT = options.app.endpoint;
    env.IRGAT_APP_TOKEN = options.app.token;
  }
  if (options.commitGuardHooks) {
    // Appended after any Git config pairs the agent already carries.
    const index = Number.parseInt(env.GIT_CONFIG_COUNT?.trim() ?? "", 10);
    const next = Number.isSafeInteger(index) && index > 0 ? index : 0;
    env.GIT_CONFIG_COUNT = String(next + 1);
    env[`GIT_CONFIG_KEY_${next}`] = "core.hooksPath";
    env[`GIT_CONFIG_VALUE_${next}`] = options.commitGuardHooks;
  }
  // send_guard.rs: set last so no inherited or account value can unset it.
  // gog reads its `--gmail-no-send` default from here, so agents cannot send mail.
  env.GOG_GMAIL_NO_SEND = "1";
  return env;
}

const exec = promisify(execFile);
const ALLOWED_EXEC_ARGS: readonly (readonly string[])[] = [
  ["--version"],
  ["--list-models"],
  ["models", "--verbose"],
  ["models", "--json"],
  ["models"],
  ["status", "--json"],
  ["agent", "list"],
];
// OpenCode 2.x runs as a background service; other providers' CLIs may give
// these subcommands unrelated meanings, so they stay OpenCode-only.
const OPENCODE_EXEC_ARGS: readonly (readonly string[])[] = [
  ["service", "status"],
  ["service", "start"],
  ["service", "get", "password"],
];
// Devin reads its login location from `auth status`.
const DEVIN_EXEC_ARGS: readonly (readonly string[])[] = [["auth", "status"]];

function execArgsAllowed(provider: RemoteProvider, args: string[]): boolean {
  const matches = (allowed: readonly string[]) =>
    allowed.length === args.length &&
    allowed.every((arg, index) => arg === args[index]);
  return (
    ALLOWED_EXEC_ARGS.some(matches) ||
    (provider === "opencode" && OPENCODE_EXEC_ARGS.some(matches)) ||
    (provider === "devin" && DEVIN_EXEC_ARGS.some(matches)) ||
    (provider === "grok" &&
      args.length === 4 &&
      args[0] === "--no-auto-update" &&
      args[1] === "sessions" &&
      args[2] === "delete" &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(args[3]))
  );
}

/** The user config file Devin itself reads. */
function devinUserConfigPath(): string {
  if (process.platform === "win32")
    return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "devin", "config.json");
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "devin", "config.json");
}

/**
 * Supervised `devin acp` runs with a copy of the user's config plus an ask
 * rule for every write (see devin_config.rs). Named by content so a running
 * child's file is never rewritten.
 */
async function devinAskEditsArgs(): Promise<string[]> {
  let user: string | null = null;
  try {
    user = await readFile(devinUserConfigPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const config = devinAskEditsConfig(user);
  const dir = join(homedir(), ".irgat-host", "devin");
  const hash = createHash("sha256").update(config).digest("hex").slice(0, 16);
  const file = join(dir, `supervised-${hash}.json`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(file, config, { mode: 0o600, flag: "wx" }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
  return ["--config", file];
}

function loopbackUrl(value: unknown): string {
  const url = new URL(String(value));
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost"].includes(url.hostname) ||
    url.username ||
    url.password
  )
    throw new Error("OpenCode HTTP is limited to localhost");
  return url.href;
}

/** Native process implementation for the headless execution proof. */
export class HostChildBackend implements ChildBackend {
  private events = new EventEmitter();
  private children = new Map<string, ChildProcessWithoutNullStreams>();
  private streams = new Map<string, AbortController>();
  private closing = false;

  constructor(
    private readonly binaries: Partial<Record<RemoteProvider, string>> = {},
    private readonly options: HostChildOptions = {},
  ) {
    this.events.setMaxListeners(0);
  }

  async resolve(provider: RemoteProvider): Promise<string> {
    if (this.binaries[provider]) return this.binaries[provider]!;
    return resolveProvider(provider);
  }

  async listen<T>(
    event: string,
    handler: (event: { payload: T }) => void,
  ): Promise<() => void> {
    this.events.on(event, handler);
    return () => {
      this.events.off(event, handler);
    };
  }

  private emit(event: string, payload: unknown): void {
    this.events.emit(event, { payload });
  }

  async invoke<T>(
    command: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    const id = String(args.sessionId ?? "");
    if (command.startsWith("harness_resolve_")) {
      const provider = command.slice("harness_resolve_".length);
      if (!isRemoteProvider(provider))
        throw new Error(`Unsupported provider: ${provider}`);
      return {
        path: await this.resolve(provider),
        ...(provider === "antigravity"
          ? { args: process.platform === "linux" ? ["--uid="] : [] }
          : {}),
      } as T;
    }
    switch (command) {
      case "harness_exec": {
        const provider = args.binaryProvider;
        if (!isRemoteProvider(provider))
          throw new Error("Unsupported headless catalog command");
        const commandPath = await this.resolve(provider);
        if (
          args.command !== commandPath ||
          !Array.isArray(args.args) ||
          !args.args.every((arg) => typeof arg === "string") ||
          !execArgsAllowed(provider, args.args as string[])
        )
          throw new Error("Unsupported headless catalog command");
        const launch = await providerLaunch(commandPath, args.args as string[]);
        const { stdout } = await exec(launch.command, launch.args, {
          cwd: typeof args.cwd === "string" ? args.cwd : undefined,
          env: providerChildEnv(process.env, undefined),
          timeout: 10_000,
          maxBuffer: 8 * 1024 * 1024,
          windowsHide: true,
        });
        return stdout as T;
      }
      case "harness_free_port": {
        const server = createServer();
        try {
          return await new Promise<T>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => {
              const address = server.address();
              if (!address || typeof address === "string")
                reject(new Error("Could not reserve a local port"));
              else resolve(address.port as T);
            });
          });
        } finally {
          server.close();
        }
      }
      case "harness_http": {
        const url = loopbackUrl(args.url);
        const response = await fetch(url, {
          method: String(args.method),
          headers: args.headers as Record<string, string> | undefined,
          body: args.body as string | undefined,
          redirect: "error",
          signal: AbortSignal.timeout(
            typeof args.timeoutMs === "number"
              ? Math.max(1, args.timeoutMs)
              : 30_000,
          ),
        });
        return { status: response.status, body: await response.text() } as T;
      }
      case "harness_sse_open": {
        const url = loopbackUrl(args.url);
        this.stopStream(id);
        const controller = new AbortController();
        this.streams.set(id, controller);
        void this.readStream(
          id,
          url,
          args.headers as Record<string, string> | undefined,
          controller,
        );
        return undefined as T;
      }
      case "harness_sse_close":
        this.stopStream(id);
        return undefined as T;
      case "harness_read_text_file": {
        const path = String(args.path ?? "");
        const info = await stat(path);
        if (!info.isFile() || info.size > 8 * 1024 * 1024)
          throw new Error("File is not a readable text file of at most 8 MiB");
        const bytes = await readFile(path);
        if (bytes.includes(0))
          throw new Error("Binary file is not readable as text");
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes) as T;
      }
      case "harness_spawn":
        return (await this.start(id, args)) as T;
      case "shared_mcp_specs":
        return (await this.sharedMcp()) as T;
      // A remote session gets this machine's `graphify` server and report.
      case "code_graph_mcp_spec":
        return ((await this.options.codeGraph?.mcpSpec(args.cwd).catch(() => null)) ?? null) as T;
      case "code_graph_summary":
        return ((await this.options.codeGraph?.summary(args.cwd).catch(() => null)) ?? null) as T;
      case "harness_write": {
        const child = this.children.get(id);
        if (!child || child.stdin.destroyed)
          throw new Error("Provider process is not running");
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("Provider stdin write timed out")),
            15_000,
          );
          child.stdin.write(`${String(args.line)}\n`, (error) => {
            clearTimeout(timer);
            if (error) reject(error);
            else resolve();
          });
        });
        return undefined as T;
      }
      case "harness_kill":
        await this.kill(id);
        return undefined as T;
      case "harness_kill_all":
        await this.close();
        return undefined as T;
      default:
        throw new Error(`Unsupported headless process operation: ${command}`);
    }
  }

  /** A remote host has no desktop bridge, so it shares nothing; a local
   * engine reads what its desktop shares. */
  private async sharedMcp(): Promise<unknown[]> {
    if (!this.options.sharedMcpFile) return [];
    try {
      const value: unknown = JSON.parse(await readFile(this.options.sharedMcpFile, "utf8"));
      return Array.isArray(value) ? value : [];
    } catch {
      return [];
    }
  }

  private stopStream(id: string): void {
    this.streams.get(id)?.abort();
    this.streams.delete(id);
  }

  private async readStream(
    id: string,
    url: string,
    headers: Record<string, string> | undefined,
    controller: AbortController,
  ): Promise<void> {
    let error: string | undefined;
    try {
      const response = await fetch(url, {
        headers: { Accept: "text/event-stream", ...headers },
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok || !response.body)
        throw new Error(
          `OpenCode event stream returned HTTP ${response.status}`,
        );
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let data: string[] = [];
      let dataLength = 0;
      while (!controller.signal.aborted) {
        const next = await reader.read();
        if (next.done) break;
        buffer += decoder.decode(next.value, { stream: true });
        if (buffer.length > 8 * 1024 * 1024)
          throw new Error("OpenCode event stream frame is too large");
        let index: number;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index).replace(/\r$/, "");
          buffer = buffer.slice(index + 1);
          if (!line) {
            if (data.length)
              this.emit("harness-sse", {
                sessionId: id,
                data: data.join("\n"),
              });
            data = [];
            dataLength = 0;
          } else if (line.startsWith("data:")) {
            const piece = line.slice(5).replace(/^ /, "");
            dataLength += piece.length;
            if (dataLength > 8 * 1024 * 1024)
              throw new Error("OpenCode event stream frame is too large");
            data.push(piece);
          }
        }
      }
    } catch (reason) {
      if (!controller.signal.aborted)
        error = reason instanceof Error ? reason.message : String(reason);
    } finally {
      if (this.streams.get(id) === controller) this.streams.delete(id);
      this.emit("harness-sse-end", { sessionId: id, error });
    }
  }

  private async start(
    id: string,
    args: Record<string, unknown>,
  ): Promise<number> {
    if (this.closing) throw new Error("Host is stopping");
    await this.kill(id);
    if (this.closing) throw new Error("Host is stopping");
    const env = providerChildEnv(
      process.env,
      args.account as { provider?: string; id?: string } | undefined,
      { ...this.options, control: undefined, app: undefined },
    );
    const grant = await sessionGrant(this.options, id, args.cwd);
    if (grant && this.options.control && this.options.app) {
      env.IRGAT_CONTROL_ENDPOINT = this.options.control.endpoint;
      env.IRGAT_CONTROL_TOKEN = grant;
      env.IRGAT_APP_ENDPOINT = this.options.app.endpoint;
      env.IRGAT_APP_TOKEN = grant;
    }
    env.IRGAT_SESSION_ID = id;
    let commandArgs = args.args as string[];
    if (args.devinAskEdits) {
      if (
        args.binaryProvider !== "devin" ||
        commandArgs.length !== 1 ||
        commandArgs[0] !== "acp"
      )
        throw new Error("Edit approvals are only supported for `devin acp`");
      // `--config` is a global option, so it precedes the subcommand.
      commandArgs = [...(await devinAskEditsArgs()), ...commandArgs];
    }
    const launch = await providerLaunch(String(args.command), commandArgs);
    if (this.closing) throw new Error("Host is stopping");
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("./provider-guard.mjs", import.meta.url)),
        launch.command,
        ...launch.args,
      ],
      {
        cwd: String(args.cwd),
        stdio: ["pipe", "pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
        env,
      },
    );
    this.children.set(id, child);
    child.stdin.on("error", () => {
      /* write callbacks report failures */
    });
    this.lines(child, id, "stdout");
    this.lines(child, id, "stderr");
    child.on("close", (code) => {
      if (this.children.get(id) === child) this.children.delete(id);
      this.emit("harness-exit", { sessionId: id, code, pid: child.pid });
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    return child.pid!;
  }

  private lines(
    child: ChildProcessWithoutNullStreams,
    id: string,
    stream: "stdout" | "stderr",
  ): void {
    let buffer = "";
    child[stream].setEncoding("utf8");
    child[stream].on("data", (data: string) => {
      buffer += data;
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, "");
        buffer = buffer.slice(index + 1);
        if (line.length > 8 * 1024 * 1024) {
          void this.kill(id);
          return;
        }
        this.emit(`harness-${stream}`, { sessionId: id, line });
      }
      if (buffer.length > 8 * 1024 * 1024) {
        buffer = "";
        void this.kill(id);
      }
    });
    child[stream].on("end", () => {
      if (buffer)
        this.emit(`harness-${stream}`, { sessionId: id, line: buffer });
    });
  }

  private signal(
    child: ChildProcessWithoutNullStreams,
    signal: NodeJS.Signals,
  ): void {
    try {
      if (process.platform === "win32") child.kill(signal);
      else if (child.pid) process.kill(-child.pid, signal);
    } catch {
      /* already exited */
    }
  }

  async kill(id: string): Promise<void> {
    const child = this.children.get(id);
    if (!child) return;
    this.children.delete(id);
    if (process.platform === "win32") {
      // Kill descendants while the leader still exists. Closing stdin first
      // can let the leader exit, making its remaining children untraceable.
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try {
          await exec(
            join(
              process.env.SystemRoot ?? "C:\\Windows",
              "System32",
              "taskkill.exe",
            ),
            ["/PID", String(child.pid), "/T", "/F"],
            { windowsHide: true, timeout: 10_000 },
          );
        } catch {
          child.kill();
        }
      }
      child.stdin.destroy();
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1_000);
        child.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      return;
    }
    child.stdin.destroy();
    this.signal(child, "SIGTERM");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.signal(child, "SIGKILL");
        resolve();
        // The guard needs a full second to escalate against the provider's
        // separate process group before we may kill the guard itself.
      }, 3_000);
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    for (const id of this.streams.keys()) this.stopStream(id);
    await Promise.all([...this.children.keys()].map((id) => this.kill(id)));
  }
}
