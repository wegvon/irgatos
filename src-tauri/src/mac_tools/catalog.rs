//! The tools agents may use, and the words that tell reading from changing.

use super::*;

/// A tool agents may read with, and how to tell reading from changing.
pub struct Tool {
    pub id: &'static str,
    pub program: &'static str,
    pub label: &'static str,
    pub what: &'static str,
    /// Words of which at least one must be in the command (`list`, `get`).
    pub(super) read: &'static [&'static str],
    /// Words that change something, start something, or show a secret.
    pub(super) blocked: &'static [&'static str],
    /// Flags refused anywhere in the command (before any `=`).
    pub(super) blocked_flags: &'static [&'static str],
    pub example: &'static [&'static str],
    /// What Settings runs to see whether the tool is signed in. Only the
    /// exit code and a short error are shown, never the output.
    pub(super) check: &'static [&'static str],
    /// Commands that keep running or wait for a browser sign-in, refused even
    /// with approval. Matched against the first two words before any flag.
    pub(super) never: &'static [&'static str],
    /// Whether a command that changes something may run once the user
    /// approves it in the chat, instead of being refused.
    pub(super) approve: bool,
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
pub(super) const CHANGING: &[&str] = &[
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
        &["account", "list", "--format", "json"],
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

/// Whether a sign-in check that exited 0 really found the tool signed in:
/// `op account list` also succeeds with no account set up, so it needs at
/// least one account in its list (or a service account or Connect server).
pub fn check_passed(id: &str, stdout: &str) -> bool {
    if id != "op" {
        return true;
    }
    let configured = |key: &str| {
        std::env::var(key)
            .ok()
            .or_else(|| crate::harness::login_shell_env(key))
            .is_some_and(|value| !value.trim().is_empty())
    };
    accounts_listed(stdout)
        || configured("OP_SERVICE_ACCOUNT_TOKEN")
        || configured("OP_CONNECT_TOKEN")
}

/// Whether `op account list --format json` names at least one account.
fn accounts_listed(stdout: &str) -> bool {
    serde_json::from_str::<Value>(stdout)
        .ok()
        .and_then(|list| list.as_array().map(|accounts| !accounts.is_empty()))
        .unwrap_or(false)
}

pub fn tool(id: &str) -> Option<&'static Tool> {
    TOOLS.iter().find(|tool| tool.id == id)
}

#[cfg(test)]
mod op_check_tests {
    use super::*;

    #[test]
    fn op_is_ready_only_with_an_account() {
        assert!(!accounts_listed("[]"));
        assert!(!accounts_listed(""));
        assert!(!accounts_listed("No accounts configured"));
        assert!(accounts_listed(
            r#"[{"url":"my.1password.com","email":"a@b.c"}]"#
        ));
        assert!(check_passed("gitleaks", ""));
        let op = OTHER_TOOLS.iter().find(|(id, ..)| *id == "op").unwrap();
        assert!(op.3.contains(&"--format"));
    }
}
