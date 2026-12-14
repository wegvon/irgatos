//! The socket call to the running app, and the wait while it restarts.
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::Duration;

use serde_json::{json, Value};

pub(super) struct Failure {
    pub(super) error: String,
    /// The request was already on the wire, so the run may have applied it.
    pub(super) sent: bool,
}
fn unsent(error: impl Into<String>) -> Failure {
    Failure {
        error: error.into(),
        sent: false,
    }
}
fn sent(error: impl Into<String>) -> Failure {
    Failure {
        error: error.into(),
        sent: true,
    }
}

/// How long an agent that outlives the app (see `kept`) waits for it to come
/// back, an update's restart included, before reporting the failure. Under
/// the two minutes an agent's shell command is usually given.
const KEPT_WAIT: Duration = Duration::from_secs(90);

/// While the app restarts, a kept agent's call finds nobody listening, and
/// then a turn not yet taken over. Neither was delivered, so both are safe to
/// try again; anything else is answered at once.
fn retry_while_restarting(failure: &Failure) -> bool {
    !failure.sent
        || failure.error.contains("Connection revoked or unauthorized")
        || failure.error.contains("app access is inactive")
        || failure
            .error
            .contains("works only while an agent turn is running")
}

pub(super) fn send_waiting(
    action: &str,
    input: &Value,
    request_id: &str,
    app_mode: bool,
) -> Result<Value, Failure> {
    let kept = app_mode && std::env::var_os("IRGAT_KEPT").is_some();
    let started = std::time::Instant::now();
    loop {
        let result = send(action, input, request_id, app_mode, kept);
        let refused = match &result {
            Err(failure) => retry_while_restarting(failure),
            Ok(value) => {
                value
                    .get("ok")
                    .and_then(Value::as_bool)
                    .is_some_and(|ok| !ok)
                    && value
                        .get("error")
                        .and_then(Value::as_str)
                        .is_some_and(|error| {
                            retry_while_restarting(&Failure {
                                error: error.to_string(),
                                sent: true,
                            })
                        })
            }
        };
        if !kept || !refused || started.elapsed() >= KEPT_WAIT {
            return result;
        }
        std::thread::sleep(Duration::from_secs(2));
    }
}

/// The app's address: the one this agent was started with, or for an agent
/// that outlived that app, the one the current app wrote down.
fn endpoint(endpoint_key: &str, kept: bool) -> Option<String> {
    let started_with = std::env::var(endpoint_key).ok();
    if !kept {
        return started_with;
    }
    std::env::var("IRGAT_APP_ENDPOINT_FILE")
        .ok()
        .filter(|path| !path.is_empty())
        .and_then(|path| std::fs::read_to_string(path).ok())
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
        .or(started_with)
}

fn send(
    action: &str,
    input: &Value,
    request_id: &str,
    app_mode: bool,
    kept: bool,
) -> Result<Value, Failure> {
    let endpoint_key = if app_mode {
        "IRGAT_APP_ENDPOINT"
    } else {
        "IRGAT_CONTROL_ENDPOINT"
    };
    let token_key = if app_mode {
        "IRGAT_APP_TOKEN"
    } else {
        "IRGAT_CONTROL_TOKEN"
    };
    let endpoint = endpoint(endpoint_key, kept).ok_or_else(|| {
        unsent(if app_mode {
            "No Irgatos app connection. Start this agent turn in Irgatos."
        } else {
            "No Irgatos connection. Confirm the Orchestrator proposal in Irgatos first."
        })
    })?;
    let token = std::env::var(token_key)
        .map_err(|_| unsent("No Irgatos session credential. Start the agent from Irgatos."))?;
    let address: SocketAddr = endpoint
        .parse()
        .map_err(|_| unsent("Invalid Irgatos endpoint"))?;
    if !address.ip().is_loopback() {
        return Err(unsent("Irgatos control only connects to localhost"));
    }
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(3))
        .map_err(|error| {
            unsent(format!(
                "Cannot connect to Irgatos at {address}: {error}. The app may have restarted, or this agent's sandbox may be blocking localhost."
            ))
        })?;
    // An approved Cloudflare change may run for minutes; one mail turn may
    // wait on gog (60s) or Executor (90s), so its reply must outlast both.
    let read_seconds = if action == "tools.run" {
        200
    } else if action.starts_with("mail.") {
        95
    } else if action.starts_with("secrets.") {
        // A 1Password sign-in or `op://` value waits on Touch ID.
        90
    } else if action.starts_with("reminders.") {
        // EventKit can be slow right after iCloud wakes up.
        75
    } else {
        40
    };
    stream
        .set_read_timeout(Some(Duration::from_secs(read_seconds)))
        .map_err(|e| unsent(e.to_string()))?;
    stream
        .set_write_timeout(Some(Duration::from_secs(5)))
        .map_err(|e| unsent(e.to_string()))?;
    writeln!(
        stream,
        "{}",
        json!({"token":token,"action":action,"input":input,"requestId":request_id,"namespace":if app_mode { "app" } else { "control" },"sessionId":std::env::var("IRGAT_SESSION_ID").ok()})
    )
    .map_err(|e| sent(e.to_string()))?;
    let mut line = String::new();
    let max_response: u64 = if app_mode { 4_000_000 } else { 2_000_000 };
    BufReader::new(stream)
        .take(max_response + 1)
        .read_line(&mut line)
        .map_err(|e| sent(format!("No reply from Irgatos: {e}")))?;
    if line.len() > max_response as usize {
        return Err(sent("Irgatos response is too large"));
    }
    serde_json::from_str(&line).map_err(|_| sent("Irgatos returned an invalid response"))
}

pub(super) fn read_capped(mut source: impl Read) -> Result<String, String> {
    let mut raw = String::new();
    source
        .by_ref()
        .take(262_145)
        .read_to_string(&mut raw)
        .map_err(|e| e.to_string())?;
    if raw.len() > 262_144 {
        return Err("Input exceeds 256 KiB".into());
    }
    Ok(raw)
}
