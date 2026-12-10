//! Computer use through Cua Driver: install status, window sharing with a
//! chat, and the read/act calls an agent makes on the shared window.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex, OnceLock,
};

use crate::dirs_home;
use crate::harness::{exec_output, first_binary, which_via_login_shell};

const BINARY: &str = "cua-driver";
const APP_BUNDLE: &str = "CuaDriver.app";

mod act;
mod driver;
mod grant;
#[cfg(test)]
mod tests;
mod update;

use act::*;
use driver::*;
use grant::*;
use update::*;

#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUsePermissions {
    accessibility: Option<bool>,
    screen_recording: Option<bool>,
    detail: Option<String>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseStatus {
    binary_path: Option<String>,
    app_bundle: bool,
    version: Option<String>,
    telemetry_enabled: Option<bool>,
    telemetry_source: Option<String>,
    permissions: Option<ComputerUsePermissions>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct AppWindow {
    pid: u32,
    window_id: u64,
    app_name: String,
    #[serde(default)]
    title: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowSelection {
    window: AppWindow,
    allow_control: bool,
}

struct WindowGrant {
    window: AppWindow,
    allow_control: AtomicBool,
    /// Cua Driver keeps snapshots and element tokens per session: without one
    /// label on every call, an act never sees what the read saw.
    driver_session: String,
    revoked: AtomicBool,
    ready: AtomicBool,
    operation: Mutex<()>,
    images: tempfile::TempDir,
    reads: AtomicU64,
}

#[tauri::command]
pub async fn computer_use_windows() -> Result<Vec<AppWindow>, String> {
    // Every @ mention lists windows; without the optional driver there are none to offer.
    tauri::async_runtime::spawn_blocking(|| match resolve_binary() {
        Some(_) => windows(),
        None => Ok(Vec::new()),
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn computer_use_select(
    session_id: String,
    window: AppWindow,
    allow_control: bool,
) -> Result<WindowSelection, String> {
    if session_id.is_empty() {
        return Err("Choose a chat first".into());
    }
    let grant = reserve_grant(&session_id, window, allow_control)?;
    // A control toggle is checked too, so a closed window is not reported as shared.
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(error) = live_window(&grant.window) {
            let mut selections = selections().lock().map_err(|e| e.to_string())?;
            if selections
                .get(&session_id)
                .is_some_and(|current| Arc::ptr_eq(current, &grant))
            {
                selections.remove(&session_id);
                retire(&grant);
            }
            return Err(error);
        }
        if grant.revoked.load(Ordering::SeqCst) {
            return Err("Window sharing was stopped".into());
        }
        grant.ready.store(true, Ordering::SeqCst);
        Ok(grant.selection())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn computer_use_selected(session_id: String) -> Result<Option<WindowSelection>, String> {
    Ok(selections()
        .lock()
        .map_err(|e| e.to_string())?
        .get(&session_id)
        .filter(|g| g.ready.load(Ordering::SeqCst) && !g.revoked.load(Ordering::SeqCst))
        .map(|g| g.selection()))
}

#[tauri::command]
pub fn computer_use_revoke(app: tauri::AppHandle, session_id: String) -> Result<(), String> {
    use tauri::Emitter;
    revoke_selection(&session_id)?;
    app.emit("computer-use-stopped", session_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn computer_use_call(
    session_id: String,
    tool: String,
    args: Value,
) -> Result<Value, String> {
    let grant = selections()
        .lock()
        .map_err(|e| e.to_string())?
        .get(&session_id)
        .cloned()
        .ok_or("No window is shared. Ask the user to select one with @ in this chat.")?;
    if !grant.ready.load(Ordering::SeqCst) {
        return Err("Window selection is still being checked".into());
    }
    let mut args = scoped_args(&grant, &tool, args)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _operation = grant
            .operation
            .try_lock()
            .map_err(|_| "Another window action is still running")?;
        live_window(&grant.window)?;
        if grant.revoked.load(Ordering::SeqCst) {
            return Err("Window sharing was stopped".into());
        }
        let result = if tool == "get_window_state" {
            args["max_elements"] = json!(READ_MAX_ELEMENTS);
            args["max_depth"] = json!(READ_MAX_DEPTH);
            // An explicit include_screenshot:false keeps the read tree-only;
            // screenshot_out_file would force a capture.
            if args.get("include_screenshot") != Some(&json!(false)) {
                args["screenshot_out_file"] = json!(grant.next_screenshot());
            }
            read_window(args, SPARSE_TREE_WAIT, |args| call_driver(&tool, args))?
        } else if tool == "set_value" {
            // set_value takes no delivery_mode, so there is no foreground retry.
            call_driver(&tool, args).map(|value| with_note(value, false))?
        } else {
            act_with_fallback(
                args,
                |args| call_driver(&tool, args),
                || !grant.revoked.load(Ordering::SeqCst),
            )?
        };
        if grant.revoked.load(Ordering::SeqCst) {
            return Err("Window sharing was stopped".into());
        }
        Ok(result)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn computer_use_status() -> Result<ComputerUseStatus, String> {
    tauri::async_runtime::spawn_blocking(status)
        .await
        .map_err(|e| e.to_string())
}

/// Persists the opt-out in the driver's own config. The MCP entry's env vars
/// only reach the stdio adapter; on macOS the tool calls run in a
/// LaunchServices-started daemon that does not inherit them.
#[tauri::command]
pub async fn computer_use_disable_telemetry() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| {
        let binary = require_binary()?;
        run(&binary, &["telemetry", "disable"], Duration::from_secs(10)).map(|_| ())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverUpdate {
    /// "upToDate", "updated", "skipped" or "throttled".
    outcome: &'static str,
    from: Option<String>,
    to: Option<String>,
    detail: Option<String>,
}

impl DriverUpdate {
    fn new(outcome: &'static str) -> Self {
        Self {
            outcome,
            from: None,
            to: None,
            detail: None,
        }
    }
}

#[tauri::command]
pub async fn computer_use_update(forced: bool) -> Result<DriverUpdate, String> {
    tauri::async_runtime::spawn_blocking(move || match resolve_binary() {
        Some(_) => update_driver(forced),
        None => Ok(DriverUpdate::new("skipped")),
    })
    .await
    .map_err(|e| e.to_string())?
}

/// `permissions grant` launches CuaDriver.app so the prompts and the System
/// Settings entries belong to the driver, not to Irgatos. It waits while the
/// user answers them.
#[tauri::command]
pub async fn computer_use_grant_permissions() -> Result<ComputerUseStatus, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let binary = require_binary()?;
        run(
            &binary,
            &["permissions", "grant"],
            Duration::from_secs(5 * 60),
        )?;
        Ok(status())
    })
    .await
    .map_err(|e| e.to_string())?
}
