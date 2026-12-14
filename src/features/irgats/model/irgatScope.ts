import { invoke } from "@tauri-apps/api/core";
import type { Block } from "../../sessions/model/session";
import { irgatSessionIds, type Irgat, type IrgatSecretAccess } from "./irgat";
import {
  appCliChain,
  heredocAppCall,
  isReadOnlySshCommand,
  sshLocalText,
  unquoted,
} from "./shellSteps";

/**
 * What an Irgat's sessions may reach. Rust enforces it on every app action
 * (code search, boards, notes, ideas, Feed, Reminders, tools, the vault,
 * mail); the page keeps it in sync. A chat that belongs to no Irgat has no
 * scope and works as it always did.
 */
export type IrgatScope = {
  irgatId: string;
  /** Asistan, the main Irgat that coordinates every project. */
  isChief: boolean;
  projects: string[];
  /** tools.* and servers.*: every server and account the user has. */
  allowTools: boolean;
  /** feed.*; the Feed's collector is allowed by Rust on its own. */
  allowFeed: boolean;
  /** reminders.* (Apple Reminders); Asistan always may. */
  allowReminders: boolean;
  /** Its own workspace folder, once known: inside its scope too. */
  ownWorkspace?: string;
  /** Vault secrets it may use; unset follows `allowTools` (Rust decides). */
  secretAccess?: IrgatSecretAccess;
  /** May fill the user's 1Password logins; unset follows `allowTools`. */
  allowOnePassword?: boolean;
};

type ScopedIrgat = Pick<
  Irgat,
  | "id"
  | "projects"
  | "allowTools"
  | "toolsAccess"
  | "allowFeed"
  | "allowReminders"
  | "secretAccess"
  | "allowOnePassword"
>;

/**
 * The chief reaches everything. An ops Irgat with no projects keeps the
 * server tools it is for; a project specialist does without them.
 */
export function irgatScopeOf(
  irgat: ScopedIrgat,
  chiefId: string | undefined,
): IrgatScope {
  const isChief = !!chiefId && irgat.id === chiefId;
  const ownWorkspace = cachedIrgatWorkspaceDir(irgat.id);
  return {
    irgatId: irgat.id,
    isChief,
    projects: [...irgat.projects],
    allowTools: isChief || irgatToolsAllowed(irgat),
    allowFeed: isChief || irgat.allowFeed === true,
    allowReminders: isChief || irgat.allowReminders === true,
    ...(ownWorkspace ? { ownWorkspace } : {}),
    ...(irgat.secretAccess !== undefined ? { secretAccess: irgat.secretAccess } : {}),
    ...(typeof irgat.allowOnePassword === "boolean"
      ? { allowOnePassword: irgat.allowOnePassword }
      : {}),
  };
}

/** The Settings switch's state: its own choice, else on only for ops Irgats. */
export function irgatToolsAllowed(
  irgat: Pick<Irgat, "projects" | "allowTools" | "toolsAccess">,
): boolean {
  if (typeof irgat.allowTools === "boolean") return irgat.allowTools;
  if (irgat.toolsAccess === "all") return true;
  if (irgat.toolsAccess === "none") return false;
  return irgat.projects.length === 0;
}

const inTauri = () =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** Each Irgat's own `<app data>/irgats/<id>/workspace`, once Rust named it. */
const workspaceDirs = new Map<string, string>();

export function rememberIrgatWorkspaceDir(irgatId: string, dir: string | undefined): void {
  const trimmed = dir?.trim();
  if (trimmed) workspaceDirs.set(irgatId, trimmed);
  else workspaceDirs.delete(irgatId);
}

export function cachedIrgatWorkspaceDir(irgatId: string): string | undefined {
  return workspaceDirs.get(irgatId);
}

export function clearCachedIrgatWorkspaceDirsForTest(): void {
  workspaceDirs.clear();
  home = undefined;
}

/** The user's home folder, so `~/…` in a step can be checked. */
let home: string | undefined;

export function rememberHomeDir(dir: string | undefined): void {
  home = dir?.trim().replace(/\/+$/, "") || undefined;
}

/** The home folder Rust named, else the one an Irgat workspace sits in. */
export function cachedHomeDir(): string | undefined {
  if (home) return home;
  for (const dir of workspaceDirs.values()) {
    const found = dir.match(/^\/Users\/[^/]+(?=\/)/)?.[0];
    if (found) return found;
  }
  return undefined;
}

const comparable = (path: string | undefined) =>
  path?.trim().replace(/\\/g, "/").replace(/\/+$/, "");

/**
 * `cwd` when it is this Irgat's own workspace folder, never a fallback such
 * as the home folder: the folder Rust named once known, else a path shaped
 * like one.
 */
export function irgatWorkspacePath(irgatId: string, cwd: string | undefined): string | undefined {
  const path = comparable(cwd);
  if (!path) return undefined;
  const known = comparable(cachedIrgatWorkspaceDir(irgatId));
  const own = known ? path === known : path.endsWith(`/irgats/${irgatId}/workspace`);
  return own ? cwd?.trim() : undefined;
}

/**
 * Every Irgat and the chats it owns, whenever the roster changes; retried,
 * and reported when it still fails. A chat Rust does not know runs as a
 * plain chat, so every Irgat turn also binds its own session right before
 * it reaches the provider and does not start when that fails
 * (sessionController): a lost sync never lets a turn run unscoped.
 */
export async function syncIrgatScopes(
  irgats: readonly Irgat[],
  chiefId: string | undefined,
  retryDelaysMs: readonly number[] = [1_000, 5_000],
): Promise<void> {
  if (!inTauri()) return;
  const live = new Set(irgats.map((irgat) => irgat.id));
  for (const id of workspaceDirs.keys()) if (!live.has(id)) workspaceDirs.delete(id);
  if (!home)
    await invoke<string>("home_dir")
      .then(rememberHomeDir)
      .catch(() => undefined);
  // Known before the entries go out, so Rust scopes each workspace too.
  await Promise.all(
    irgats
      .filter((irgat) => !workspaceDirs.has(irgat.id))
      .map((irgat) =>
        invoke<string>("irgat_workspace_dir", { irgatId: irgat.id })
          .then((dir) => rememberIrgatWorkspaceDir(irgat.id, dir))
          .catch(() => undefined),
      ),
  );
  const entries = irgats.map((irgat) => ({
    ...irgatScopeOf(irgat, chiefId),
    sessionIds: irgatSessionIds(irgat),
  }));
  for (let attempt = 0; ; attempt++) {
    try {
      await invoke("irgat_scope_sync", { entries });
      return;
    } catch (error) {
      if (attempt >= retryDelaysMs.length) {
        console.error("Irgat project scopes could not be saved", error);
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
    }
  }
}

/**
 * Binds a session to its Irgat right before its turn: a habit run, a task,
 * a group seat or a chat the Irgat started.
 */
export async function bindIrgatSessionScope(
  sessionId: string,
  irgat: ScopedIrgat,
  chiefId: string | undefined,
): Promise<void> {
  if (!inTauri()) return;
  await invoke("irgat_scope_set_session", {
    sessionId,
    scope: { ...irgatScopeOf(irgat, chiefId), updatedAtMs: 0 },
  });
}

/** Forgets a session that is gone: a finished seat, a deleted chat. */
export async function removeIrgatSessionScope(sessionId: string): Promise<void> {
  if (!inTauri()) return;
  await invoke("irgat_scope_remove_session", { sessionId });
}

/**
 * A path in the one form scopes compare, as Rust's `normalize_project`: a
 * local path with `.`/`..` resolved, a remote one (`host:/path`,
 * `remote://…`) as written; no trailing slash, no case.
 */
function normalizedPath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed.startsWith("/")) return trimmed.replace(/\/+$/, "").toLowerCase();
  const parts: string[] = [];
  for (const part of trimmed.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`.toLowerCase();
}

/**
 * `path` is one of `roots` or inside one, or in a root's `<root>-worktrees`
 * folder (as `worktrees.rs` names it); without case (macOS folders).
 */
export function withinProjects(path: string, roots: readonly string[]): boolean {
  if (!path.trim()) return false;
  const key = normalizedPath(path);
  return roots.some((root) => {
    const base = normalizedPath(root);
    if (!base || base === "/") return false;
    return [base, `${base}-worktrees`].some(
      (dir) => key === dir || key.startsWith(`${dir}/`),
    );
  });
}

/** `~` and `~/…` under the home folder; unchanged when it is not known. */
export function expandHome(path: string, homeDir = cachedHomeDir()): string {
  const trimmed = path.trim();
  if (!homeDir || !/^~(?:\/|$)/.test(trimmed)) return trimmed;
  return `${homeDir}${trimmed.slice(1)}`;
}

/** Scratch folders any agent may use. */
const SCRATCH_ROOTS = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders"];

/**
 * Whether a project specialist's step touches a path outside its projects,
 * its own workspace and the scratch folders: another project, or anything
 * else on the Mac. Relative paths are inside the project it runs in. An
 * Irgat with no projects is an ops Irgat, and is not limited here.
 */
export function outsideAssignedProjects(
  paths: readonly string[],
  assignedProjects: readonly string[],
  ownWorkspaceDir?: string,
  homeDir = cachedHomeDir(),
): boolean {
  if (!assignedProjects.length) return false;
  const roots = [
    ...assignedProjects,
    ...(ownWorkspaceDir ? [ownWorkspaceDir] : []),
    ...SCRATCH_ROOTS,
  ];
  return paths.some((path) => {
    const trimmed = expandHome(path, homeDir);
    // Another user's `~name`, or a home folder not known yet.
    if (trimmed.startsWith("~")) return true;
    return trimmed.startsWith("/") && !withinProjects(trimmed, roots);
  });
}

/** The projects a step runs against, as the habit and rule checks see them. */
export type IrgatPathScope = {
  assignedProjects?: readonly string[];
  ownWorkspace?: string;
  isChief?: boolean;
};

/** The files a step names, as its agent reported them. */
export function stepPaths(block: Block): string[] {
  if (block.tool?.paths?.length) return block.tool.paths;
  return block.tool?.preview?.path ? [block.tool.preview.path] : [];
}

/** Where programs and the app's own CLI live: running them reads no project. */
const PROGRAM_ROOTS = [
  "/usr",
  "/bin",
  "/sbin",
  "/opt/homebrew",
  "/opt/local",
  "/Applications",
  // Not all of /Library: Keychains, Preferences and Application Support hold data.
  "/Library/Frameworks",
  "/Library/Developer",
  "/System",
  "/dev",
];

/** Toolchains under the home folder: running them reads no project either. */
const HOME_PROGRAM_ROOTS = ["~/.cargo/bin", "~/.local/bin", "~/.bun/bin", "~/.nvm"];

function programRoots(homeDir = cachedHomeDir()): string[] {
  return [
    ...PROGRAM_ROOTS,
    ...HOME_PROGRAM_ROOTS,
    ...(homeDir ? HOME_PROGRAM_ROOTS.map((root) => expandHome(root, homeDir)) : []),
  ];
}

/** Programs whose first quoted argument is a pattern or script, not a file. */
const SCRIPT_PROGRAMS = /^(?:grep|egrep|fgrep|rg|awk|gawk|sed|jq)$/;
/** Programs that only print their words: they open no file they are given. */
const WORD_PROGRAMS = /^(?:echo|printf)$/;
/** An option whose value is another pattern or script. */
const SCRIPT_OPTION = /^(?:-e|--expression|--regexp)$/;
/** Options whose quoted value is a file even for curl. */
const FILE_OPTION = /^(?:-[oTK]|--(?:output|upload-file|config))$/;
/** A redirect: what follows it is a file whatever the program. */
const REDIRECT = /^\d*(?:[<>]+|>&)$/;

/**
 * The command with the quoted patterns and scripts of grep, rg, awk, sed and
 * jq (the first one, and any after `-e`), the words of echo and printf,
 * curl's quoted URLs and data, and any `--grep="…"` blanked: `awk '/error/'`
 * or `grep "/api/v1"` name no file. A quoted redirect target, any later
 * quoted argument of those programs, and a curl value that is a path
 * (`/…`, `~…`, `@…`) are kept, since those are files.
 */
function patternsBlanked(command: string): string {
  let program: string | undefined;
  let expectProgram = true;
  let scriptSeen = false;
  let previous = "";
  let out = "";
  const token = /'[^']*'|"(?:[^"\\]|\\.)*"|[;&|\n()]+|\s+|[^\s'";&|\n()]+/g;
  for (const [text] of command.matchAll(token)) {
    if (/^\s+$/.test(text)) {
      out += text;
      continue;
    }
    const after = previous;
    previous = text;
    if (/^[;&|\n()]+$/.test(text)) {
      expectProgram = true;
      program = undefined;
      out += text;
      continue;
    }
    const quoted = /^['"]/.test(text);
    if (expectProgram && !quoted) {
      // `VAR=x cmd`, `sudo cmd`, `env cmd` lead to the program itself.
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(text) || /^(?:sudo|env|command|time)$/.test(text)) {
        out += text;
        continue;
      }
      program = text.split("/").pop()!.toLowerCase();
      expectProgram = false;
      scriptSeen = false;
      out += text;
      continue;
    }
    expectProgram = false;
    if (!quoted) {
      // `--grep="/fix"` written as one word.
      out += text.replace(/^(--grep=)(['"]).*\2$/, "$1$2$2");
      continue;
    }
    // Double quotes still run `$(…)` and backticks: what those read is real.
    if (text[0] === '"' && /\$\(|`/.test(text)) {
      out += text;
      continue;
    }
    const blanked = `${text[0]}${text[0]}`;
    const body = text.slice(1, -1);
    let blank = false;
    if (REDIRECT.test(after) || /[<>]$/.test(after)) blank = false;
    else if (/--grep=?$/.test(after)) blank = true;
    else if (program && SCRIPT_PROGRAMS.test(program)) {
      blank = SCRIPT_OPTION.test(after) || !scriptSeen;
      scriptSeen = true;
    } else if (program && WORD_PROGRAMS.test(program)) blank = true;
    else if (program === "curl") blank = !FILE_OPTION.test(after) && !/^[/~@]/.test(body);
    out += blank ? blanked : text;
  }
  return out;
}

/**
 * Absolute and `~` paths written in a shell command, quoted or not, leaving
 * out the patterns and words in `patternsBlanked`.
 * shortcut: `$HOME/…` and relative `../` escapes are not read; a stricter
 * guard would need a shell parser.
 */
export function commandPaths(command: string): string[] {
  const found: string[] = [];
  // `@/file` is curl's data file.
  const pattern = /(?:^|[\s'"=(<>|;&@])(~(?=[/\s'"]|$)[^\s'"`;|&<>()]*|\/[^\s'"`;|&<>()]+)/g;
  for (const match of patternsBlanked(command).matchAll(pattern)) found.push(match[1]);
  return found;
}

/** The command a shell step runs, not a label some agents show instead. */
function shellCommand(block: Block): string | undefined {
  const kind = block.tool?.kind;
  if (kind !== "execute" && kind !== "shell") return undefined;
  const preview = block.tool?.preview;
  return (preview?.kind === "shell" && preview.title) || block.tool?.title || block.text;
}

/**
 * What of a shell command names this Mac's files: the app CLI's JSON and a
 * read-only SSH check's remote side are data, not local paths.
 */
function localText(command: string): string {
  const bare = command.replace(/^Bash:\s*/i, "").trim();
  if (isReadOnlySshCommand(bare)) return sshLocalText(bare);
  if (appCliChain(bare)) return unquoted(heredocAppCall(bare) ?? bare);
  return command;
}

/** Whether a step leaves the projects a non-chief Irgat was given. */
export function stepOutsideScope(block: Block, scope: IrgatPathScope | undefined): boolean {
  if (!scope || scope.isChief) return false;
  const projects = scope.assignedProjects ?? [];
  if (outsideAssignedProjects(stepPaths(block), projects, scope.ownWorkspace)) return true;
  const command = shellCommand(block);
  if (!command || !projects.length) return false;
  const roots = programRoots();
  const named = commandPaths(localText(command)).filter(
    (path) => !withinProjects(expandHome(path), roots),
  );
  return outsideAssignedProjects(named, projects, scope.ownWorkspace);
}
