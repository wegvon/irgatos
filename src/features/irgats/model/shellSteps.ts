/**
 * How the app reads a shell step an unattended Irgat run asks about: which
 * calls are its own app CLI, and which SSH checks only look. Shared by the
 * habit decisions and the project scope check.
 */

/** The app action a shell command calls, as in `irgatos app sessions.list`. */
export function appCliAction(command: string): string | undefined {
  return command.match(/(?:^|[\s"'/])app\s+([a-z]+\.[A-Za-z]+)\b/)?.[1];
}

/**
 * `<app call> --input - <<'EOF'` with the JSON after it and the delimiter
 * alone on the last line. A quoted delimiter makes the shell expand nothing
 * in between, so that text is data, however it reads: this returns the
 * call's own line, or undefined when the command is anything else.
 */
export function heredocAppCall(command: string): string | undefined {
  const match = command.match(
    /^([^\n]*?)\s*<<-?\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\2[ \t]*\n([\s\S]*)$/,
  );
  if (!match) return undefined;
  const [, head, , delimiter, rest] = match;
  const lines = rest.replace(/\n+$/, "").split("\n");
  // The shell ends the data at the first line that is the delimiter, so one
  // inside it would turn what follows into commands.
  if (lines.pop() !== delimiter) return undefined;
  if (lines.some((line) => line.trim() === delimiter)) return undefined;
  if (!/\s--input\s+-(?:\s|$)/.test(head) || !appCliAction(head)) return undefined;
  // Nothing may ride along on the call's own line either.
  if (/[;&|`<>]|\$\(/.test(singleQuotesBlanked(head))) return undefined;
  return head;
}

/** The command with single-quoted text blanked: the shell expands none of it. */
export function singleQuotesBlanked(command: string): string {
  return command.replace(/'[^']*'/g, "''");
}

/**
 * Quieting or merging error output changes nothing, and agents add it out
 * of habit; it is taken off before looking for anything chained, also right
 * before a `;`, `|` or `&` that follows it.
 */
export const HARMLESS_REDIRECT = /\s+2>\s*(?:&1|\/dev\/null)(?=\s|$|[;|&])/g;

/** The command a step runs, without the "Bash: " label the desktop shows. */
export function shellStepText(command: string): string {
  return command.replace(/^\s*Bash:\s*/i, "").trim();
}

/** Anything that would let one command run another after it. */
export const SHELL_CHAINING = /[;&|`<>\n\r]|\$\(/;

/**
 * Whether a command chains another to it, not counting what is inside
 * single quotes (the shell expands none of it) or quieted error output.
 */
export function chainsCommands(command: string): boolean {
  return SHELL_CHAINING.test(singleQuotesBlanked(command).replace(HARMLESS_REDIRECT, ""));
}

/** Read-only filters a call's output may be piped into. */
export const SAFE_PIPE_FILTER =
  /^(?:head|tail|grep|egrep|fgrep|rg|wc|sort|uniq|cut|tr|jq|awk|sed(?!\s+.*(?:-i\b|--in-place)))\b/i;

const READ_ONLY_PIPE_NAME = /^(?:head|tail|grep|egrep|fgrep|wc|cut|tr|jq)\b|^rg\b(?!.*--pre\b)/i;

/**
 * Per filter: how many words it takes that are not files, its flags that
 * take a value, and its flags that read files or the disk.
 */
type PipeOperands = { words: number; valued: RegExp; reads?: RegExp };
const GREP: PipeOperands = {
  words: 1,
  valued: /^-[eABCmd]$|^--(?:regexp|max-count|context|after-context|before-context|label|color|colour)$/,
  reads: /^-[A-Za-z]*[frR]|^--(?:file|recursive|dereference-recursive|directories)\b/,
};
const PIPE_OPERANDS: Record<string, PipeOperands> = {
  head: { words: 0, valued: /^-[nc]$|^--(?:lines|bytes)$/ },
  tail: { words: 0, valued: /^-[nc]$|^--(?:lines|bytes)$/, reads: /^-[A-Za-z]*[fF]|^--follow\b/ },
  wc: { words: 0, valued: /^$/, reads: /^--files0-from\b/ },
  cut: { words: 0, valued: /^-[bcdf]$|^--(?:bytes|characters|delimiter|fields|output-delimiter)$/ },
  // Two character sets, never files.
  tr: { words: 2, valued: /^$/ },
  grep: GREP,
  egrep: GREP,
  fgrep: GREP,
  rg: {
    words: 1,
    valued: /^-[eABCmMgtTrj]$|^--(?:regexp|max-count|context|after-context|before-context|glob|iglob|type|type-not|replace|max-columns|color|colors|threads)$/,
    reads: /^-[A-Za-z]*f|^--(?:file|files|ignore-file|pre|follow)\b/,
  },
  jq: {
    words: 1,
    valued: /^--(?:arg|argjson|indent)$/,
    reads: /^-[A-Za-z]*[fL]|^--(?:from-file|slurpfile|rawfile|args|jsonargs)\b/,
  },
};

/**
 * Whether a filter reads only what is piped in: no file operands
 * (`head ~/.ssh/id_rsa`, `grep x /etc/passwd`) and no flag that reads one.
 */
function readsOnlyStdin(segment: string): boolean {
  const words = segment.match(/'[^']*'|"[^"]*"|\S+/g) ?? [];
  const spec = PIPE_OPERANDS[(words[0] ?? "").toLowerCase()];
  if (!spec) return false;
  let operands = 0;
  let patternGiven = false;
  let options = true;
  for (let i = 1; i < words.length; i++) {
    const word = words[i];
    if (options && word === "--") {
      options = false;
      continue;
    }
    if (options && /^-./.test(word)) {
      if (spec.reads?.test(word)) return false;
      if (/^-e$|^--regexp$/.test(word.split("=")[0])) patternGiven = true;
      // `-n 5` takes the next word; `-n5` and `--lines=5` carry their own.
      if (spec.valued.test(word)) i++;
      // jq's `--arg name value` takes two.
      if (/^--arg(?:json)?$/.test(word)) i++;
      continue;
    }
    operands++;
  }
  return operands <= spec.words - (patternGiven ? 1 : 0);
}

/**
 * Filters that can only read what is piped in: no awk or sed (`system()`,
 * `w file`), no sort or uniq (`-o file`, an output file), no rg `--pre`
 * (runs a program), and no file to read (`| head ~/.ssh/id_rsa`). Look-only
 * runs and an SSH check's local side use these.
 */
export const READ_ONLY_PIPE_FILTER = {
  test: (segment: string) =>
    READ_ONLY_PIPE_NAME.test(segment.trim()) && readsOnlyStdin(segment.trim()),
};

/**
 * The command with its quoted text blanked out. Quoted arguments are data —
 * the JSON an app CLI call carries, an echo's words — so nothing a command
 * only mentions may be read as something it runs.
 */
export function unquoted(command: string): string {
  return command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, '""');
}

/** `ssh` where a command starts, never one named inside a quoted argument. */
export const SSH_COMMAND = /(?:^|[;&|])\s*(?:sudo\s+)?ssh\b/i;

const READ_ONLY_REMOTE_SEGMENT = new RegExp(
  [
    String.raw`^(?:cd\s+[^\s;&|<>]+|echo\b.*|printf\b.*|true)$`,
    String.raw`^(?:df|du|free|uptime|uname|hostname|date|nproc|lscpu|lsblk|findmnt|swapon|ps|who|w|last|stat|ls|cat|head|tail|wc|grep|egrep|fgrep|rg|awk|sort|uniq|cut|tr|jq|readlink|realpath|which|id|whoami)\b`,
    String.raw`^sed\b(?!.*(?:(?:^|\s)-[a-zA-Z]*i|--in-place))`,
    String.raw`^top\s+.*-b.*-n\s*1\b`,
    String.raw`^(?:ss|ip\s+(?:addr|a|route|r|link))\b`,
    String.raw`^docker\s+(?:ps|images|info|version|inspect|logs|stats\s+--no-stream|system\s+df|network\s+ls|volume\s+ls)\b`,
    String.raw`^docker\s+compose\s+(?:ps|logs|ls|config|images|top|version)\b`,
    String.raw`^systemctl\s+(?:status|is-active|is-enabled|is-failed|list-units|list-timers|show)\b`,
    String.raw`^journalctl\b(?!.*(?:--vacuum|--rotate|--flush))`,
    String.raw`^zpool\s+(?:status|list|iostat|get)\b`,
    String.raw`^zfs\s+(?:list|get)\b`,
    String.raw`^(?:qm|pct)\s+(?:list|status|config)\b`,
    String.raw`^(?:pvesh\s+get|pveversion|pvecm\s+status|pvesm\s+status)\b`,
    String.raw`^proxmox-backup-manager\s+(?:datastore|snapshot|verify-job|sync-job)\s+list\b`,
    String.raw`^ufw\s+status\b`,
  ].join("|"),
  "i",
);

/** SSH options that run a local command or replace the remote one. */
const UNSAFE_SSH_OPTION =
  /(?:^|\s)-o\s*["']?(?:ProxyCommand|LocalCommand|PermitLocalCommand|KnownHostsCommand|RemoteCommand)\b/i;

/** A word a read-only `for` loop may walk over: plain text, no expansion. */
const FOR_HEAD = /^for\s+[A-Za-z_][A-Za-z0-9_]*\s+in(?:\s+[\w./:@%+=,-]+)+$/;

/**
 * Remote segments, read-only one by one, with `for v in a b; do …; done`
 * loops around some of them; the loop itself changes nothing.
 */
function readOnlyRemoteSegments(segments: readonly string[]): boolean {
  let depth = 0;
  let expectDo = false;
  for (const raw of segments) {
    let segment = raw;
    if (expectDo) {
      if (!/^do(?:\s|$)/.test(segment)) return false;
      expectDo = false;
      segment = segment.slice(2).trim();
      if (!segment) continue;
    }
    if (FOR_HEAD.test(segment)) {
      depth++;
      expectDo = true;
      continue;
    }
    if (segment === "done") {
      if (!depth--) return false;
      continue;
    }
    const withoutSudo = segment.replace(/^sudo\s+(?:-[a-zA-Z]+\s+)*/, "");
    if (!READ_ONLY_REMOTE_SEGMENT.test(withoutSudo)) return false;
  }
  return depth === 0 && !expectDo;
}

const SSH_FLAG = /^-[46qnTN]+$/;
const SSH_FLAG_WITH_VALUE = /^-[oJipl]$/;

/** An option array holding nothing but plain SSH options and their values. */
function safeSshOptions(options: string): boolean {
  if (/[;&|<>`$()'"\\{}*?]/.test(options)) return false;
  const words = options.trim().split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    if (SSH_FLAG.test(words[i])) continue;
    const value = words[i + 1];
    if (!SSH_FLAG_WITH_VALUE.test(words[i]) || !value || value.startsWith("-")) return false;
    i++;
  }
  return !UNSAFE_SSH_OPTION.test(` ${options}`);
}

/**
 * `J=(-o … -J bastion -i ~/.ssh/key); ssh "${J[@]}" host '…'`, bare or in
 * `bash -c '…'`, as the plain `ssh -o … host '…'` it runs; undefined when the
 * command is anything else.
 */
function sshArrayUnwrapped(command: string): string | undefined {
  let text = command.trim();
  const wrapped = text.match(/^(?:ba|z)?sh\s+-l?c\s+'([^']*)'$/);
  if (wrapped) text = wrapped[1].trim();
  const match = text.match(/^([A-Za-z_][A-Za-z0-9_]*)=\(([^()]*)\)\s*;\s*([\s\S]+)$/);
  if (!match) return undefined;
  const [, name, options, rest] = match;
  if (!safeSshOptions(options)) return undefined;
  const use = new RegExp(String.raw`^ssh\s+"?\$\{${name}\[@\]\}"?(?=\s)`);
  if (!use.test(rest)) return undefined;
  return rest.replace(use, `ssh ${options.trim().replace(/\s+/g, " ")}`);
}

/**
 * True only when a shell command is a single `ssh ... <target> '<remote>'`
 * inspection whose remote segments are strictly read-only (no writes,
 * redirects, subshells, restarts or unknown commands). Its options may come
 * from a plain option array, and its remote side may loop with `for`.
 */
export function isReadOnlySshCommand(command: string): boolean {
  const bare = shellStepText(command);
  const cleaned = (sshArrayUnwrapped(bare) ?? bare).replace(HARMLESS_REDIRECT, "").trim();
  if (!/^ssh\s+/i.test(cleaned)) return false;
  // Pull the quoted remote command (single or double quotes) after the ssh
  // target; an `-o` value may be quoted too.
  const match = cleaned.match(
    /^ssh(?:\s+(?:-o\s*(?:"[^"]*"|'[^']*')|-[A-Za-z0-9]+(?:\s+[^\s'"]+)?|\S+@\S+|[^\s'"]+))+\s+('([^']*)'|"([^"]*)")(.*)$/,
  );
  if (!match) return bareRemoteSsh(cleaned);
  const options = cleaned.slice(0, cleaned.length - match[1].length - match[4].length);
  if (UNSAFE_SSH_OPTION.test(options)) return false;
  const remote = (match[2] ?? match[3] ?? "").trim();
  const trailing = (match[4] ?? "").trim();
  if (!remote) return false;
  // Any trailing shell operators outside the SSH call may only pipe to read-only filters.
  if (trailing) {
    if (!trailing.startsWith("|")) return false;
    const pipes = trailing
      .slice(1)
      .split("|")
      .map((part) => part.trim());
    if (
      pipes.some(
        (part) =>
          !part ||
          /[;&`<>\n\r]|\$\(/.test(part) ||
          !READ_ONLY_PIPE_FILTER.test(part),
      )
    )
      return false;
  }
  const remoteCleaned = remote.replace(HARMLESS_REDIRECT, "");
  if (/[<>`]|\$\(/.test(remoteCleaned)) return false;
  const segments = remoteCleaned
    .split(/\s*(?:&&|\|\||;|\||\n)\s*/)
    .map((segment) => segment.trim())
    .filter(Boolean);
  if (!segments.length) return false;
  return readOnlyRemoteSegments(segments);
}

/** SSH flags that take a value, and flags that stand alone. */
const SSH_VALUE_FLAG = /^-[oJiplEcmbDLRW]$/;
const SSH_BARE_FLAGS = /^-[46qnTNtvACGKkMsVXxYy]+$/;

/**
 * `ssh [options] host <one word>`, as in `ssh box uptime`: a single
 * read-only command with nothing after it.
 */
function bareRemoteSsh(command: string): boolean {
  if (UNSAFE_SSH_OPTION.test(command)) return false;
  const words = command.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  if (words.shift()?.toLowerCase() !== "ssh") return false;
  const positional: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (positional.length) positional.push(word);
    else if (SSH_BARE_FLAGS.test(word)) continue;
    else if (SSH_VALUE_FLAG.test(word)) {
      if (!words[i + 1]) return false;
      i++;
    } else if (/^-o\S/.test(word)) continue;
    else if (word.startsWith("-")) return false;
    else positional.push(word);
  }
  if (positional.length !== 2) return false;
  const [target, remote] = positional;
  if (/['"]/.test(target) || !/^[A-Za-z][\w.-]*$/.test(remote)) return false;
  return readOnlyRemoteSegments([remote]);
}

/**
 * The part of a read-only SSH check that is about this Mac: the remote
 * command is the server's, and `-i ~/.ssh/<key>` (or its expanded
 * `/Users/<name>/.ssh/<key>`) is only the key it uses.
 */
export function sshLocalText(command: string): string {
  return unquoted(shellStepText(command)).replace(
    /(^|[\s(])-i\s*(?:~|\$HOME|\/Users\/[^/\s]+)\/\.ssh\/[^\s;&|<>()]+/g,
    "$1",
  );
}

/** Quoted text masked character for character, so positions still match. */
function quotesMasked(command: string): string {
  return command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, (quoted) =>
    `${quoted[0]}${"_".repeat(quoted.length - 2)}${quoted[0]}`,
  );
}

/** Where this app's CLI lives, as Rust reported it; the bundled path by default. */
const appCliPaths = new Set(["/Applications/Irgatos.app/Contents/MacOS/irgat"]);

export function rememberAppCliPath(path: string): void {
  if (path.trim()) appCliPaths.add(path.trim());
}

/**
 * The app CLI itself, quoted or not: the path the app reported, or its bare
 * name found on PATH. Never another path with that name, such as a
 * `./irgat` script the run wrote.
 */
function isAppCliProgram(word: string): boolean {
  const bare = word.replace(/^(["'])(.*)\1$/, "$2");
  return /^irgat(?:os)?$/.test(bare) || appCliPaths.has(bare);
}

/**
 * The app actions a command makes when it makes nothing else: one call, or
 * several joined by `;` or `&&`, each by the app CLI's path or a variable
 * bound to it (`A=/Applications/Irgatos.app/Contents/MacOS/irgat; $A app …`).
 * Quietened error output and pipes into read-only filters may ride along.
 * Its JSON is the call's data, so what it says there — `ssh`, a file it
 * names — is not what the shell runs. Never a message that goes out.
 */
export function appCliChain(
  command: string,
  /** What its output may be piped into; look-only runs pass READ_ONLY_PIPE_FILTER. */
  pipeFilter: { test(segment: string): boolean } = SAFE_PIPE_FILTER,
): string[] | undefined {
  const bare = shellStepText(command);
  const heredoc = heredocAppCall(bare);
  const line = (heredoc ?? bare)
    .replace(HARMLESS_REDIRECT, "")
    // A failing call stops nothing else.
    .replace(/\s*\|\|\s*true\s*$/, "");
  // Double quotes still expand $(...) and backticks.
  if (/`|\$\(/.test(singleQuotesBlanked(line))) return undefined;
  const masked = quotesMasked(line);
  if (/[<>\n\r]|\|\||(?<!&)&(?!&)/.test(masked)) return undefined;
  const bound = new Set<string>();
  const actions: string[] = [];
  let start = 0;
  const parts: [string, string][] = [];
  for (const sep of masked.matchAll(/;|&&/g)) {
    parts.push([line.slice(start, sep.index), masked.slice(start, sep.index)]);
    start = sep.index + sep[0].length;
  }
  parts.push([line.slice(start), masked.slice(start)]);
  for (const [index, [raw, rawMasked]] of parts.entries()) {
    const part = raw.trim();
    if (!part) continue;
    // `cd <dir> &&` first: the scope check still reads the folder, so it
    // may not be quoted (quoted text is blanked as data).
    if (index === 0 && parts.length > 1 && /^cd\s+[^\s'"`$;&|<>()]+$/.test(part)) continue;
    const assignment = part.match(/^([A-Za-z_][A-Za-z0-9_]*)=(\S+)$/);
    if (assignment && isAppCliProgram(assignment[2])) {
      bound.add(assignment[1]);
      continue;
    }
    // The call, then what it pipes into, split where the shell splits.
    const pieces: string[] = [];
    let from = 0;
    for (const pipe of rawMasked.matchAll(/\|/g)) {
      pieces.push(raw.slice(from, pipe.index));
      from = pipe.index + 1;
    }
    pieces.push(raw.slice(from));
    const [call, ...pipes] = pieces.map((piece) => piece.trim());
    if (pipes.some((pipe) => !pipeFilter.test(pipe))) return undefined;
    const parsed = call.match(/^("[^"]*"|'[^']*'|\S+)\s+app\s+([a-z]+\.[A-Za-z]+)(?=\s|$)/);
    if (!parsed) return undefined;
    const variable = parsed[1].match(/^("?)\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?\1$/);
    if (!(variable ? bound.has(variable[2]) : isAppCliProgram(parsed[1]))) return undefined;
    if (parsed[2] === "mail.send") return undefined;
    actions.push(parsed[2]);
  }
  if (!actions.length || (heredoc && parts.length > 1)) return undefined;
  return actions;
}
