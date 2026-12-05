import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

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

type Credentials = { accessToken: string; expiresAt?: number };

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
  return token ? { accessToken: token } : undefined;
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
): Promise<ClaudeUsageFetch> {
  const creds = await readCredentials(env);
  if (!creds)
    return {
      status: "unavailable",
      httpStatus: null,
      body: null,
      error: "Claude is not signed in on this machine",
    };
  if (creds.expiresAt != null && now >= creds.expiresAt)
    return usageError(401);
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
