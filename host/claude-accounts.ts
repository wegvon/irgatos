import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,80}$/;
const SESSION_ID = /^[A-Za-z0-9_-]+$/;

export function isNamedAccountId(id: unknown): id is string {
  return typeof id === "string" && id !== "default" && ACCOUNT_ID.test(id);
}

/** Where named provider logins live. On a Mac this is the desktop's own
 * folder, so a local host runs with the profiles the user signed in to there. */
export function providerAccountsRoot(): string {
  if (process.env.IRGAT_PROVIDER_ACCOUNTS_DIR)
    return process.env.IRGAT_PROVIDER_ACCOUNTS_DIR;
  return process.platform === "darwin"
    ? join(homedir(), "Library", "Application Support", "com.irgatos.desktop", "provider-accounts")
    : join(homedir(), ".irgat-host", "provider-accounts");
}

/** The config directory Claude Code uses for an account (see harness.rs). */
export function claudeConfigDir(accountId?: string, create = false): string {
  if (!accountId || accountId === "default")
    return process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  if (!isNamedAccountId(accountId)) throw new Error("Invalid provider account id");
  const dir = join(providerAccountsRoot(), "claude", accountId);
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Environment overrides that scope a Claude child to a named account.
 * `null` values are removed from the inherited environment. */
export function claudeAccountEnv(accountId: string): Record<string, string | null> {
  const dir = claudeConfigDir(accountId, true);
  return {
    // Claude scopes its config and its macOS Keychain credential to these.
    CLAUDE_CONFIG_DIR: dir,
    CLAUDE_SECURESTORAGE_CONFIG_DIR: dir,
    ANTHROPIC_API_KEY: null,
    ANTHROPIC_AUTH_TOKEN: null,
    CLAUDE_CODE_OAUTH_TOKEN: null,
  };
}

async function transcriptPath(
  providerSessionId: string,
  accountId?: string,
): Promise<string | null> {
  const root = join(claudeConfigDir(accountId), "projects");
  const projects = await readdir(root).catch(() => [] as string[]);
  for (const project of projects) {
    const candidate = join(root, project, `${providerSessionId}.jsonl`);
    if (await stat(candidate).then((info) => info.isFile(), () => false))
      return candidate;
  }
  return null;
}

const snippet = (text: string) =>
  [...text.split(/\s+/).filter(Boolean).join(" ")].slice(0, 60).join("");

/** A prompt the user typed, or null for tool results, summaries, command
 * output and subagent traffic (mirrors `claude_prompt_text` in fs.rs). */
function promptText(record: Record<string, unknown>): string | null {
  if (record.type !== "user") return null;
  if (record.isSidechain === true || record.isMeta === true || record.isCompactSummary === true)
    return null;
  const content = (record.message as { content?: unknown } | undefined)?.content;
  let text: string;
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    if (content.some((part) => (part as { type?: unknown })?.type === "tool_result"))
      return null;
    text = content
      .map((part) => (part as { text?: unknown })?.text)
      .filter((part): part is string => typeof part === "string")
      .join("\n");
  } else return null;
  return text.trimStart().startsWith("<local-command-") ? null : text;
}

/** Copies a Claude conversation into a new one beside it, ending before the
 * prompt after the first `keepTurns`, as the desktop's
 * `claude_fork_transcript` does. Returns the new id, or null when the
 * transcript is missing or its turns do not line up. */
export async function forkClaudeTranscript(input: {
  providerSessionId: string;
  providerAccountId?: string;
  keepTurns?: number;
  nextPrompt?: string;
}): Promise<string | null> {
  if (!SESSION_ID.test(input.providerSessionId))
    throw new Error("Invalid Claude provider session id");
  const source = await transcriptPath(input.providerSessionId, input.providerAccountId);
  if (!source) return null;
  const forkId = randomUUID();
  const hint = input.nextPrompt ? snippet(input.nextPrompt) : "";
  const out: string[] = [];
  let prompts = 0;
  let cut = false;
  for (const line of (await readFile(source, "utf8")).split("\n")) {
    if (!line.trim()) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      // A torn last line is the only kind a live writer leaves behind.
      continue;
    }
    const text = promptText(record);
    if (text !== null) {
      prompts += 1;
      if (input.keepTurns !== undefined && prompts > input.keepTurns) {
        if (hint && !snippet(text).includes(hint)) return null;
        cut = true;
        break;
      }
    }
    if (typeof record.sessionId === "string") record.sessionId = forkId;
    out.push(JSON.stringify(record));
  }
  if (input.keepTurns !== undefined && !cut && prompts !== input.keepTurns) return null;
  if (!out.length) return null;
  const target = join(source, "..", `${forkId}.jsonl`);
  const partial = `${target}.partial`;
  await writeFile(partial, `${out.join("\n")}\n`, { mode: 0o600 });
  await rename(partial, target).catch(async (error) => {
    await rm(partial, { force: true });
    throw error;
  });
  return forkId;
}
