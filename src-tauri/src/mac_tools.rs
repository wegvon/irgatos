//! The user's own command-line tools, for agents, without handing them the
//! keys to change anything:
//!
//! - `tools.list`: which of the known tools are installed on this Mac;
//! - `tools.run`: one of those tools with arguments that only read (list,
//!   get, logs, status ...). Irgatos checks the words itself, runs the
//!   program without a shell, and scrubs what comes back. Anything that
//!   would change, deploy, pay or reveal a secret is refused here; that work
//!   goes through the agent's own shell, where the user approves each step.
//!   The Cloudflare tools (wrangler, cloudflared) are the exception: their
//!   changes run here too, but only after the user approves the exact
//!   command on a card in the chat (once, or for that tool in the chat);
//! - `servers.check`: whether websites answer, how fast, and when their
//!   HTTPS certificate runs out;
//! - `servers.health`: a fixed, read-only look at a server over SSH (uptime,
//!   disk, memory, containers, failed services).
//!
//! Without an approval all four only read, so look-only habits may use them.

use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

pub const AGENT_ACTIONS: [&str; 4] = ["tools.list", "tools.run", "servers.check", "servers.health"];

/// A tool agents may read with, and how to tell reading from changing.
pub struct Tool {
    pub id: &'static str,
    pub program: &'static str,
    pub label: &'static str,
    pub what: &'static str,
    /// Words of which at least one must be in the command (`list`, `get`).
    read: &'static [&'static str],
    /// Words that change something, start something, or show a secret.
    blocked: &'static [&'static str],
    /// Flags refused anywhere in the command (before any `=`).
    blocked_flags: &'static [&'static str],
    pub example: &'static [&'static str],
    /// What Settings runs to see whether the tool is signed in. Only the
    /// exit code and a short error are shown, never the output.
    check: &'static [&'static str],
    /// Commands that keep running or wait for a browser sign-in, refused even
    /// with approval. Matched against the first two words before any flag.
    never: &'static [&'static str],
    /// Whether a command that changes something may run once the user
    /// approves it in the chat, instead of being refused.
    approve: bool,
}

/// What a command does, as far as tools.run can tell.
#[derive(Debug, PartialEq)]
pub enum Access {
    Read,
    /// Changes something; runs only after the user approves it. Holds the
    /// word that made it a change.
    Write(String),
}

/// Common words that change things, for tools whose commands are not known
/// word for word.
const CHANGING: &[&str] = &[
    "create",
    "delete",
    "remove",
    "rm",
    "update",
    "set",
    "start",
    "stop",
    "restart",
    "deploy",
    "redeploy",
    "cancel",
    "add",
    "sync",
    "trigger",
    "apply",
    "push",
    "run",
    "exec",
    "login",
    "logout",
    "auth",
    "authenticate",
    "edit",
    "move",
    "reset",
    "kill",
    "env",
    "secret",
    "secrets",
    "token",
    "tokens",
    "config",
    "rollback",
    "reload",
    "cleanup",
    "clean",
    "prune",
    "import",
    "export",
    "upload",
    "install",
    "uninstall",
    "enable",
    "disable",
    "rename",
    "scale",
    "shell",
    "ssh",
    "open",
    "init",
];

pub const TOOLS: &[Tool] = &[
    Tool {
        id: "coolify",
        program: "coolify",
        label: "Coolify",
        what: "Servers, projects, apps, databases, services and deployments on Coolify.",
        read: &["list", "get", "logs", "domains", "current", "version", "executions"],
        blocked: &[
            "env", "create", "update", "delete", "start", "stop", "restart", "move", "add",
            "remove", "cancel", "trigger", "sync", "set-token", "set-default", "use", "config",
            "context", "cloud-token", "private-key", "private-keys", "key", "keys", "uuid",
            "name", "batch", "validate", "completion", "hetzner", "digitalocean", "vultr",
            "settings", "delete-execution",
        ],
        blocked_flags: &["-s", "--show-sensitive", "--token"],
        example: &["app", "list", "--format", "json"],
        check: &["server", "list", "--format", "json"],
        never: &[],
        approve: false,
    },
    Tool {
        id: "dokploy",
        program: "dokploy",
        label: "Dokploy",
        what: "Projects, applications and deployments on Dokploy.",
        read: &[
            "list", "ls", "get", "show", "info", "status", "logs", "view", "inspect", "describe",
            "version", "whoami", "health", "ps", "one", "all",
        ],
        blocked: CHANGING,
        blocked_flags: &["--token", "--api-key"],
        example: &["project", "list"],
        check: &[],
        never: &[],
        approve: false,
    },
    Tool {
        id: "wrangler",
        program: "wrangler",
        label: "Cloudflare (wrangler)",
        what: "Cloudflare Workers, Pages, D1, KV and R2. Reads run at once; deploys, secrets, KV/R2/D1 writes and deletes run after the user approves them in the chat.",
        read: &["list", "whoami", "info", "get", "status"],
        blocked: &[
            "deploy", "publish", "delete", "create", "put", "rollback", "secret", "login",
            "logout", "tail", "dev", "init", "execute", "upload", "bulk", "generate", "apply",
            "update", "rename", "setup", "cancel", "reset", "export", "import", "promote",
            "upgrade", "mount",
        ],
        blocked_flags: &["--remote-binding-token"],
        example: &["deployments", "list"],
        check: &["whoami"],
        never: &["login", "logout", "dev", "tail", "init", "setup", "upgrade", "docs", "complete"],
        approve: true,
    },
    Tool {
        id: "cloudflared",
        program: "cloudflared",
        label: "Cloudflare tunnels",
        what: "Cloudflare Tunnels. Reads run at once; creating, routing, deleting and tunnel tokens run after the user approves them in the chat. tunnel run does not run here.",
        read: &["list", "info", "version"],
        blocked: &[
            "run", "create", "delete", "route", "login", "cleanup", "token", "service", "update",
            "proxy-dns", "access", "tail", "diag",
        ],
        blocked_flags: &["--cred-file", "--credentials-file"],
        example: &["tunnel", "list"],
        check: &["tunnel", "list"],
        never: &["run", "login", "update", "service", "proxy-dns", "access", "tail", "diag"],
        approve: true,
    },
    Tool {
        id: CF,
        program: CF,
        label: "Cloudflare (cf)",
        what: "Cloudflare's own CLI for its whole API: zones, DNS records, rules, cache, certificates, Zero Trust, Workers, R2, D1, KV. Reads run at once; everything that changes something runs after the user approves it in the chat.",
        read: &["list", "get", "whoami", "search", "schema"],
        blocked: &[],
        blocked_flags: &[],
        example: &["zones", "list"],
        check: &["auth", "whoami"],
        never: &[],
        approve: true,
    },
    Tool {
        id: "tailscale",
        program: "tailscale",
        label: "Tailscale",
        what: "Which of the user's devices are online on the tailnet.",
        read: &["status", "version", "ip", "netcheck", "whois"],
        blocked: &[
            "up", "down", "set", "login", "logout", "serve", "funnel", "cert", "file", "ssh",
            "switch", "update", "lock", "drive", "web", "nc", "configure", "debug", "bugreport",
            "syspolicy", "suggest", "exit-node",
        ],
        blocked_flags: &["--authkey", "--auth-key"],
        example: &["status", "--json"],
        check: &["status"],
        never: &[],
        approve: false,
    },
    Tool {
        id: "stripe",
        program: "stripe",
        label: "Stripe",
        what: "Stripe payments, balance, customers, invoices and events, read only. Add --live for live data; without it Stripe answers from test mode.",
        read: &["list", "retrieve", "get", "version", "search"],
        blocked: &[
            "post", "delete", "create", "update", "cancel", "capture", "confirm", "pay", "void",
            "finalize", "finalize_invoice", "send", "send_invoice", "mark_uncollectible",
            "reject", "approve", "close", "login", "logout", "config", "listen", "trigger",
            "fixtures", "samples", "serve", "logs", "open", "completion", "feedback", "plugin",
            "terminal", "apps", "attach", "detach", "verify", "reverse", "expire",
            "increment_authorization", "apply_customer_balance", "resume", "release",
            "refund", "payout", "transfer", "topup",
        ],
        blocked_flags: &["-d", "--data", "--api-key", "--stripe-account", "-H", "--header"],
        example: &["charges", "list", "--limit", "10", "--live"],
        check: &["get", "/v1/balance"],
        never: &[],
        approve: false,
    },
    Tool {
        id: "treg",
        program: "treg",
        label: "treg (tools registry)",
        what: "The user's treg registry: catalog of third-party API tools, their prices, balance and the call log. Paid calls (treg call) do not run here.",
        read: &["balance", "search", "get", "ls", "audit", "version", "catalog", "list", "calls", "runs", "health"],
        blocked: &[
            "call", "request", "login", "logout", "topup", "upload", "add", "secret", "host",
            "run", "cli", "with", "serve", "shell", "invite", "accept", "use", "create", "join",
            "review", "feedback", "update", "onboard", "mcp", "install", "init", "bootstrap",
            "connect", "oauth", "access", "agent-new", "config", "scan", "setup", "start",
            "setup-local-run", "remove", "delete", "rm",
        ],
        blocked_flags: &["--token", "--data", "--file", "--upload"],
        example: &["catalog", "search", "send an SMS"],
        check: &["balance", "--json"],
        never: &[],
        approve: false,
    },
    Tool {
        id: "gh",
        program: "gh",
        label: "GitHub (gh)",
        what: "GitHub pull requests, issues, Actions runs and releases, read only.",
        read: &["list", "view", "status", "checks", "diff"],
        blocked: &[
            "api", "create", "edit", "merge", "close", "reopen", "delete", "comment", "review",
            "rerun", "cancel", "watch", "auth", "secret", "variable", "ssh-key", "gpg-key",
            "config", "extension", "alias", "codespace", "clone", "fork", "sync", "download",
            "upload", "lock", "unlock", "transfer", "pin", "unpin", "ready", "checkout",
            "develop", "archive", "unarchive", "rename", "set-default", "enable", "disable",
            "browse", "token", "copilot",
        ],
        blocked_flags: &["--web", "-w"],
        example: &["run", "list", "--limit", "5"],
        check: &["auth", "status"],
        never: &[],
        approve: false,
    },
];

/// Tools Settings shows beside the ones agents read with.
pub const OTHER_TOOLS: [(&str, &str, &str, &[&str]); 3] = [
    (
        "op",
        "1Password (op)",
        "Logins agents fill into the browser with secrets.login {\"onePassword\":true}.",
        &["account", "list"],
    ),
    (
        "gitleaks",
        "gitleaks",
        "Checks agents' commits for passwords and keys.",
        &["version"],
    ),
    (
        "supabase",
        "Supabase CLI",
        "Supabase projects: SQL, migrations, functions. Agents query hosted projects with --remote and change them only after the user says yes.",
        &["projects", "list"],
    ),
];

pub fn tool(id: &str) -> Option<&'static Tool> {
    TOOLS.iter().find(|tool| tool.id == id)
}

const MAX_ARGS: usize = 32;
const MAX_ARG_CHARS: usize = 300;

/// Why these arguments are not a plain read, if they are not. A change the
/// user may approve counts too: it does not run without them.
#[cfg(test)]
pub fn refusal(tool: &Tool, args: &[String]) -> Option<String> {
    match access(tool, args) {
        Ok(Access::Read) => None,
        Ok(Access::Write(word)) => Some(format!(
            "\"{word}\" changes something; it runs only after the user approves it in the chat"
        )),
        Err(reason) => Some(reason),
    }
}

/// Whether these arguments read or change, or why they cannot run at all.
pub fn access(tool: &Tool, args: &[String]) -> Result<Access, String> {
    if args.len() > MAX_ARGS || args.iter().any(|a| a.chars().count() > MAX_ARG_CHARS) {
        return Err(format!(
            "At most {MAX_ARGS} arguments of {MAX_ARG_CHARS} characters"
        ));
    }
    if args
        .iter()
        .any(|a| a.chars().any(|c| c == '\0' || c == '\n' || c == '\r'))
    {
        return Err("Arguments cannot hold line breaks".into());
    }
    if tool.id == CF {
        let leading: Vec<&str> = args
            .iter()
            .take_while(|a| !a.starts_with('-'))
            .map(String::as_str)
            .collect();
        if let Some(never) = CF_NEVER.iter().find(|never| leading.starts_with(never)) {
            return Err(format!(
                "\"cf {}\" keeps running, waits for a browser sign-in or changes the CLI itself, so tools.run never runs it. Ask the user to run it in their own terminal.",
                never.join(" ")
            ));
        }
        return Ok(cf_access(args, &cf_commands()));
    }
    let help = args
        .iter()
        .any(|a| matches!(a.as_str(), "--help" | "-h" | "help" | "--version" | "-v"));
    for arg in args.iter().filter(|a| a.starts_with('-')) {
        let flag = arg.split('=').next().unwrap_or(arg);
        if tool.blocked_flags.contains(&flag) {
            return Err(format!("{flag} is not allowed in tools.run"));
        }
    }
    // The command itself: the words before the first flag, so a flag's
    // value (`--env dev`) is not taken for a command.
    let leading: Vec<String> = args
        .iter()
        .take_while(|a| !a.starts_with('-'))
        .take(2)
        .map(|a| a.to_ascii_lowercase())
        .collect();
    if let Some(word) = leading.iter().find(|w| tool.never.contains(&w.as_str())) {
        return Err(format!(
            "\"{word}\" keeps running or waits for a browser sign-in, so tools.run never runs it. Ask the user to run it in their own terminal."
        ));
    }
    let words: Vec<String> = args
        .iter()
        .filter(|a| !a.starts_with('-'))
        .map(|a| a.to_ascii_lowercase())
        .collect();
    if tool.approve {
        if help {
            return Ok(Access::Read);
        }
        if let Some(word) = words.iter().find(|w| tool.blocked.contains(&w.as_str())) {
            return Ok(Access::Write(word.clone()));
        }
        if words.iter().any(|w| tool.read.contains(&w.as_str())) {
            return Ok(Access::Read);
        }
        let word = words
            .first()
            .cloned()
            .unwrap_or_else(|| tool.id.to_string());
        return Ok(Access::Write(word));
    }
    if let Some(word) = words.iter().find(|w| tool.blocked.contains(&w.as_str())) {
        return Err(format!(
            "\"{word}\" changes something or shows a secret, so tools.run does not run it. tools.run only reads ({}). If the user wants this done, ask them in this chat first and run it in your own shell, where they approve it.",
            tool.read.join(", ")
        ));
    }
    if help || words.iter().any(|w| tool.read.contains(&w.as_str())) {
        return Ok(Access::Read);
    }
    Err(format!(
        "tools.run only reads: the command must include one of {}, or --help.",
        tool.read.join(", ")
    ))
}

/// Cloudflare's own CLI. Its commands are generated from the API, thousands
/// of them, so what reads comes from the list the CLI ships, not from words.
pub const CF: &str = "cf";

/// Commands that keep running, wait for a browser or change the CLI itself.
const CF_NEVER: [&[&str]; 22] = [
    &["dev"],
    &["complete"],
    &["update"],
    &["init"],
    &["migrate"],
    &["access"],
    &["auth", "login"],
    &["auth", "logout"],
    &["auth", "create"],
    &["auth", "delete"],
    &["auth", "activate"],
    &["auth", "deactivate"],
    &["cli", "telemetry"],
    &["containers", "ssh"],
    &["containers", "build"],
    &["containers", "push"],
    &["observability", "tail"],
    &["tunnels", "run"],
    &["tunnels", "login"],
    &["tunnels", "tail"],
    &["tunnels", "quick-start"],
    &["tunnels", "diag"],
];

/// Words in a reading command that mean its answer is a secret or a file.
const CF_GUARDED: [&str; 7] = [
    "token",
    "secrets",
    "credentials",
    "keys",
    "download",
    "export",
    "curl",
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CfCommand {
    full_path: Vec<String>,
    category: String,
    #[serde(default)]
    http_method: Option<String>,
}

#[derive(Deserialize)]
struct CfCommands {
    commands: Vec<CfCommand>,
}

/// Every cf command that only reads, by its words ("dns records list").
type CfReads = HashSet<String>;

fn cf_reads(json: &str) -> CfReads {
    let Ok(list) = serde_json::from_str::<CfCommands>(json) else {
        return CfReads::new();
    };
    list.commands
        .into_iter()
        .filter(|c| match c.http_method.as_deref() {
            Some(method) => method == "GET",
            None => c.category == "read",
        })
        .filter(|c| {
            let kv = c
                .full_path
                .first()
                .is_some_and(|w| w == "kv" || w == "tags");
            !c.full_path
                .iter()
                .any(|w| CF_GUARDED.contains(&w.as_str()) && !(kv && w == "keys"))
        })
        .map(|c| c.full_path.join(" "))
        .collect()
}

/// The reading commands of the installed cf, read again when it is updated.
/// Empty when cf is missing or its list is: every command then asks first.
fn cf_commands() -> std::sync::Arc<CfReads> {
    type Cached = Option<(
        PathBuf,
        Option<std::time::SystemTime>,
        std::sync::Arc<CfReads>,
    )>;
    static CACHE: Mutex<Cached> = Mutex::new(None);
    let Some(list) = installed(CF)
        .and_then(|bin| Some(bin.parent()?.parent()?.join("dist/_meta/commands.json")))
    else {
        return Default::default();
    };
    let changed = std::fs::metadata(&list).and_then(|m| m.modified()).ok();
    let Ok(mut cache) = CACHE.lock() else {
        return Default::default();
    };
    if let Some((path, at, reads)) = cache.as_ref() {
        if path == &list && at == &changed {
            return reads.clone();
        }
    }
    let reads = std::sync::Arc::new(
        std::fs::read_to_string(&list)
            .map(|json| cf_reads(&json))
            .unwrap_or_default(),
    );
    *cache = Some((list, changed, reads.clone()));
    reads
}

/// A cf command reads when the words before its first flag start with one
/// of the reading commands. Anything else waits for the user.
fn cf_access(args: &[String], reads: &CfReads) -> Access {
    let leading: Vec<&str> = args
        .iter()
        .take_while(|a| !a.starts_with('-'))
        .map(String::as_str)
        .collect();
    let help = args
        .iter()
        .any(|a| matches!(a.as_str(), "--help" | "-h" | "--version"));
    if help && !args.iter().any(|a| a == "--") {
        return Access::Read;
    }
    let read = (1..=leading.len()).any(|n| reads.contains(&leading[..n].join(" ")));
    if read {
        Access::Read
    } else {
        Access::Write(leading.last().copied().unwrap_or(CF).to_string())
    }
}

/// An SSH destination as written in ~/.ssh/config or user@host, nothing that
/// ssh would read as an option.
pub fn ssh_host_ok(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 120
        && !host.starts_with('-')
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '@' | ':'))
}

/// What servers.health runs on the server. It only reads.
pub const HEALTH_SCRIPT: &str = "echo '## host'; hostname; uptime; \
echo '## disk'; df -hP 2>/dev/null | head -25; \
echo '## memory'; (free -m 2>/dev/null || vm_stat 2>/dev/null | head -10); \
echo '## containers'; (docker ps --format '{{.Names}}\t{{.Status}}' 2>/dev/null | head -60 || true); \
echo '## stopped containers'; (docker ps -a --filter status=exited --format '{{.Names}}\t{{.Status}}' 2>/dev/null | head -30 || true); \
echo '## failed services'; (systemctl --failed --no-legend --plain 2>/dev/null | head -20 || true)";

/// `notAfter=Jan  5 12:00:00 2027 GMT` (openssl x509 -enddate) as a Unix time.
pub fn parse_not_after(text: &str) -> Option<i64> {
    let line = text
        .lines()
        .find_map(|l| l.trim().strip_prefix("notAfter="))?;
    let parts: Vec<&str> = line.split_whitespace().collect();
    if parts.len() < 4 {
        return None;
    }
    let month = match parts[0] {
        "Jan" => 1,
        "Feb" => 2,
        "Mar" => 3,
        "Apr" => 4,
        "May" => 5,
        "Jun" => 6,
        "Jul" => 7,
        "Aug" => 8,
        "Sep" => 9,
        "Oct" => 10,
        "Nov" => 11,
        "Dec" => 12,
        _ => return None,
    };
    let day: i64 = parts[1].parse().ok()?;
    let mut clock = parts[2].split(':').map(|p| p.parse::<i64>().ok());
    let (h, m, s) = (clock.next()??, clock.next()??, clock.next()??);
    let year: i64 = parts[3].parse().ok()?;
    if !(1..=31).contains(&day) || year < 1970 {
        return None;
    }
    Some(days_from_civil(year, month, day) * 86_400 + h * 3600 + m * 60 + s)
}

/// Days since 1970-01-01 for a proleptic Gregorian date.
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Host and port of an http(s) URL the agent wants checked.
pub fn check_target(raw: &str) -> Result<(String, String, u16, bool), String> {
    let with_scheme = if raw.contains("://") {
        raw.trim().to_string()
    } else {
        format!("https://{}", raw.trim())
    };
    let url = url::Url::parse(&with_scheme).map_err(|_| format!("{raw} is not a web address"))?;
    let https = match url.scheme() {
        "https" => true,
        "http" => false,
        other => {
            return Err(format!(
                "{raw}: only http and https addresses ({other} given)"
            ))
        }
    };
    let host = url
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| format!("{raw} has no host"))?
        .to_string();
    let port = url
        .port_or_known_default()
        .unwrap_or(if https { 443 } else { 80 });
    Ok((url.to_string(), host, port, https))
}

pub struct Captured {
    pub code: Option<i32>,
    pub timed_out: bool,
    pub stdout: String,
    pub stderr: String,
}

const READ_LIMIT: u64 = 1024 * 1024;

/// Sign-in variables a tool reads from the user's terminal profile. An app
/// opened from Finder never sees them, so the tool would look signed out.
fn terminal_sign_in(program: &str) -> &'static [&'static str] {
    match program {
        "wrangler" | "cloudflared" | "cf" | "cloudflare" => &[
            "CLOUDFLARE_API_TOKEN",
            "CLOUDFLARE_ACCOUNT_ID",
            "CLOUDFLARE_API_KEY",
            "CLOUDFLARE_EMAIL",
        ],
        _ => &[],
    }
}

/// Runs a program without a shell, with the user's terminal environment,
/// optional input, and a deadline that stops everything it started.
pub fn capture(
    program: &Path,
    args: &[String],
    cwd: Option<&Path>,
    input: Option<Vec<u8>>,
    timeout: Duration,
) -> Result<Captured, String> {
    let mut command = Command::new(program);
    crate::harness::apply_gui_env(&mut command);
    let name = program
        .file_stem()
        .and_then(|n| n.to_str())
        .unwrap_or_default();
    // Forwarded tokens and keys, taken out of whatever the tool prints.
    let mut hidden: Vec<String> = Vec::new();
    for key in terminal_sign_in(name) {
        let value = match std::env::var(key) {
            Ok(value) => value,
            Err(_) => {
                let Some(value) = crate::harness::login_shell_env(key) else {
                    continue;
                };
                command.env(key, &value);
                value
            }
        };
        if (key.ends_with("_TOKEN") || key.ends_with("_KEY")) && value.len() >= 8 {
            hidden.push(value);
        }
    }
    command
        .args(args)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(cwd) = cwd.filter(|c| c.is_dir()) {
        command.current_dir(cwd);
    }
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    let name = program
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut child = command
        .spawn()
        .map_err(|e| format!("Could not start {name}: {e}"))?;
    if let (Some(bytes), Some(mut stdin)) = (input, child.stdin.take()) {
        std::thread::spawn(move || {
            let _ = stdin.write_all(&bytes);
        });
    }
    let drain = |stream: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            if let Some(mut stream) = stream {
                let _ = (&mut stream).take(READ_LIMIT).read_to_end(&mut bytes);
                let _ = std::io::copy(&mut stream, &mut std::io::sink());
            }
            String::from_utf8_lossy(&bytes).into_owned()
        })
    };
    let stdout = drain(
        child
            .stdout
            .take()
            .map(|s| Box::new(s) as Box<dyn Read + Send>),
    );
    let stderr = drain(
        child
            .stderr
            .take()
            .map(|s| Box::new(s) as Box<dyn Read + Send>),
    );
    let started = Instant::now();
    let (code, timed_out) = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            break (status.code(), false);
        }
        if started.elapsed() >= timeout {
            #[cfg(unix)]
            if let Ok(pid) = i32::try_from(child.id()) {
                // SAFETY: signals the group this child leads; no memory involved.
                unsafe {
                    libc::kill(-pid, libc::SIGKILL);
                }
            }
            let _ = child.kill();
            let _ = child.wait();
            break (None, true);
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    let clean = |mut text: String| {
        for value in &hidden {
            if text.contains(value.as_str()) {
                text = text.replace(value.as_str(), "[hidden]");
            }
        }
        text
    };
    Ok(Captured {
        code,
        timed_out,
        stdout: clean(stdout.join().unwrap_or_default()),
        stderr: clean(stderr.join().unwrap_or_default()),
    })
}

/// The end of a long output, which usually says how it went.
pub fn clip(text: &str, max: usize) -> (String, bool) {
    let count = text.chars().count();
    if count <= max {
        return (text.to_string(), false);
    }
    (text.chars().skip(count - max).collect(), true)
}

/// An installed program, found the way the user's terminal finds it.
pub fn installed(program: &str) -> Option<PathBuf> {
    crate::harness::resolve_gui_binary(program)
        .filter(|path| path.is_absolute())
        .and_then(|path| std::fs::canonicalize(path).ok())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RunInput {
    tool: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    timeout_seconds: Option<u64>,
    #[serde(default)]
    max_chars: Option<usize>,
    /// What the program reads on stdin, for an approved change only (the
    /// value of `wrangler secret put`). Never shown on the card or in output.
    #[serde(default)]
    input: Option<String>,
}

/// How long an approved change may run, and how many at once: each holds
/// one of the control service's few threads.
const WRITE_TIMEOUT: u64 = 180;
const MAX_WRITES: usize = 2;
const MAX_INPUT_CHARS: usize = 16_384;
/// The command line the card shows; longer ones are refused, so the user
/// always sees all of what they approve.
const MAX_SHOWN: usize = 600;

/// The user's answers on change approvals. In memory only, so a restart asks
/// again.
#[derive(Default)]
struct Approvals {
    /// Open cards: approval id -> (chat, tool, command key).
    open: HashMap<String, (String, &'static str, String)>,
    /// One run of exactly this command in this chat: (chat, command key).
    once: HashSet<(String, String)>,
    /// Every change by this tool for the rest of the chat: (chat, tool).
    chat: HashSet<(String, &'static str)>,
    running: usize,
}

fn approvals() -> &'static Mutex<Approvals> {
    static APPROVALS: OnceLock<Mutex<Approvals>> = OnceLock::new();
    APPROVALS.get_or_init(Default::default)
}

fn command_key(tool: &Tool, args: &[String], input: Option<&str>) -> String {
    // The stdin value is part of what was approved, but only as a digest.
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    std::hash::Hash::hash(&input, &mut hasher);
    let digest = std::hash::Hasher::finish(&hasher);
    format!("{}\0{}\0{digest:x}", tool.id, args.join("\0"))
}

/// The command as the user reads it on the card.
fn shown(tool: &Tool, args: &[String]) -> String {
    let mut line = tool.program.to_string();
    for arg in args {
        line.push(' ');
        if arg.is_empty()
            || arg
                .chars()
                .any(|c| c.is_whitespace() || "'\"\\$`;&|<>(){}*?!#~".contains(c))
        {
            line.push('\'');
            line.push_str(&arg.replace('\'', "'\\''"));
            line.push('\'');
        } else {
            line.push_str(arg);
        }
    }
    line
}

enum Gate {
    Go,
    Ask { approval_id: String },
}

/// Takes the user's approval for this change, or opens a card for it.
fn gate(approvals: &mut Approvals, session: &str, tool: &'static Tool, key: &str) -> Gate {
    if approvals.chat.contains(&(session.to_string(), tool.id)) {
        return Gate::Go;
    }
    if approvals
        .once
        .remove(&(session.to_string(), key.to_string()))
    {
        return Gate::Go;
    }
    // A retry while the card is still open points at the same card.
    if let Some((id, _)) = approvals
        .open
        .iter()
        .find(|(_, (s, _, k))| s == session && k == key)
    {
        return Gate::Ask {
            approval_id: id.clone(),
        };
    }
    let id = format!("tool-{}", uuid::Uuid::new_v4().simple());
    approvals
        .open
        .insert(id.clone(), (session.to_string(), tool.id, key.to_string()));
    Gate::Ask { approval_id: id }
}

/// The user's answer on a change approval card.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ToolApprovalInput {
    approval_id: String,
    session_id: String,
    /// "once", "chat" or "deny".
    answer: String,
}

fn approve_core(approvals: &mut Approvals, input: &ToolApprovalInput) -> Result<(), String> {
    let (session, tool, key) = approvals
        .open
        .get(&input.approval_id)
        .filter(|(session, _, _)| *session == input.session_id)
        .cloned()
        .ok_or("This approval is no longer open (Irgatos may have restarted). Ask the agent to try again.")?;
    match input.answer.as_str() {
        "once" => {
            approvals.once.insert((session, key));
        }
        "chat" => {
            approvals.chat.insert((session, tool));
        }
        "deny" => {}
        _ => return Err("answer takes once, chat or deny".into()),
    }
    approvals.open.remove(&input.approval_id);
    Ok(())
}

#[tauri::command]
pub fn tools_approve(input: ToolApprovalInput) -> Result<(), String> {
    let mut approvals = approvals().lock().map_err(|_| "Approvals unavailable")?;
    approve_core(&mut approvals, &input)
}

/// Frees a running change's slot however the run ends.
struct WriteSlot;

impl Drop for WriteSlot {
    fn drop(&mut self) {
        if let Ok(mut approvals) = approvals().lock() {
            approvals.running = approvals.running.saturating_sub(1);
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CheckInput {
    urls: Vec<String>,
    #[serde(default)]
    certificates: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct HealthInput {
    host: String,
}

fn list() -> Value {
    let tools: Vec<Value> = TOOLS
        .iter()
        .map(|tool| {
            json!({
                "tool": tool.id,
                "label": tool.label,
                "installed": installed(tool.program).is_some(),
                "what": tool.what,
                "reads": tool.read,
                "changesWithApproval": tool.approve,
                "example": {"tool": tool.id, "args": tool.example},
            })
        })
        .collect();
    json!({
        "tools": tools,
        "note": "tools.run runs an installed tool with arguments that only read. Tools with changesWithApproval (wrangler, cloudflared, cf) also run changes (deploy, secret put, KV/R2/D1 writes, DNS records, deletes, tunnel create/route/delete) once the user approves the exact command on a card in the chat: the first call returns approval_pending, you end your turn, and retry the same call after they answer. For Cloudflare, cf covers its whole API (zones, DNS records, rules, cache, settings: `cf cli search <task>` finds the command, `cf <command> --help` its options), wrangler the Workers projects with a wrangler config, and cloudflared tunnels: use these, never the Cloudflare dashboard in a browser, and never ask the user for an API token. Signed-in state is the tool's own; if a call says it is not logged in, tell the user which tool to sign in to. servers.check checks websites, servers.health looks at a server over SSH.",
    })
}

fn run_tool(
    app: &AppHandle,
    session: &str,
    window: &str,
    cwd: &str,
    input: &Value,
) -> Result<Value, String> {
    let input: RunInput =
        serde_json::from_value(input.clone()).map_err(|e| format!("tools.run: {e}"))?;
    let tool = tool(&input.tool).ok_or_else(|| {
        format!(
            "{} is not one of the tools: {}",
            input.tool,
            TOOLS.iter().map(|t| t.id).collect::<Vec<_>>().join(", ")
        )
    })?;
    let access = access(tool, &input.args)
        .map_err(|reason| format!("Refused: {reason} Nothing was run."))?;
    let program = installed(tool.program).ok_or_else(|| {
        format!(
            "{} ({}) is not installed on this Mac",
            tool.label, tool.program
        )
    })?;
    let max = input.max_chars.unwrap_or(20_000).clamp(200, 60_000);
    let (timeout, stdin, _slot) = match &access {
        Access::Read => {
            if input.input.is_some() {
                return Err(
                    "Refused: input is only for a change the user approves. Nothing was run."
                        .into(),
                );
            }
            (
                Duration::from_secs(input.timeout_seconds.unwrap_or(30).clamp(1, 35)),
                None,
                None,
            )
        }
        Access::Write(_) => {
            let stdin = input.input.as_deref();
            if stdin.is_some_and(|text| text.chars().count() > MAX_INPUT_CHARS) {
                return Err(format!(
                    "Refused: input holds at most {MAX_INPUT_CHARS} characters. Nothing was run."
                ));
            }
            let lower: Vec<String> = input.args.iter().map(|a| a.to_ascii_lowercase()).collect();
            let has = |word: &str| lower.iter().any(|a| a == word);
            if tool.id == "wrangler"
                && has("secret")
                && has("put")
                && stdin.is_none_or(str::is_empty)
            {
                return Err("Refused: wrangler secret put reads the value from stdin; give it as \"input\". Nothing was run.".into());
            }
            let line = shown(tool, &input.args);
            if line.chars().count() > MAX_SHOWN {
                return Err(format!("Refused: a change is shown to the user in full, so its command line holds at most {MAX_SHOWN} characters. Nothing was run."));
            }
            let key = command_key(tool, &input.args, stdin);
            let slot = {
                let mut approvals = approvals().lock().map_err(|_| "Approvals unavailable")?;
                match gate(&mut approvals, session, tool, &key) {
                    Gate::Ask { approval_id } => {
                        drop(approvals);
                        return ask_approval(
                            app,
                            session,
                            window,
                            tool,
                            &approval_id,
                            &line,
                            stdin,
                        );
                    }
                    Gate::Go => {
                        if approvals.running >= MAX_WRITES {
                            // The approval stands for the retry.
                            approvals.once.insert((session.to_string(), key));
                            return Err(format!("{MAX_WRITES} approved changes are already running. Wait for them, then retry this same call. Nothing was run."));
                        }
                        approvals.running += 1;
                        WriteSlot
                    }
                }
            };
            let seconds = input.timeout_seconds.unwrap_or(120).clamp(1, WRITE_TIMEOUT);
            (
                Duration::from_secs(seconds),
                stdin.map(|t| t.as_bytes().to_vec()),
                Some(slot),
            )
        }
    };
    let done = capture(&program, &input.args, Some(Path::new(cwd)), stdin, timeout)?;
    let (mut stdout, a) = clip(&done.stdout, max);
    let (mut stderr, b) = clip(&done.stderr, max / 4);
    // The value given on stdin never comes back.
    if let Some(value) = input.input.as_deref().filter(|v| v.chars().count() >= 4) {
        stdout = stdout.replace(value, "[REDACTED]");
        stderr = stderr.replace(value, "[REDACTED]");
    }
    let mut out = json!({
        "tool": tool.id,
        "exitCode": done.code,
        "timedOut": done.timed_out,
        "stdout": stdout,
        "stderr": stderr,
        "clipped": a || b,
    });
    if let Access::Write(_) = access {
        out["changed"] = json!(true);
        out["note"] = json!("This was a change the user approved. Tell them what it did.");
    }
    Ok(out)
}

/// Puts the change on a card in the chat and tells the agent to wait.
fn ask_approval(
    app: &AppHandle,
    session: &str,
    window: &str,
    tool: &Tool,
    approval_id: &str,
    line: &str,
    stdin: Option<&str>,
) -> Result<Value, String> {
    let method = if stdin.is_some() { "+stdin" } else { "" };
    let card = json!({
        "sessionId": session,
        "requestId": uuid::Uuid::new_v4().simple().to_string(),
        "secretId": approval_id,
        "name": tool.id,
        "label": tool.label,
        "kind": "key",
        "action": "tools.run",
        "method": method,
        "target": line,
        "callId": approval_id,
    });
    app.emit_to(window, crate::secrets::APPROVAL_EVENT, &card)
        .map_err(|_| "Irgatos could not show the approval")?;
    Ok(json!({
        "status": "approval_pending",
        "command": line,
        "note": "This command changes something, so the user approves it first. They see an approval card in this chat now. End your turn; Irgatos continues you once they answer, and then you retry the same call with the same arguments. Nothing was run.",
    }))
}

fn check_one(raw: &str, certificates: bool) -> Value {
    let (url, host, port, https) = match check_target(raw) {
        Ok(target) => target,
        Err(error) => return json!({"url": raw, "ok": false, "error": error}),
    };
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(15))
        .redirects(5)
        .user_agent("Irgatos server check")
        .build();
    let started = Instant::now();
    let (status, final_url, error) = match agent.get(&url).call() {
        Ok(response) => (
            Some(response.status()),
            Some(response.get_url().to_string()),
            None,
        ),
        Err(ureq::Error::Status(code, response)) => {
            (Some(code), Some(response.get_url().to_string()), None)
        }
        Err(other) => (None, None, Some(other.to_string())),
    };
    let ms = started.elapsed().as_millis() as u64;
    let mut out = json!({
        "url": url,
        "ok": status.is_some_and(|s| s < 400),
        "status": status,
        "ms": ms,
    });
    if let Some(final_url) = final_url.filter(|f| f != &url) {
        out["finalUrl"] = json!(final_url);
    }
    if let Some(error) = error {
        out["error"] = json!(clip(&error, 300).0);
    }
    if https && certificates {
        match certificate_days(&host, port) {
            Ok(days) => out["certificateDaysLeft"] = json!(days),
            Err(error) => out["certificateError"] = json!(error),
        }
    }
    out
}

/// Days until the server's HTTPS certificate runs out, with the system's
/// openssl.
fn certificate_days(host: &str, port: u16) -> Result<i64, String> {
    let openssl = installed("openssl").ok_or("openssl is not installed")?;
    let connect = format!("{host}:{port}");
    let hello = capture(
        &openssl,
        &[
            "s_client".into(),
            "-servername".into(),
            host.into(),
            "-connect".into(),
            connect,
        ],
        None,
        Some(Vec::new()),
        Duration::from_secs(12),
    )?;
    if hello.timed_out || !hello.stdout.contains("BEGIN CERTIFICATE") {
        return Err("could not read the certificate".into());
    }
    let dates = capture(
        &openssl,
        &["x509".into(), "-noout".into(), "-enddate".into()],
        None,
        Some(hello.stdout.into_bytes()),
        Duration::from_secs(5),
    )?;
    let end = parse_not_after(&dates.stdout).ok_or("could not read the certificate's end date")?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or_default();
    Ok((end - now).div_euclid(86_400))
}

fn check(input: &Value) -> Result<Value, String> {
    let input: CheckInput =
        serde_json::from_value(input.clone()).map_err(|e| format!("servers.check: {e}"))?;
    if input.urls.is_empty() || input.urls.len() > 20 {
        return Err("servers.check takes 1-20 urls".into());
    }
    let certificates = input.certificates.unwrap_or(true);
    let handles: Vec<_> = input
        .urls
        .into_iter()
        .map(|url| std::thread::spawn(move || check_one(&url, certificates)))
        .collect();
    let results: Vec<Value> = handles
        .into_iter()
        .map(|h| {
            h.join()
                .unwrap_or_else(|_| json!({"ok": false, "error": "check failed"}))
        })
        .collect();
    let down = results.iter().filter(|r| r["ok"] != json!(true)).count();
    Ok(json!({"results": results, "down": down}))
}

fn health(input: &Value) -> Result<Value, String> {
    let input: HealthInput =
        serde_json::from_value(input.clone()).map_err(|e| format!("servers.health: {e}"))?;
    let host = input.host.trim();
    if !ssh_host_ok(host) {
        return Err("host is an SSH name from ~/.ssh/config or user@host".into());
    }
    let ssh = installed("ssh").ok_or("ssh is not installed")?;
    let args: Vec<String> = [
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=8",
        "-o",
        "LogLevel=ERROR",
        "-T",
        host,
        HEALTH_SCRIPT,
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let done = capture(&ssh, &args, None, None, Duration::from_secs(30))?;
    let (stdout, _) = clip(&done.stdout, 20_000);
    let (stderr, _) = clip(&done.stderr, 2_000);
    let note = if done.code == Some(255) {
        Some("SSH could not log in without a password prompt (BatchMode). The server needs a key in ~/.ssh/config, or its host key is not known yet; tell the user.")
    } else {
        None
    };
    Ok(json!({
        "host": host,
        "exitCode": done.code,
        "timedOut": done.timed_out,
        "report": stdout,
        "stderr": stderr,
        "note": note,
    }))
}

/// `tools.*` and `servers.*` for any agent turn running in Irgatos.
pub(crate) fn agent_action(
    app: &AppHandle,
    session: &str,
    window: &str,
    cwd: &str,
    action: &str,
    input: &Value,
) -> Result<Value, String> {
    // These reach every server and account the user has (Coolify, Stripe,
    // Cloudflare, ~/.ssh/config), so a narrow project Irgat needs a grant.
    if let Some(scope) = crate::irgat_scope::restricted_scope(app, session) {
        scope.require_tools()?;
    }
    let mut result = match action {
        "tools.list" => Ok(list()),
        "tools.run" => run_tool(app, session, window, cwd, input),
        "servers.check" => check(input),
        "servers.health" => health(input),
        _ => Err(format!("Unknown action {action}")),
    };
    match &mut result {
        Ok(value) => crate::secrets::scrub_for_model(app, value),
        Err(error) => {
            let mut text = Value::String(std::mem::take(error));
            crate::secrets::scrub_for_model(app, &mut text);
            *error = text.as_str().unwrap_or_default().to_string();
        }
    }
    result
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolStatus {
    id: String,
    label: String,
    what: String,
    installed: bool,
    /// None when not checked; true when its sign-in check passed.
    ready: Option<bool>,
    detail: Option<String>,
}

fn status_of(id: &str, label: &str, what: &str, check_args: &[&str], checking: bool) -> ToolStatus {
    let path = installed(id);
    let mut status = ToolStatus {
        id: id.into(),
        label: label.into(),
        what: what.into(),
        installed: path.is_some(),
        ready: None,
        detail: None,
    };
    let (Some(path), true, false) = (path, checking, check_args.is_empty()) else {
        return status;
    };
    let args: Vec<String> = check_args.iter().map(|s| s.to_string()).collect();
    match capture(&path, &args, None, None, Duration::from_secs(15)) {
        Ok(done) if done.code == Some(0) => {
            status.ready = Some(true);
        }
        Ok(done) => {
            status.ready = Some(false);
            let text = if done.timed_out {
                "Did not answer in 15 seconds".to_string()
            } else {
                let first = done
                    .stderr
                    .lines()
                    .chain(done.stdout.lines())
                    .map(str::trim)
                    .find(|l| !l.is_empty())
                    .unwrap_or("Not signed in")
                    .to_string();
                clip(&first, 160).0
            };
            status.detail = Some(text);
        }
        Err(error) => {
            status.ready = Some(false);
            status.detail = Some(clip(&error, 160).0);
        }
    }
    status
}

/// Settings > Irgats > Mac tools: which tools are installed and, when asked,
/// whether each is signed in.
#[tauri::command]
pub async fn mac_tools_status(app: AppHandle, check: Option<bool>) -> Result<Value, String> {
    let checking = check.unwrap_or(false);
    let handle = app.clone();
    let tools = tauri::async_runtime::spawn_blocking(move || {
        let mut jobs = Vec::new();
        for tool in TOOLS {
            jobs.push(std::thread::spawn(move || {
                status_of(tool.program, tool.label, tool.what, tool.check, checking)
            }));
        }
        for (id, label, what, args) in OTHER_TOOLS {
            jobs.push(std::thread::spawn(move || {
                status_of(id, label, what, args, checking)
            }));
        }
        let mut list: Vec<Value> = jobs
            .into_iter()
            .filter_map(|job| job.join().ok())
            .filter_map(|status| serde_json::to_value(status).ok())
            .collect();
        // Only a sign-in check carries a tool's own words; a plain lookup
        // has nothing to scrub and need not open the vault.
        if checking {
            for item in &mut list {
                crate::secrets::scrub_for_model(&handle, item);
            }
        }
        list
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(json!({
        "tools": tools,
        "commitGuard": crate::commit_guard::status(&app),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(words: &[&str]) -> Vec<String> {
        words.iter().map(|w| w.to_string()).collect()
    }

    #[test]
    fn reads_go_through_and_changes_do_not() {
        let coolify = tool("coolify").unwrap();
        assert!(refusal(coolify, &args(&["app", "list", "--format", "json"])).is_none());
        assert!(refusal(coolify, &args(&["deploy", "list"])).is_none());
        assert!(refusal(coolify, &args(&["app", "logs", "abc"])).is_none());
        assert!(refusal(coolify, &args(&["app", "restart", "abc"])).is_some());
        assert!(refusal(coolify, &args(&["app", "env", "list", "abc"])).is_some());
        assert!(refusal(coolify, &args(&["deploy", "uuid", "abc"])).is_some());
        assert!(refusal(coolify, &args(&["app", "list", "-s"])).is_some());
        assert!(refusal(coolify, &args(&["app", "list", "--token=x"])).is_some());
        assert!(refusal(coolify, &args(&["server", "add"])).is_some());

        let stripe = tool("stripe").unwrap();
        assert!(refusal(
            stripe,
            &args(&["charges", "list", "--limit", "5", "--live"])
        )
        .is_none());
        assert!(refusal(stripe, &args(&["get", "/v1/balance"])).is_none());
        assert!(refusal(stripe, &args(&["refunds", "create", "--charge", "ch_1"])).is_some());
        assert!(refusal(stripe, &args(&["post", "/v1/refunds"])).is_some());
        assert!(refusal(stripe, &args(&["get", "/v1/charges", "-d", "x=1"])).is_some());
        assert!(refusal(stripe, &args(&["config", "--list"])).is_some());

        let treg = tool("treg").unwrap();
        assert!(refusal(treg, &args(&["balance", "--json"])).is_none());
        assert!(refusal(treg, &args(&["catalog", "search", "send sms"])).is_none());
        assert!(refusal(treg, &args(&["call", "openai/chat"])).is_some());
        assert!(refusal(treg, &args(&["scan"])).is_some());

        let gh = tool("gh").unwrap();
        assert!(refusal(gh, &args(&["run", "list"])).is_none());
        assert!(refusal(gh, &args(&["pr", "checks", "12"])).is_none());
        assert!(refusal(gh, &args(&["pr", "merge", "12"])).is_some());
        assert!(refusal(gh, &args(&["api", "repos/x/y"])).is_some());

        let cloudflared = tool("cloudflared").unwrap();
        assert!(refusal(cloudflared, &args(&["tunnel", "list"])).is_none());
        assert!(refusal(cloudflared, &args(&["tunnel", "token", "x"])).is_some());

        let dokploy = tool("dokploy").unwrap();
        assert!(refusal(dokploy, &args(&["project", "list"])).is_none());
        assert!(refusal(dokploy, &args(&["application", "deploy"])).is_some());
        assert!(refusal(dokploy, &args(&["whatever"])).is_some());
        assert!(refusal(dokploy, &args(&["--help"])).is_none());
    }

    #[test]
    fn line_breaks_and_long_commands_are_refused() {
        let gh = tool("gh").unwrap();
        assert!(refusal(gh, &args(&["pr", "list\nrm -rf"])).is_some());
        let many: Vec<String> = (0..40).map(|_| "list".to_string()).collect();
        assert!(refusal(gh, &many).is_some());
    }

    #[test]
    fn ssh_hosts_cannot_be_options() {
        assert!(ssh_host_ok("prod-1"));
        assert!(ssh_host_ok("root@10.0.0.5"));
        assert!(!ssh_host_ok("-oProxyCommand=evil"));
        assert!(!ssh_host_ok("host;rm"));
        assert!(!ssh_host_ok("a b"));
        assert!(!ssh_host_ok(""));
    }

    #[test]
    fn reads_certificate_end_dates() {
        // 2027-01-05 12:00:00 UTC
        assert_eq!(
            parse_not_after("notAfter=Jan  5 12:00:00 2027 GMT\n"),
            Some(1_799_150_400)
        );
        assert_eq!(
            parse_not_after("notAfter=Feb 29 00:00:00 2028 GMT"),
            Some(1_835_395_200)
        );
        assert_eq!(parse_not_after("nothing"), None);
    }

    #[test]
    fn check_targets_take_bare_hosts() {
        let (url, host, port, https) = check_target("idealhosting.net").unwrap();
        assert_eq!(url, "https://idealhosting.net/");
        assert_eq!(
            (host.as_str(), port, https),
            ("idealhosting.net", 443, true)
        );
        let (_, _, port, https) = check_target("http://panel.example.com:8000/x").unwrap();
        assert_eq!((port, https), (8000, false));
        assert!(check_target("file:///etc/passwd").is_err());
    }

    #[test]
    fn cf_reads_what_its_own_list_calls_a_read() {
        let reads = cf_reads(
            r#"{"commands":[
            {"fullPath":["zones","list"],"category":"read","httpMethod":"GET"},
            {"fullPath":["dns","records","list"],"category":"read","httpMethod":"GET"},
            {"fullPath":["dns","records","create"],"category":"create","httpMethod":"POST"},
            {"fullPath":["dns","records","delete"],"category":"delete","httpMethod":"DELETE"},
            {"fullPath":["dns","records","export"],"category":"action","httpMethod":"GET"},
            {"fullPath":["radar","http","summary"],"category":"action","httpMethod":"GET"},
            {"fullPath":["tunnels","token","get"],"category":"read","httpMethod":"GET"},
            {"fullPath":["kv","keys","list"],"category":"read","httpMethod":"GET"},
            {"fullPath":["stream","keys","list"],"category":"read","httpMethod":"GET"},
            {"fullPath":["auth","whoami"],"category":"read"},
            {"fullPath":["deploy"],"category":"action"}
            ]}"#,
        );
        let is = |list: &[&str]| cf_access(&args(list), &reads);
        assert_eq!(
            is(&["zones", "list", "--name", "example.com"]),
            Access::Read
        );
        assert_eq!(
            is(&["dns", "records", "list", "--zone", "example.com"]),
            Access::Read
        );
        assert_eq!(is(&["radar", "http", "summary"]), Access::Read);
        assert_eq!(is(&["kv", "keys", "list"]), Access::Read);
        assert_eq!(is(&["auth", "whoami"]), Access::Read);
        assert_eq!(is(&["dns", "records", "create", "--help"]), Access::Read);
        assert_eq!(
            is(&[
                "dns",
                "records",
                "create",
                "--zone",
                "example.com",
                "--body",
                "{}"
            ]),
            Access::Write("create".into())
        );
        // A read word after a change, or behind a flag, does not make it a read.
        assert!(matches!(
            is(&["dns", "records", "delete", "list", "--force"]),
            Access::Write(_)
        ));
        assert!(matches!(
            is(&["--profile", "x", "zones", "list"]),
            Access::Write(_)
        ));
        assert!(matches!(
            is(&["dns", "records", "export"]),
            Access::Write(_)
        ));
        assert!(matches!(
            is(&["tunnels", "token", "get", "t"]),
            Access::Write(_)
        ));
        assert!(matches!(is(&["stream", "keys", "list"]), Access::Write(_)));
        assert!(matches!(is(&["deploy"]), Access::Write(_)));
        assert!(matches!(is(&["brand", "new", "thing"]), Access::Write(_)));
        // With no list to go by, everything asks first.
        assert!(matches!(
            cf_access(&args(&["zones", "list"]), &CfReads::new()),
            Access::Write(_)
        ));

        let cf = tool(CF).unwrap();
        for never in [
            &["dev"][..],
            &["auth", "login"],
            &["tunnels", "run", "t"],
            &["access", "curl", "x"],
        ] {
            assert!(access(cf, &args(never)).is_err(), "{never:?}");
        }
    }

    #[test]
    fn cloudflare_tools_get_the_terminal_sign_in() {
        assert!(terminal_sign_in("wrangler").contains(&"CLOUDFLARE_API_TOKEN"));
        assert!(terminal_sign_in("cloudflared").contains(&"CLOUDFLARE_ACCOUNT_ID"));
        assert!(terminal_sign_in("stripe").is_empty());
    }

    #[test]
    fn cloudflare_changes_wait_for_approval() {
        let wrangler = tool("wrangler").unwrap();
        assert_eq!(
            access(wrangler, &args(&["deployments", "list"])),
            Ok(Access::Read)
        );
        assert_eq!(access(wrangler, &args(&["whoami"])), Ok(Access::Read));
        assert_eq!(
            access(wrangler, &args(&["deploy", "--help"])),
            Ok(Access::Read)
        );
        assert_eq!(
            access(wrangler, &args(&["deploy", "--env", "dev"])),
            Ok(Access::Write("deploy".into()))
        );
        assert_eq!(
            access(wrangler, &args(&["secret", "put", "API_KEY"])),
            Ok(Access::Write("secret".into()))
        );
        assert_eq!(
            access(
                wrangler,
                &args(&["d1", "execute", "db", "--command", "select 1"])
            ),
            Ok(Access::Write("execute".into()))
        );
        assert!(matches!(
            access(wrangler, &args(&["r2", "object", "delete", "b/k"])),
            Ok(Access::Write(_))
        ));
        assert!(matches!(
            access(wrangler, &args(&["types"])),
            Ok(Access::Write(_))
        ));
        assert!(access(wrangler, &args(&["dev"])).is_err());
        assert!(access(wrangler, &args(&["pages", "dev", "./dist"])).is_err());
        assert!(access(wrangler, &args(&["tail", "worker"])).is_err());
        assert!(access(wrangler, &args(&["login"])).is_err());
        assert!(access(wrangler, &args(&["deploy", "--remote-binding-token=x"])).is_err());

        let cloudflared = tool("cloudflared").unwrap();
        assert_eq!(
            access(cloudflared, &args(&["tunnel", "list"])),
            Ok(Access::Read)
        );
        assert!(matches!(
            access(
                cloudflared,
                &args(&["tunnel", "route", "dns", "t", "a.example.com"])
            ),
            Ok(Access::Write(_))
        ));
        assert!(matches!(
            access(cloudflared, &args(&["tunnel", "token", "t"])),
            Ok(Access::Write(_))
        ));
        assert!(access(cloudflared, &args(&["tunnel", "run", "t"])).is_err());
        assert!(access(cloudflared, &args(&["service", "install"])).is_err());

        // Tools without approvals still refuse every change.
        let stripe = tool("stripe").unwrap();
        assert!(access(stripe, &args(&["refunds", "create"])).is_err());
    }

    #[test]
    fn approvals_go_once_or_for_the_chat() {
        let wrangler = tool("wrangler").unwrap();
        let deploy = command_key(wrangler, &args(&["deploy"]), None);
        let other = command_key(wrangler, &args(&["delete"]), None);
        let mut approvals = Approvals::default();

        let Gate::Ask { approval_id } = gate(&mut approvals, "chat-1", wrangler, &deploy) else {
            panic!("a first change asks")
        };
        // A retry while the card is open reuses it.
        let Gate::Ask { approval_id: again } = gate(&mut approvals, "chat-1", wrangler, &deploy)
        else {
            panic!("still waiting")
        };
        assert_eq!(approval_id, again);
        let answer = |id: &str, session: &str, answer: &str| ToolApprovalInput {
            approval_id: id.into(),
            session_id: session.into(),
            answer: answer.into(),
        };
        // Another chat cannot answer it.
        assert!(approve_core(&mut approvals, &answer(&approval_id, "chat-2", "once")).is_err());
        approve_core(&mut approvals, &answer(&approval_id, "chat-1", "once")).unwrap();
        assert!(matches!(
            gate(&mut approvals, "chat-1", wrangler, &deploy),
            Gate::Go
        ));
        // Once means once, and only for that command.
        assert!(matches!(
            gate(&mut approvals, "chat-1", wrangler, &deploy),
            Gate::Ask { .. }
        ));
        let Gate::Ask {
            approval_id: delete_id,
        } = gate(&mut approvals, "chat-1", wrangler, &other)
        else {
            panic!("another command asks")
        };
        approve_core(&mut approvals, &answer(&delete_id, "chat-1", "chat")).unwrap();
        assert!(matches!(
            gate(&mut approvals, "chat-1", wrangler, &other),
            Gate::Go
        ));
        assert!(matches!(
            gate(&mut approvals, "chat-1", wrangler, &deploy),
            Gate::Go
        ));
        assert!(matches!(
            gate(&mut approvals, "chat-2", wrangler, &deploy),
            Gate::Ask { .. }
        ));
        let cloudflared = tool("cloudflared").unwrap();
        let tunnel = command_key(cloudflared, &args(&["tunnel", "delete", "t"]), None);
        assert!(matches!(
            gate(&mut approvals, "chat-1", cloudflared, &tunnel),
            Gate::Ask { .. }
        ));
        // A denied card is closed.
        let Gate::Ask {
            approval_id: denied,
        } = gate(&mut approvals, "chat-3", wrangler, &deploy)
        else {
            panic!("asks")
        };
        approve_core(&mut approvals, &answer(&denied, "chat-3", "deny")).unwrap();
        assert!(approve_core(&mut approvals, &answer(&denied, "chat-3", "once")).is_err());
        // The stdin value is part of what was approved.
        assert_ne!(
            command_key(wrangler, &args(&["secret", "put", "K"]), Some("a")),
            command_key(wrangler, &args(&["secret", "put", "K"]), Some("b"))
        );
    }

    #[test]
    fn the_card_shows_the_command_as_typed() {
        let wrangler = tool("wrangler").unwrap();
        assert_eq!(
            shown(
                wrangler,
                &args(&["d1", "execute", "db", "--command", "select 'x'"])
            ),
            "wrangler d1 execute db --command 'select '\\''x'\\'''"
        );
        assert_eq!(shown(wrangler, &args(&["deploy"])), "wrangler deploy");
    }

    #[test]
    fn every_tool_example_is_a_read() {
        // cf reads by the list it ships, which a test machine may not have.
        for tool in TOOLS.iter().filter(|tool| tool.id != CF) {
            let example = args(tool.example);
            assert!(
                refusal(tool, &example).is_none(),
                "{} example refused",
                tool.id
            );
        }
    }

    /// `CF_COMMANDS_JSON=<cf>/dist/_meta/commands.json cargo test -- --ignored real_cf`
    #[test]
    #[ignore]
    fn real_cf_list_is_understood() {
        let json = std::fs::read_to_string(std::env::var("CF_COMMANDS_JSON").unwrap()).unwrap();
        let reads = cf_reads(&json);
        assert!(reads.len() > 500, "{}", reads.len());
        let cf = tool(CF).unwrap();
        assert_eq!(cf_access(&args(cf.example), &reads), Access::Read);
        assert_eq!(
            cf_access(
                &args(&["dns", "records", "list", "--zone", "a.com"]),
                &reads
            ),
            Access::Read
        );
        assert_eq!(cf_access(&args(cf.check), &reads), Access::Read);
        assert!(matches!(
            cf_access(&args(&["dns", "records", "delete", "x"]), &reads),
            Access::Write(_)
        ));
        assert!(matches!(
            cf_access(&args(&["tunnels", "token", "get", "x"]), &reads),
            Access::Write(_)
        ));
        assert!(matches!(
            cf_access(&args(&["cache", "purge"]), &reads),
            Access::Write(_)
        ));
    }
}
