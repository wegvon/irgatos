//! The user's own command-line tools, for agents, without handing them the
//! keys to change anything:
//!
//! - `tools.list`: which of the known tools are installed on this Mac;
//! - `tools.run`: one of those tools with arguments that only read (list,
//!   get, logs, status ...). Irgatos checks the words itself, runs the
//!   program without a shell, and scrubs what comes back. Anything that
//!   would change, deploy, pay or reveal a secret is refused here; that work
//!   goes through the agent's own shell, where the user approves each step;
//! - `servers.check`: whether websites answer, how fast, and when their
//!   HTTPS certificate runs out;
//! - `servers.health`: a fixed, read-only look at a server over SSH (uptime,
//!   disk, memory, containers, failed services).
//!
//! All four only read, so look-only habits may use them.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::AppHandle;

pub const AGENT_ACTIONS: [&str; 4] = [
    "tools.list",
    "tools.run",
    "servers.check",
    "servers.health",
];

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
}

/// Common words that change things, for tools whose commands are not known
/// word for word.
const CHANGING: &[&str] = &[
    "create", "delete", "remove", "rm", "update", "set", "start", "stop", "restart", "deploy",
    "redeploy", "cancel", "add", "sync", "trigger", "apply", "push", "run", "exec", "login",
    "logout", "auth", "authenticate", "edit", "move", "reset", "kill", "env", "secret",
    "secrets", "token", "tokens", "config", "rollback", "reload", "cleanup", "clean", "prune",
    "import", "export", "upload", "install", "uninstall", "enable", "disable", "rename",
    "scale", "shell", "ssh", "open", "init",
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
    },
    Tool {
        id: "wrangler",
        program: "wrangler",
        label: "Cloudflare (wrangler)",
        what: "Cloudflare Workers, Pages, D1, KV and R2: deployments and lists.",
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
    },
    Tool {
        id: "cloudflared",
        program: "cloudflared",
        label: "Cloudflare tunnels",
        what: "Cloudflare Tunnel list and connection info.",
        read: &["list", "info", "version"],
        blocked: &[
            "run", "create", "delete", "route", "login", "cleanup", "token", "service", "update",
            "proxy-dns", "access", "tail", "diag",
        ],
        blocked_flags: &["--cred-file", "--credentials-file"],
        example: &["tunnel", "list"],
        check: &["tunnel", "list"],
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
    },
];

/// Tools Settings shows beside the ones agents read with.
pub const OTHER_TOOLS: [(&str, &str, &str, &[&str]); 2] = [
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
];

pub fn tool(id: &str) -> Option<&'static Tool> {
    TOOLS.iter().find(|tool| tool.id == id)
}

const MAX_ARGS: usize = 32;
const MAX_ARG_CHARS: usize = 300;

/// Why these arguments are not a read, if they are not.
pub fn refusal(tool: &Tool, args: &[String]) -> Option<String> {
    if args.len() > MAX_ARGS || args.iter().any(|a| a.chars().count() > MAX_ARG_CHARS) {
        return Some(format!("At most {MAX_ARGS} arguments of {MAX_ARG_CHARS} characters"));
    }
    if args.iter().any(|a| a.chars().any(|c| c == '\0' || c == '\n' || c == '\r')) {
        return Some("Arguments cannot hold line breaks".into());
    }
    let help = args
        .iter()
        .any(|a| matches!(a.as_str(), "--help" | "-h" | "help" | "--version" | "-v"));
    for arg in args.iter().filter(|a| a.starts_with('-')) {
        let flag = arg.split('=').next().unwrap_or(arg);
        if tool.blocked_flags.contains(&flag) {
            return Some(format!("{flag} is not allowed in tools.run"));
        }
    }
    let words: Vec<String> = args
        .iter()
        .filter(|a| !a.starts_with('-'))
        .map(|a| a.to_ascii_lowercase())
        .collect();
    if let Some(word) = words.iter().find(|w| tool.blocked.contains(&w.as_str())) {
        return Some(format!(
            "\"{word}\" changes something or shows a secret, so tools.run does not run it. tools.run only reads ({}). If the user wants this done, ask them in this chat first and run it in your own shell, where they approve it.",
            tool.read.join(", ")
        ));
    }
    if help || words.iter().any(|w| tool.read.contains(&w.as_str())) {
        return None;
    }
    Some(format!(
        "tools.run only reads: the command must include one of {}, or --help.",
        tool.read.join(", ")
    ))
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
    let line = text.lines().find_map(|l| l.trim().strip_prefix("notAfter="))?;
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
        other => return Err(format!("{raw}: only http and https addresses ({other} given)")),
    };
    let host = url
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| format!("{raw} has no host"))?
        .to_string();
    let port = url.port_or_known_default().unwrap_or(if https { 443 } else { 80 });
    Ok((url.to_string(), host, port, https))
}

pub struct Captured {
    pub code: Option<i32>,
    pub timed_out: bool,
    pub stdout: String,
    pub stderr: String,
}

const READ_LIMIT: u64 = 1024 * 1024;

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
    command
        .args(args)
        .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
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
    let stdout = drain(child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>));
    let stderr = drain(child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>));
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
    Ok(Captured {
        code,
        timed_out,
        stdout: stdout.join().unwrap_or_default(),
        stderr: stderr.join().unwrap_or_default(),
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
                "example": {"tool": tool.id, "args": tool.example},
            })
        })
        .collect();
    json!({
        "tools": tools,
        "note": "tools.run runs an installed tool with arguments that only read. Signed-in state is the tool's own; if a call says it is not logged in, tell the user which tool to sign in to. servers.check checks websites, servers.health looks at a server over SSH.",
    })
}

fn run_tool(cwd: &str, input: &Value) -> Result<Value, String> {
    let input: RunInput =
        serde_json::from_value(input.clone()).map_err(|e| format!("tools.run: {e}"))?;
    let tool = tool(&input.tool).ok_or_else(|| {
        format!(
            "{} is not one of the tools: {}",
            input.tool,
            TOOLS.iter().map(|t| t.id).collect::<Vec<_>>().join(", ")
        )
    })?;
    if let Some(reason) = refusal(tool, &input.args) {
        return Err(format!("Refused: {reason} Nothing was run."));
    }
    let program = installed(tool.program).ok_or_else(|| {
        format!("{} ({}) is not installed on this Mac", tool.label, tool.program)
    })?;
    let timeout = Duration::from_secs(input.timeout_seconds.unwrap_or(30).clamp(1, 35));
    let max = input.max_chars.unwrap_or(20_000).clamp(200, 60_000);
    let done = capture(&program, &input.args, Some(Path::new(cwd)), None, timeout)?;
    let (stdout, a) = clip(&done.stdout, max);
    let (stderr, b) = clip(&done.stderr, max / 4);
    Ok(json!({
        "tool": tool.id,
        "exitCode": done.code,
        "timedOut": done.timed_out,
        "stdout": stdout,
        "stderr": stderr,
        "clipped": a || b,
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
        Ok(response) => (Some(response.status()), Some(response.get_url().to_string()), None),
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
        .map(|h| h.join().unwrap_or_else(|_| json!({"ok": false, "error": "check failed"})))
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
    cwd: &str,
    action: &str,
    input: &Value,
) -> Result<Value, String> {
    let mut result = match action {
        "tools.list" => Ok(list()),
        "tools.run" => run_tool(cwd, input),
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

fn status_of(
    id: &str,
    label: &str,
    what: &str,
    check_args: &[&str],
    checking: bool,
) -> ToolStatus {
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
            jobs.push(std::thread::spawn(move || status_of(id, label, what, args, checking)));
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
        assert!(refusal(stripe, &args(&["charges", "list", "--limit", "5", "--live"])).is_none());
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
        assert_eq!(parse_not_after("notAfter=Feb 29 00:00:00 2028 GMT"), Some(1_835_395_200));
        assert_eq!(parse_not_after("nothing"), None);
    }

    #[test]
    fn check_targets_take_bare_hosts() {
        let (url, host, port, https) = check_target("idealhosting.net").unwrap();
        assert_eq!(url, "https://idealhosting.net/");
        assert_eq!((host.as_str(), port, https), ("idealhosting.net", 443, true));
        let (_, _, port, https) = check_target("http://panel.example.com:8000/x").unwrap();
        assert_eq!((port, https), (8000, false));
        assert!(check_target("file:///etc/passwd").is_err());
    }

    #[test]
    fn every_tool_example_is_a_read() {
        for tool in TOOLS {
            let example = args(tool.example);
            assert!(refusal(tool, &example).is_none(), "{} example refused", tool.id);
        }
    }
}
