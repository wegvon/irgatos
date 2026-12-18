//! Runs Boss's permanent Cloudflare Tunnel with `cloudflared`. The token
//! goes in through `TUNNEL_TOKEN` only, never the command line, where `ps`
//! would show it to every user of the Mac.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};

use serde::Serialize;

use super::portal::lock;

const KNOWN_PATHS: [&str; 2] = [
    "/opt/homebrew/bin/cloudflared",
    "/usr/local/bin/cloudflared",
];
const MAX_ERROR_CHARS: usize = 300;

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TunnelState {
    #[default]
    Stopped,
    Starting,
    Running,
    Error,
}

#[derive(Default)]
struct Inner {
    child: Option<Child>,
    state: TunnelState,
    error: Option<String>,
    /// Bumped on every start and stop, so an old reader cannot speak for a
    /// newer process.
    generation: u64,
}

#[derive(Default)]
pub(super) struct Tunnel {
    inner: Arc<Mutex<Inner>>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelStatus {
    pub state: TunnelState,
    pub error: Option<String>,
    pub installed: bool,
}

pub(super) fn find_cloudflared() -> Option<PathBuf> {
    let known = KNOWN_PATHS.iter().map(PathBuf::from);
    let on_path = std::env::var_os("PATH")
        .map(|path| {
            std::env::split_paths(&path)
                .map(|dir| dir.join("cloudflared"))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    known.chain(on_path).find(|path| path.is_file())
}

/// One line of cloudflared's log, safe to show: the token and anything
/// shaped like a long credential are removed, and it is kept short.
pub(super) fn redact(line: &str, token: &str) -> String {
    let line = if token.is_empty() {
        line.to_string()
    } else {
        line.replace(token, "[redacted]")
    };
    let words: Vec<String> = line
        .split(' ')
        .map(|word| {
            let credential = word.len() >= 40
                && word
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"+/=_-.".contains(&b));
            if credential {
                "[redacted]".into()
            } else {
                word.to_string()
            }
        })
        .collect();
    words.join(" ").chars().take(MAX_ERROR_CHARS).collect()
}

/// What a log line says about the tunnel, if anything.
pub(super) fn classify(line: &str) -> Option<TunnelState> {
    if line.contains("Registered tunnel connection") || line.contains("Connection registered") {
        Some(TunnelState::Running)
    } else if line.contains(" ERR ") || line.starts_with("ERR") || line.contains("error=") {
        Some(TunnelState::Error)
    } else {
        None
    }
}

impl Tunnel {
    pub fn status(&self) -> TunnelStatus {
        let inner = lock(&self.inner);
        TunnelStatus {
            state: inner.state,
            error: inner.error.clone(),
            installed: find_cloudflared().is_some(),
        }
    }

    pub fn start(&self, token: &str) -> Result<(), String> {
        let binary = find_cloudflared()
            .ok_or("cloudflared is not installed. Install it with: brew install cloudflared")?;
        self.start_with(&binary, token)
    }

    pub(super) fn start_with(&self, binary: &Path, token: &str) -> Result<(), String> {
        let token = token.trim().to_string();
        if token.is_empty() {
            return Err("Add the Cloudflare Tunnel token first".into());
        }
        self.stop();
        let mut child = Command::new(binary)
            .args(["tunnel", "--no-autoupdate", "run"])
            .env("TUNNEL_TOKEN", &token)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("cloudflared did not start: {e}"))?;
        let stderr = child.stderr.take();
        let generation = {
            let mut inner = lock(&self.inner);
            inner.generation += 1;
            inner.child = Some(child);
            inner.state = TunnelState::Starting;
            inner.error = None;
            inner.generation
        };
        if let Some(stderr) = stderr {
            let shared = Arc::clone(&self.inner);
            let watch = move || watch(shared, stderr, generation, &token);
            if std::thread::Builder::new()
                .name("team-portal-tunnel".into())
                .spawn(watch)
                .is_err()
            {
                self.stop();
                return Err("Could not watch cloudflared".into());
            }
        }
        Ok(())
    }

    /// Whether cloudflared is running or still connecting.
    pub fn active(&self) -> bool {
        lock(&self.inner).child.is_some()
    }

    /// Ends cloudflared, if running, and waits for it to go.
    pub fn stop(&self) {
        let child = {
            let mut inner = lock(&self.inner);
            inner.generation += 1;
            inner.state = TunnelState::Stopped;
            inner.error = None;
            inner.child.take()
        };
        if let Some(mut child) = child {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn watch(
    inner: Arc<Mutex<Inner>>,
    stderr: std::process::ChildStderr,
    generation: u64,
    token: &str,
) {
    for line in BufReader::new(stderr).lines() {
        let Ok(line) = line else { break };
        let Some(state) = classify(&line) else {
            continue;
        };
        let mut inner = lock(&inner);
        if inner.generation != generation {
            return;
        }
        match state {
            TunnelState::Running => {
                inner.state = TunnelState::Running;
                inner.error = None;
            }
            _ => {
                // Errors while connected are often a retried edge; keep
                // running but remember the line.
                if inner.state != TunnelState::Running {
                    inner.state = TunnelState::Error;
                }
                inner.error = Some(redact(&line, token));
            }
        }
    }
    // stderr closed: the process ended on its own, unless a stop came first.
    let mut inner = lock(&inner);
    if inner.generation != generation {
        return;
    }
    let status = inner.child.take().and_then(|mut child| child.wait().ok());
    inner.state = TunnelState::Error;
    if inner.error.is_none() {
        inner.error = Some(match status {
            Some(status) => format!("cloudflared exited ({status})"),
            None => "cloudflared exited".into(),
        });
    }
}
