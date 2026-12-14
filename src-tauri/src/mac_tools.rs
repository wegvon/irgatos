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
use tauri::AppHandle;

mod access;
mod approvals;
mod catalog;
mod process;
mod run;
mod servers;
#[cfg(test)]
mod tests;

use access::*;
use approvals::*;
use catalog::*;
use process::*;
use run::*;
use servers::*;

pub use process::{capture, installed};

pub const AGENT_ACTIONS: [&str; 4] = ["tools.list", "tools.run", "servers.check", "servers.health"];

#[tauri::command]
pub fn tools_approve(input: ToolApprovalInput) -> Result<(), String> {
    let mut approvals = approvals().lock().map_err(|_| "Approvals unavailable")?;
    approve_core(&mut approvals, &input)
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
        Ok(done) if done.code == Some(0) && check_passed(id, &done.stdout) => {
            status.ready = Some(true);
        }
        Ok(done) if done.code == Some(0) => {
            status.ready = Some(false);
            status.detail = Some("No account is set up or signed in".into());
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
