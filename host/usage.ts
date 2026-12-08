import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { providerLaunch, resolveProvider } from "./process";

const run = promisify(execFile);

const OAUTH_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const OAUTH_BETA = "oauth-2025-04-20";
const USER_AGENT = "claude-code/2.1.0";
const TIMEOUT_MS = 12_000;

/** Same shape as the desktop app's `fetch_claude_usage` command. */
export type ClaudeUsageFetch = {
  status: "ok" | "error" | "unavailable";
  httpStatus?: number | null;
  body?: string | null;
  error?: string | null;
};

type Credentials = {
  accessToken: string;
  expiresAt?: number;
  /** A `claude setup-token` token from the environment: inference only. */
  setupToken?: boolean;
};

export function credentialsFromBlob(raw: string): Credentials | undefined {
  let blob: unknown;
  try {
    blob = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!blob || typeof blob !== "object") return undefined;
  const record = blob as Record<string, unknown>;
  const oauth = (record.claudeAiOauth ?? record) as Record<string, unknown>;
  const accessToken =
    typeof oauth.accessToken === "string" ? oauth.accessToken.trim() : "";
  if (!accessToken) return undefined;
  const expiresAt =
    typeof oauth.expiresAt === "number" ? oauth.expiresAt : undefined;
  return { accessToken, expiresAt };
}

function configDir(env: NodeJS.ProcessEnv): string {
  const dir = env.CLAUDE_CONFIG_DIR?.trim();
  return dir ? dir : join(homedir(), ".claude");
}

const LEGACY_KEYCHAIN_SERVICE = "Claude Code-credentials";

/**
 * Claude Code keys a non-default config directory to its own Keychain entry:
 * the service name is the legacy one plus the first eight hex characters of
 * the SHA-256 of the NFC-normalized directory. Reading the legacy entry for a
 * named directory would report another account's usage.
 */
export function keychainService(env: NodeJS.ProcessEnv): string {
  const dir = env.CLAUDE_CONFIG_DIR?.trim();
  if (!dir) return LEGACY_KEYCHAIN_SERVICE;
  const digest = createHash("sha256").update(dir.normalize("NFC")).digest("hex");
  return `${LEGACY_KEYCHAIN_SERVICE}-${digest.slice(0, 8)}`;
}

async function readCredentials(
  env: NodeJS.ProcessEnv,
): Promise<Credentials | undefined> {
  if (process.platform === "darwin") {
    try {
      const { stdout } = await run(
        "security",
        ["find-generic-password", "-s", keychainService(env), "-w"],
        { timeout: 5_000 },
      );
      const fromKeychain = credentialsFromBlob(stdout.trim());
      if (fromKeychain) return fromKeychain;
    } catch {
      // Fall through to the file Claude Code writes on other systems.
    }
  }
  try {
    const raw = await readFile(join(configDir(env), ".credentials.json"), "utf8");
    const fromFile = credentialsFromBlob(raw);
    if (fromFile) return fromFile;
  } catch {
    // Not signed in with a stored login.
  }
  // A long-lived token from `claude setup-token` has no usage scope, but it
  // still tells the app this machine is signed in.
  const token = env.CLAUDE_CODE_OAUTH_TOKEN?.trim();
  return token ? { accessToken: token, setupToken: true } : undefined;
}

export function usageError(status: number): ClaudeUsageFetch {
  return {
    status: "error",
    httpStatus: status,
    body: null,
    error:
      status === 401
        ? "Claude sign-in expired on this machine"
        : status === 403
          ? "Claude usage is unavailable for this machine’s sign-in"
          : `Claude usage request failed (${status})`,
  };
}

/**
 * This machine's Claude plan usage, read with its own Claude Code login. The
 * token never leaves this machine; only the usage response does. Read-only:
 * Claude Code owns and rotates the token, so an expired one is reported, not
 * refreshed.
 */
export async function readClaudeUsage(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  now = Date.now(),
  probe: () => Promise<string> = runClaudeProbe,
): Promise<ClaudeUsageFetch> {
  const creds = await readCredentials(env);
  const expired =
    creds?.expiresAt != null && now >= creds.expiresAt;
  // No usable stored login (none, ended, or only a setup-token, which
  // Anthropic refuses usage to): ask Claude Code itself, which reports the
  // plan's windows on any sign-in, setup-token included.
  if (!creds || expired || creds.setupToken) {
    const fromClaude = await usageFromClaudeCode(probe, now);
    if (fromClaude) return fromClaude;
    if (!creds)
      return {
        status: "unavailable",
        httpStatus: null,
        body: null,
        error: "Claude is not signed in on this machine",
      };
    if (expired) return usageError(401);
    return {
      status: "unavailable",
      httpStatus: null,
      body: null,
      error:
        "This machine runs Claude on a setup-token, which can’t read plan usage. Run `claude` there and sign in with /login to see it.",
    };
  }
  try {
    const response = await fetchImpl(OAUTH_USAGE_URL, {
      headers: {
        Authorization: `Bearer ${creds.accessToken}`,
        "anthropic-beta": OAUTH_BETA,
        "User-Agent": USER_AGENT,
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = await response.text();
    if (!response.ok) return usageError(response.status);
    return { status: "ok", httpStatus: response.status, body, error: null };
  } catch (error) {
    return {
      status: "error",
      httpStatus: null,
      body: null,
      error: `Claude usage request failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}

/**
 * Each read through Claude Code is a one-word Haiku turn, which spends a
 * little of the plan it reports on: reuse an answer for a while, and never run
 * two at once.
 */
const CLAUDE_CODE_USAGE_TTL_MS = 5 * 60_000;
const CLAUDE_CODE_TIMEOUT_MS = 90_000;
let claudeCodeUsage: { at: number; result: ClaudeUsageFetch | undefined } | undefined;
let claudeCodeInflight: Promise<ClaudeUsageFetch | undefined> | undefined;

/** Test hook: forget the reused answer. */
export function resetClaudeCodeUsageCache(): void {
  claudeCodeUsage = undefined;
  claudeCodeInflight = undefined;
}

async function usageFromClaudeCode(
  probe: () => Promise<string>,
  now: number,
): Promise<ClaudeUsageFetch | undefined> {
  if (claudeCodeUsage && now - claudeCodeUsage.at < CLAUDE_CODE_USAGE_TTL_MS)
    return claudeCodeUsage.result;
  claudeCodeInflight ??= probe()
    .then(usageBodyFromStream, () => undefined)
    .then((body) => {
      const result: ClaudeUsageFetch | undefined = body
        ? { status: "ok", httpStatus: 200, body, error: null }
        : undefined;
      claudeCodeUsage = { at: now, result };
      return result;
    })
    .finally(() => {
      claudeCodeInflight = undefined;
    });
  return claudeCodeInflight;
}

/**
 * The plan's windows from Claude Code's `rate_limit_event`, in the shape of
 * the OAuth usage response the app already reads. The event gives
 * utilization as a fraction and reset times in epoch seconds.
 */
export function usageBodyFromStream(stdout: string): string | undefined {
  let windows: Record<string, unknown> | undefined;
  for (const line of stdout.split("\n")) {
    if (!line.includes("rate_limit_event")) continue;
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      const info = event.rate_limit_info as Record<string, unknown> | undefined;
      const unified = info?.unifiedWindows;
      if (event.type === "rate_limit_event" && unified && typeof unified === "object")
        windows = unified as Record<string, unknown>;
    } catch {
      // Not a whole JSON line.
    }
  }
  if (!windows) return undefined;
  const body: Record<string, unknown> = {};
  for (const key of ["five_hour", "seven_day"]) {
    const window = windows[key] as Record<string, unknown> | undefined;
    if (!window || typeof window.utilization !== "number") continue;
    body[key] = {
      utilization: Math.round(window.utilization * 10_000) / 100,
      resets_at:
        typeof window.resetsAt === "number"
          ? new Date(window.resetsAt * 1000).toISOString()
          : null,
    };
  }
  return Object.keys(body).length ? JSON.stringify(body) : undefined;
}

/** A one-word Haiku turn with no tools, nothing saved, run off any project. */
async function runClaudeProbe(): Promise<string> {
  const binary = await resolveProvider("claude");
  const launch = await providerLaunch(binary, [
    "-p",
    "Reply with OK only.",
    "--model",
    "haiku",
    "--output-format",
    "stream-json",
    "--verbose",
    "--no-session-persistence",
    "--tools",
    "",
  ]);
  return new Promise((resolve, reject) => {
    const child = spawn(launch.command, launch.args, {
      cwd: tmpdir(),
      stdio: ["ignore", "pipe", "ignore"],
    });
    let stdout = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), CLAUDE_CODE_TIMEOUT_MS);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < 1_000_000) stdout += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve(stdout);
    });
  });
}
