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

/// The app bundle comes first: macOS ties Accessibility and Screen Recording
/// grants to its stable `com.trycua.driver` identity, so they survive driver
/// updates and Irgatos rebuilds.
fn candidates(home: Option<&Path>, from_shell: Option<PathBuf>) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if cfg!(target_os = "macos") {
        paths.push(Path::new("/Applications").join(APP_BUNDLE));
        if let Some(home) = home {
            paths.push(home.join("Applications").join(APP_BUNDLE));
        }
        paths = paths
            .into_iter()
            .map(|app| app.join("Contents/MacOS").join(BINARY))
            .collect();
    }
    paths.extend(from_shell);
    if let Some(home) = home {
        paths.push(home.join(".local/bin").join(BINARY));
    }
    paths.push(PathBuf::from("/opt/homebrew/bin").join(BINARY));
    paths.push(PathBuf::from("/usr/local/bin").join(BINARY));
    paths
}

fn resolve_binary() -> Option<PathBuf> {
    let home = dirs_home().map(PathBuf::from);
    first_binary(candidates(home.as_deref(), which_via_login_shell(BINARY)))
}

fn inside_app_bundle(path: &Path) -> bool {
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    resolved
        .components()
        .any(|part| part.as_os_str() == APP_BUNDLE)
}

fn run(binary: &Path, args: &[&str], timeout: Duration) -> Result<String, String> {
    let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
    let output = exec_output(&binary.to_string_lossy(), &args, None, timeout)?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if output.status.success() {
        return Ok(stdout);
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    Err(format!("{} {}", stderr.trim(), stdout).trim().to_owned())
}

fn parse_version(output: &str) -> Option<String> {
    let line = output.lines().next()?.trim();
    let version = line.strip_prefix(BINARY).unwrap_or(line).trim();
    (!version.is_empty()).then(|| version.to_owned())
}

fn parse_telemetry(output: &str) -> (Option<bool>, Option<String>) {
    let Ok(value) = serde_json::from_str::<Value>(output) else {
        return (None, None);
    };
    (
        value.get("enabled").and_then(Value::as_bool),
        value
            .get("source")
            .and_then(Value::as_str)
            .map(str::to_owned),
    )
}

/// `permissions status --json` only reports booleans when the driver's own
/// daemon answers; otherwise it returns `status: "unknown"` with a reason.
fn parse_permissions(output: &str) -> ComputerUsePermissions {
    let Ok(value) = serde_json::from_str::<Value>(output) else {
        return ComputerUsePermissions {
            detail: Some("Could not read the permission status.".into()),
            ..Default::default()
        };
    };
    ComputerUsePermissions {
        accessibility: value.get("accessibility").and_then(Value::as_bool),
        screen_recording: value.get("screen_recording").and_then(Value::as_bool),
        detail: value
            .get("reason")
            .and_then(Value::as_str)
            .map(str::to_owned),
    }
}

fn status() -> ComputerUseStatus {
    let Some(binary) = resolve_binary() else {
        return ComputerUseStatus::default();
    };
    let quick = Duration::from_secs(5);
    let version = run(&binary, &["--version"], quick)
        .ok()
        .and_then(|output| parse_version(&output));
    let (telemetry_enabled, telemetry_source) =
        run(&binary, &["telemetry", "status", "--json"], quick)
            .map(|output| parse_telemetry(&output))
            .unwrap_or((None, None));
    let permissions = cfg!(target_os = "macos").then(|| {
        match run(
            &binary,
            &["permissions", "status", "--json"],
            Duration::from_secs(10),
        ) {
            Ok(output) => parse_permissions(&output),
            Err(error) => ComputerUsePermissions {
                detail: Some(error),
                ..Default::default()
            },
        }
    });
    ComputerUseStatus {
        app_bundle: inside_app_bundle(&binary),
        binary_path: Some(binary.to_string_lossy().into_owned()),
        version,
        telemetry_enabled,
        telemetry_source,
        permissions,
    }
}

fn require_binary() -> Result<PathBuf, String> {
    resolve_binary().ok_or_else(|| "Cua Driver is not installed".to_owned())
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

/// Screenshots kept per grant; each read writes a new file so image tools
/// never show a cached older one.
const KEPT_SCREENSHOTS: u64 = 4;

impl WindowGrant {
    fn new(window: AppWindow, allow_control: bool) -> Result<Self, String> {
        Ok(Self {
            window,
            allow_control: AtomicBool::new(allow_control),
            driver_session: driver_session_label(),
            revoked: AtomicBool::new(false),
            ready: AtomicBool::new(false),
            operation: Mutex::new(()),
            images: tempfile::Builder::new()
                .prefix("irgatos-window-")
                .tempdir()
                .map_err(|e| e.to_string())?,
            reads: AtomicU64::new(0),
        })
    }

    fn selection(&self) -> WindowSelection {
        WindowSelection {
            window: self.window.clone(),
            allow_control: self.allow_control.load(Ordering::SeqCst),
        }
    }

    fn next_screenshot(&self) -> PathBuf {
        let read = self.reads.fetch_add(1, Ordering::SeqCst) + 1;
        if read > KEPT_SCREENSHOTS {
            let _ = std::fs::remove_file(
                self.images
                    .path()
                    .join(format!("window-{}.png", read - KEPT_SCREENSHOTS)),
            );
        }
        self.images.path().join(format!("window-{read}.png"))
    }
}

/// The daemon outlives Irgatos and refuses an ended label, so a label must
/// never repeat: the process id and start second set it apart across restarts.
fn driver_session_label() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    static PREFIX: OnceLock<String> = OnceLock::new();
    let prefix = PREFIX.get_or_init(|| {
        let started = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        format!("{:x}{started:x}", std::process::id())
    });
    format!("irgatos-{prefix}-{}", NEXT.fetch_add(1, Ordering::SeqCst))
}

/// Stops a grant and ends its driver session in the background, so its
/// snapshots and cursor overlay go away at once. `cua-driver revoke` only
/// drops an authorization scope and leaves the session active.
fn retire(grant: &WindowGrant) {
    grant.revoked.store(true, Ordering::SeqCst);
    #[cfg(not(test))]
    {
        static BINARY: OnceLock<PathBuf> = OnceLock::new();
        let label = grant.driver_session.clone();
        std::thread::spawn(move || {
            let binary = match BINARY.get() {
                Some(binary) => binary.clone(),
                None => match resolve_binary() {
                    Some(found) => BINARY.get_or_init(|| found).clone(),
                    None => return,
                },
            };
            let _ = run(
                &binary,
                &[
                    "call",
                    "end_session",
                    &json!({ "session": label }).to_string(),
                ],
                Duration::from_secs(10),
            );
        });
    }
}

fn same_window(a: &AppWindow, b: &AppWindow) -> bool {
    a.pid == b.pid && a.window_id == b.window_id && a.app_name == b.app_name
}

fn selections() -> &'static Mutex<HashMap<String, Arc<WindowGrant>>> {
    static SELECTIONS: OnceLock<Mutex<HashMap<String, Arc<WindowGrant>>>> = OnceLock::new();
    SELECTIONS.get_or_init(Mutex::default)
}

fn daemon_not_running(error: &str) -> bool {
    error.contains("daemon is not running")
}

fn app_bundle_of(binary: &Path) -> Option<PathBuf> {
    let resolved = std::fs::canonicalize(binary).unwrap_or_else(|_| binary.to_path_buf());
    resolved
        .ancestors()
        .find(|path| path.file_name().is_some_and(|name| name == APP_BUNDLE))
        .map(Path::to_path_buf)
}

/// One-shot `call` needs the driver's daemon, which stops on logout, restart
/// or a driver update. Start it the way the driver's own `mcp` adapter does:
/// through LaunchServices, so it keeps CuaDriver.app's Accessibility and
/// Screen Recording grants. The lock keeps parallel calls from starting two.
fn call_starting_daemon(
    binary: &Path,
    call: impl Fn() -> Result<String, String>,
) -> Result<String, String> {
    static STARTING: Mutex<()> = Mutex::new(());
    let first = call();
    let Err(error) = &first else { return first };
    if !cfg!(target_os = "macos") || !daemon_not_running(error) {
        return first;
    }
    let Some(app) = app_bundle_of(binary) else {
        return Err("Cua Driver is not running. Open CuaDriver.app once".into());
    };
    let _starting = STARTING.lock().map_err(|e| e.to_string())?;
    match call() {
        Err(error) if daemon_not_running(&error) => {}
        other => return other,
    }
    let app = app.to_string_lossy().into_owned();
    run(
        Path::new("/usr/bin/open"),
        &["-n", "-g", &app, "--args", "serve"],
        Duration::from_secs(10),
    )
    .map_err(|e| format!("Could not start Cua Driver: {e}"))?;
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        std::thread::sleep(Duration::from_millis(250));
        match call() {
            Err(error) if daemon_not_running(&error) && std::time::Instant::now() < deadline => {}
            Err(error) if daemon_not_running(&error) => {
                return Err("Cua Driver did not start".into())
            }
            other => return other,
        }
    }
}

fn call_driver(tool: &str, args: Value) -> Result<Value, String> {
    let binary = require_binary()?;
    let encoded = args.to_string();
    let output = call_starting_daemon(&binary, || {
        run(&binary, &["call", tool, &encoded], Duration::from_secs(30))
    })?;
    let value: Value = serde_json::from_str(&output)
        .map_err(|_| "Cua Driver returned an unreadable response".to_owned())?;
    if value.get("isError").and_then(Value::as_bool) == Some(true) || value.get("error").is_some() {
        return Err(value.to_string());
    }
    Ok(value)
}

fn windows() -> Result<Vec<AppWindow>, String> {
    parse_windows(call_driver("list_windows", json!({}))?)
}

fn parse_windows(value: Value) -> Result<Vec<AppWindow>, String> {
    let windows = value
        .get("windows")
        .and_then(Value::as_array)
        .ok_or("Cua Driver did not return a window list")?;
    // shortcut: omit tiny or hidden unnamed helpers; revisit for utility windows below 100×80.
    let windows: Vec<Value> = windows
        .iter()
        .filter(|w| {
            w["layer"].as_i64().unwrap_or(0) == 0
                && w["bounds"]["width"].as_f64().unwrap_or(0.0) >= 100.0
                && w["bounds"]["height"].as_f64().unwrap_or(0.0) >= 80.0
                && (w["is_on_screen"].as_bool() == Some(true)
                    || w["title"].as_str().is_some_and(|t| !t.trim().is_empty()))
        })
        .cloned()
        .collect();
    let windows: Vec<AppWindow> = serde_json::from_value(Value::Array(windows))
        .map_err(|e| format!("Could not read windows: {e}"))?;
    Ok(windows
        .into_iter()
        .filter(|w| {
            w.pid > 0
                && w.window_id > 0
                && !matches!(w.app_name.as_str(), "Cua Driver" | "ChatGPT Computer Use")
        })
        .collect())
}

fn live_window(expected: &AppWindow) -> Result<AppWindow, String> {
    windows()?
        .into_iter()
        .find(|w| same_window(w, expected))
        .ok_or_else(|| {
            "The shared window was closed or replaced. Select it again with @.".to_owned()
        })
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

/// Toggling control on the shared window keeps its grant, so the driver
/// session, snapshots and screenshots stay; another window replaces it.
/// Reserving before the driver check lets Stop revoke an in-flight selection.
fn reserve_grant(
    session_id: &str,
    window: AppWindow,
    allow_control: bool,
) -> Result<Arc<WindowGrant>, String> {
    let mut selections = selections().lock().map_err(|e| e.to_string())?;
    if let Some(current) = selections.get(session_id).filter(|grant| {
        grant.ready.load(Ordering::SeqCst)
            && !grant.revoked.load(Ordering::SeqCst)
            && same_window(&grant.window, &window)
    }) {
        current.allow_control.store(allow_control, Ordering::SeqCst);
        return Ok(current.clone());
    }
    let grant = Arc::new(WindowGrant::new(window, allow_control)?);
    if let Some(old) = selections.insert(session_id.to_owned(), grant.clone()) {
        retire(&old);
    }
    Ok(grant)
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

fn revoke_selection(session_id: &str) -> Result<(), String> {
    if let Some(grant) = selections()
        .lock()
        .map_err(|e| e.to_string())?
        .remove(session_id)
    {
        retire(&grant);
    }
    Ok(())
}

// Keep target selection in the UI: the agent CLI can only read or act on an existing grant.
fn scoped_args(grant: &WindowGrant, tool: &str, args: Value) -> Result<Value, String> {
    let allowed: &[&str] = match tool {
        "get_window_state" => &[
            "query",
            "since",
            "tree_format",
            "include_screenshot",
            "timeout_ms",
        ],
        "click" => &[
            "x",
            "y",
            "element_token",
            "capture_id",
            "ui_tree_revision",
            "button",
            "count",
            "modifier",
            "action",
            "delivery_mode",
            "post_action_wait",
        ],
        "type_text" => &[
            "text",
            "x",
            "y",
            "element_token",
            "ui_tree_revision",
            "delivery_mode",
            "delay_ms",
            "literal",
            "post_action_wait",
        ],
        "scroll" => &[
            "direction",
            "amount",
            "by",
            "x",
            "y",
            "element_token",
            "ui_tree_revision",
            "delivery_mode",
            "post_action_wait",
        ],
        "press_key" => &[
            "key",
            "modifiers",
            "x",
            "y",
            "element_token",
            "ui_tree_revision",
            "delivery_mode",
            "post_action_wait",
        ],
        "hotkey" => &[
            "keys",
            "x",
            "y",
            "element_token",
            "ui_tree_revision",
            "delivery_mode",
            "post_action_wait",
        ],
        "set_value" => &[
            "element_token",
            "value",
            "ui_tree_revision",
            "post_action_wait",
        ],
        _ => return Err("Unsupported window action".into()),
    };
    if tool != "get_window_state" && !grant.allow_control.load(Ordering::SeqCst) {
        return Err(
            "This window is read only. Ask the user to enable Allow control in the chat.".into(),
        );
    }
    let mut args = args
        .as_object()
        .cloned()
        .ok_or("Arguments must be an object")?;
    if let Some(key) = args.keys().find(|key| !allowed.contains(&key.as_str())) {
        return Err(format!("Unsupported argument: {key}"));
    }
    if let Some(timeout) = args.get_mut("timeout_ms") {
        let ms = timeout
            .as_u64()
            .ok_or("timeout_ms must be a whole number")?;
        *timeout = json!(ms.clamp(100, 15_000));
    }
    // window_id stays even with an element_token: the driver refuses a token
    // read from any other window (conflicting_element_target).
    args.insert("pid".into(), json!(grant.window.pid));
    args.insert("window_id".into(), json!(grant.window.window_id));
    args.insert("session".into(), json!(grant.driver_session));
    Ok(Value::Object(args))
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

/// Chromium and Electron nest their web content deep under the window, so a
/// shallow walk ends before the page's own fields and buttons.
const READ_MAX_DEPTH: u32 = 40;
const READ_MAX_ELEMENTS: u32 = 500;
/// Chromium-based apps build their tree only after an assistive client asks,
/// so a first read can hold little more than the title bar.
const SPARSE_TREE: usize = 15;
const SPARSE_TREE_WAIT: Duration = Duration::from_millis(700);

const FOREGROUND_RETRY_NOTE: &str = "Background input was not delivered, so Irgatos repeated this action once with delivery_mode \"foreground\" (the window came to the front briefly). Read the window again to check the result.";
const UNCONFIRMED_NOTE: &str = "The driver could not confirm this action took effect. It may have applied anyway: read the window again and check before anything else, and never repeat an action that may already have applied (a send, a submit, a delete). If nothing changed, retry it once with delivery_mode \"foreground\".";
const SPARSE_TREE_NOTE: &str = "The accessibility tree is nearly empty for this app. Find controls in the screenshot and act on their x,y (click a text field first to focus it, then type), or try computer.read with a query naming the control.";

#[derive(Debug, PartialEq)]
enum Delivery {
    /// Nothing reached the app; repeating cannot double the effect.
    NotDelivered {
        foreground: bool,
    },
    /// It may have applied; repeating could do it twice.
    Unconfirmed,
    Other,
}

/// The driver's verdict can sit at the top level, in MCP `structuredContent`,
/// or as JSON text in `content`.
fn result_documents(value: &Value) -> Vec<Value> {
    let mut docs = vec![value.clone()];
    if let Some(structured) = value.get("structuredContent") {
        docs.push(structured.clone());
    }
    for item in value
        .get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if let Some(parsed) = item
            .get("text")
            .and_then(Value::as_str)
            .and_then(|text| serde_json::from_str::<Value>(text).ok())
        {
            docs.push(parsed);
        }
    }
    docs
}

fn delivery_of(value: &Value) -> Delivery {
    let docs = result_documents(value);
    let effect = docs
        .iter()
        .find_map(|doc| doc.get("effect").and_then(Value::as_str));
    let foreground = docs.iter().any(|doc| {
        let escalation = &doc["escalation"];
        escalation.as_str() == Some("foreground")
            || ["recommended", "target", "rung"]
                .iter()
                .any(|key| escalation[*key].as_str() == Some("foreground"))
    });
    let failed = value.to_string().contains("delivery_failed");
    if failed || effect == Some("refused") {
        return Delivery::NotDelivered { foreground };
    }
    match effect {
        Some("unverifiable" | "suspected_noop" | "partial") => Delivery::Unconfirmed,
        _ => Delivery::Other,
    }
}

fn with_note(mut value: Value, retried: bool) -> Value {
    let note = match (retried, delivery_of(&value)) {
        (_, Delivery::Unconfirmed) if retried => {
            format!("{FOREGROUND_RETRY_NOTE} {UNCONFIRMED_NOTE}")
        }
        (_, Delivery::Unconfirmed) => UNCONFIRMED_NOTE.to_owned(),
        (true, _) => FOREGROUND_RETRY_NOTE.to_owned(),
        (false, _) => return value,
    };
    if let Some(object) = value.as_object_mut() {
        object.insert(
            "irgatos".into(),
            json!({"retried_in_foreground": retried, "note": note}),
        );
    }
    value
}

/// Repeats an action in the foreground only when the driver says it never
/// reached the app and recommends the foreground; an unconfirmed action is
/// left to the agent to check, since repeating it could apply it twice.
fn act_with_fallback(
    args: Value,
    call: impl Fn(Value) -> Result<Value, String>,
    still_shared: impl Fn() -> bool,
) -> Result<Value, String> {
    let first = call(args.clone());
    let delivery = match &first {
        Ok(value) => delivery_of(value),
        Err(error) => serde_json::from_str::<Value>(error)
            .map(|value| delivery_of(&value))
            .unwrap_or(Delivery::Other),
    };
    let chose_mode = args.get("delivery_mode").is_some();
    if delivery == (Delivery::NotDelivered { foreground: true }) && !chose_mode && still_shared() {
        let mut retry = args;
        retry["delivery_mode"] = json!("foreground");
        return call(retry).map(|value| with_note(value, true));
    }
    first.map(|value| with_note(value, false))
}

/// Counts the tree in any format: the `elements` array, the driver's own
/// counts (the default markdown format has no array), or the `[N]` rows of
/// `tree_markdown`, at the top level or in `structuredContent`.
fn element_count(value: &Value) -> usize {
    [Some(value), value.get("structuredContent")]
        .into_iter()
        .flatten()
        .find_map(|doc| {
            doc.get("elements")
                .and_then(Value::as_array)
                .map(Vec::len)
                .or_else(|| {
                    [
                        "returned_element_count",
                        "element_count",
                        "total_element_count",
                    ]
                    .iter()
                    .find_map(|key| doc.get(*key).and_then(Value::as_u64))
                    .map(|count| count as usize)
                })
                .or_else(|| {
                    doc.get("tree_markdown")
                        .and_then(Value::as_str)
                        .map(markdown_rows)
                })
        })
        .unwrap_or(0)
}

fn markdown_rows(tree: &str) -> usize {
    tree.lines()
        .filter_map(|line| line.trim_start().strip_prefix("- [")?.split_once(']'))
        .filter(|(row, _)| !row.is_empty() && row.bytes().all(|b| b.is_ascii_digit()))
        .count()
}

/// A nearly empty tree is read once more after a short wait, since
/// Chromium-based apps fill theirs in the background; a filtered or diff
/// read is expected to be small and is returned as it is.
fn read_window(
    args: Value,
    wait: Duration,
    call: impl Fn(Value) -> Result<Value, String>,
) -> Result<Value, String> {
    let filtered = args.get("query").is_some() || args.get("since").is_some();
    let first = call(args.clone())?;
    if filtered || element_count(&first) >= SPARSE_TREE {
        return Ok(first);
    }
    std::thread::sleep(wait);
    let mut latest = call(args)?;
    if element_count(&latest) < SPARSE_TREE {
        if let Some(object) = latest.as_object_mut() {
            object.insert("irgatos".into(), json!({"note": SPARSE_TREE_NOTE}));
        }
    }
    Ok(latest)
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

const UPDATE_CHECK_EVERY: Duration = Duration::from_secs(20 * 60 * 60);

fn version_field(value: &Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| value.get(*key).and_then(Value::as_str))
        .map(|version| version.trim_start_matches('v').to_owned())
}

/// `check-update --json` reports `update_available` and the versions.
fn parse_update_check(output: &str) -> Option<(bool, Option<String>)> {
    let value: Value = serde_json::from_str(output).ok()?;
    let available = value.get("update_available").and_then(Value::as_bool)?;
    let latest = version_field(
        &value,
        &[
            "latest_version",
            "latest",
            "available_version",
            "remote_version",
        ],
    );
    Some((available, latest))
}

fn sharing_active() -> bool {
    selections()
        .lock()
        .map(|selections| {
            selections
                .values()
                .any(|grant| !grant.revoked.load(Ordering::SeqCst))
        })
        .unwrap_or(true)
}

/// Keeps CuaDriver.app current with the driver's own updater, which runs the
/// same installer as the first install; macOS keeps the app's Accessibility
/// and Screen Recording approvals across its signed updates. Only the app
/// bundle is updated (Homebrew and other installs have their own updater),
/// never while a window is shared, at most once per 20 hours unless asked.
fn update_driver(forced: bool) -> Result<DriverUpdate, String> {
    static LAST_CHECK: Mutex<Option<std::time::Instant>> = Mutex::new(None);
    static UPDATING: Mutex<()> = Mutex::new(());
    let Ok(_updating) = UPDATING.try_lock() else {
        return Ok(DriverUpdate::new("throttled"));
    };
    {
        let mut last = LAST_CHECK.lock().map_err(|e| e.to_string())?;
        if !forced && last.is_some_and(|at| at.elapsed() < UPDATE_CHECK_EVERY) {
            return Ok(DriverUpdate::new("throttled"));
        }
        *last = Some(std::time::Instant::now());
    }
    let binary = require_binary()?;
    if !inside_app_bundle(&binary) {
        return Ok(DriverUpdate {
            detail: Some(
                "This driver is not CuaDriver.app; update it the way it was installed.".into(),
            ),
            ..DriverUpdate::new("skipped")
        });
    }
    let quick = Duration::from_secs(10);
    let from = run(&binary, &["--version"], quick)
        .ok()
        .and_then(|output| parse_version(&output));
    let mut check = vec!["check-update", "--json"];
    if forced {
        check.push("--no-cache");
    }
    let output = run(&binary, &check, Duration::from_secs(30))?;
    let (available, latest) =
        parse_update_check(&output).ok_or("Cua Driver returned an unreadable update check")?;
    if !available {
        return Ok(DriverUpdate {
            from,
            ..DriverUpdate::new("upToDate")
        });
    }
    if sharing_active() {
        return Ok(DriverUpdate {
            from,
            to: latest,
            detail: Some(
                "A window is shared with a chat; the update waits until sharing stops.".into(),
            ),
            ..DriverUpdate::new("skipped")
        });
    }
    run(&binary, &["update", "--apply"], Duration::from_secs(5 * 60))
        .map_err(|e| format!("Cua Driver update failed: {e}"))?;
    // The old daemon keeps running the previous build; the next window action
    // starts the new one through CuaDriver.app (call_starting_daemon).
    let _ = run(&binary, &["stop"], quick);
    let binary = require_binary()?;
    let to = run(&binary, &["--version"], quick)
        .ok()
        .and_then(|output| parse_version(&output))
        .or(latest);
    Ok(DriverUpdate {
        from,
        to,
        ..DriverUpdate::new("updated")
    })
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

#[cfg(test)]
mod tests {
    use super::*;

    fn text_edit(window_id: u64) -> AppWindow {
        AppWindow {
            pid: 42,
            window_id,
            app_name: "TextEdit".into(),
            title: "Scratch".into(),
        }
    }

    fn grant(allow_control: bool) -> WindowGrant {
        WindowGrant::new(text_edit(19), allow_control).unwrap()
    }

    #[test]
    fn picker_keeps_document_titles_and_omits_helper_surfaces() {
        let entry = |id, app, title, width, height, visible| {
            json!({"pid":42,"window_id":id,"app_name":app,"title":title,
                "bounds":{"width":width,"height":height},"layer":0,"is_on_screen":visible})
        };
        let windows = parse_windows(json!({"windows":[
            entry(1, "Google Chrome", "Window", 66, 20, true),
            entry(2, "Google Chrome", "", 5120, 30, false),
            entry(3, "Google Chrome", "Irgatos computer-use test", 1900, 1296, true),
            entry(4, "Google Chrome", "", 1540, 498, false),
            entry(5, "TextEdit", "", 600, 400, true),
            entry(6, "TextEdit", "Document", 600, 400, false)
        ]}))
        .unwrap();
        assert_eq!(
            windows.iter().map(|w| w.window_id).collect::<Vec<_>>(),
            [3, 5, 6]
        );
        assert_eq!(windows[0].title, "Irgatos computer-use test");
    }

    #[test]
    #[ignore = "Open tests/browser/computer-control.html in Chrome first; reads the real desktop window list"]
    fn live_window_picker_omits_browser_helper_windows() {
        let windows = windows().unwrap();
        assert!(windows
            .iter()
            .any(|w| w.title == "Irgatos computer-use test"));
        for window in windows.iter().filter(|w| w.app_name == "Google Chrome") {
            assert!(
                !window.title.is_empty() && window.title != "Window",
                "Browser helper window should not be selectable: {window:?}"
            );
        }
    }

    #[test]
    #[ignore = "Open tests/browser/computer-control.html in Chrome first; uses the real desktop driver"]
    fn live_shared_window_can_read_type_click_and_revoke() {
        tauri::async_runtime::block_on(async {
            let window = windows()
                .unwrap()
                .into_iter()
                .find(|w| w.title == "Irgatos computer-use test")
                .expect("Open the isolated computer-control test page in Chrome");
            let session = "computer-use-smoke".to_owned();
            computer_use_select(session.clone(), window.clone(), false)
                .await
                .unwrap();
            let state = computer_use_call(session.clone(), "get_window_state".into(), json!({}))
                .await
                .unwrap();
            let screenshot = state["screenshot_file_path"]
                .as_str()
                .expect("window screenshot");
            assert!(Path::new(screenshot).is_file());
            assert!(state["tree_markdown"]
                .as_str()
                .unwrap()
                .contains("Test message"));
            assert!(computer_use_call(
                session.clone(),
                "type_text".into(),
                json!({"text":"blocked"})
            )
            .await
            .is_err());
            computer_use_select(session.clone(), window, true)
                .await
                .unwrap();
            let state = computer_use_call(
                session.clone(),
                "get_window_state".into(),
                json!({"tree_format":"both"}),
            )
            .await
            .unwrap();
            let input = state["elements"]
                .as_array()
                .unwrap()
                .iter()
                .find(|e| {
                    e["label"].as_str() == Some("Test message")
                        && e["role"].as_str().is_some_and(|r| r.contains("TextField"))
                })
                .expect("test text field");
            let token = input["element_token"].clone();
            computer_use_call(session.clone(), "type_text".into(), json!({"text":"Irgatos verified", "element_token":token, "delivery_mode":"foreground"})).await.unwrap();
            let state = computer_use_call(
                session.clone(),
                "get_window_state".into(),
                json!({"tree_format":"both"}),
            )
            .await
            .unwrap();
            let button = state["elements"]
                .as_array()
                .unwrap()
                .iter()
                .find(|e| {
                    e["label"].as_str() == Some("Verify message")
                        && e["role"].as_str().is_some_and(|r| r.contains("Button"))
                })
                .expect("test button");
            computer_use_call(
                session.clone(),
                "click".into(),
                json!({"element_token":button["element_token"], "delivery_mode":"foreground"}),
            )
            .await
            .unwrap();
            let state = computer_use_call(session.clone(), "get_window_state".into(), json!({}))
                .await
                .unwrap();
            assert!(state["tree_markdown"]
                .as_str()
                .unwrap()
                .contains("Irgatos verified"));
            computer_use_call(
                session.clone(),
                "scroll".into(),
                json!({"direction":"down","amount":2}),
            )
            .await
            .unwrap();
            revoke_selection(&session).unwrap();
            assert!(
                computer_use_call(session, "get_window_state".into(), json!({}))
                    .await
                    .is_err()
            );
        });
    }

    #[test]
    fn shared_window_actions_cannot_override_the_target_or_write_arbitrary_files() {
        for (key, value) in [
            ("pid", json!(99)),
            ("window_id", json!(99)),
            ("session", json!("other-agent")),
            ("target", json!({"kind":"desktop"})),
            ("scope", json!("desktop")),
            ("screenshot_out_file", json!("/tmp/other")),
            ("debug_image_out", json!("/tmp/other")),
        ] {
            assert!(
                scoped_args(&grant(true), "click", json!({key:value})).is_err(),
                "{key}"
            );
        }
        assert!(scoped_args(&grant(true), "kill_app", json!({})).is_err());
        let shared = grant(true);
        assert_eq!(
            scoped_args(&shared, "click", json!({"x":10,"y":20})).unwrap(),
            json!({"x":10,"y":20,"pid":42,"window_id":19,"session":shared.driver_session})
        );
    }

    #[test]
    fn reads_and_actions_share_one_driver_session() {
        let shared = grant(true);
        assert!(shared.driver_session.starts_with("irgatos-"));
        for (tool, args) in [
            ("get_window_state", json!({})),
            ("click", json!({"element_token":"s0000000b:11"})),
            (
                "type_text",
                json!({"text":"hi","element_token":"s0000000b:3"}),
            ),
            (
                "set_value",
                json!({"element_token":"s0000000b:4","value":"Two"}),
            ),
        ] {
            let scoped = scoped_args(&shared, tool, args).unwrap();
            assert_eq!(scoped["session"], json!(shared.driver_session), "{tool}");
            assert_eq!(scoped["window_id"], 19, "{tool}");
            assert_eq!(scoped["pid"], 42, "{tool}");
        }
        assert_ne!(grant(true).driver_session, shared.driver_session);
    }

    #[test]
    fn driver_0_73_options_are_accepted_and_timeouts_clamped() {
        let shared = grant(true);
        let read = scoped_args(
            &shared,
            "get_window_state",
            json!({"query":"Save","since":"latest","tree_format":"both",
                "include_screenshot":false,"timeout_ms":999_999}),
        )
        .unwrap();
        assert_eq!(read["timeout_ms"], 15_000);
        assert_eq!(
            scoped_args(&shared, "get_window_state", json!({"timeout_ms":1})).unwrap()
                ["timeout_ms"],
            100
        );
        assert!(scoped_args(&shared, "get_window_state", json!({"timeout_ms":"soon"})).is_err());
        assert!(scoped_args(
            &shared,
            "click",
            json!({"x":1,"y":2,"capture_id":"c1","ui_tree_revision":3,"post_action_wait":"none"})
        )
        .is_ok());
        // Gone from Cua Driver 0.73, whose schemas refuse unknown fields.
        for key in ["element_index", "snapshot_id"] {
            assert!(
                scoped_args(&shared, "click", json!({key:1})).is_err(),
                "{key}"
            );
        }
    }

    #[test]
    fn toggling_control_keeps_the_grant_and_another_window_replaces_it() {
        let session = "toggle-test";
        let first = reserve_grant(session, text_edit(19), false).unwrap();
        first.ready.store(true, Ordering::SeqCst);
        let screenshots = first.images.path().to_path_buf();
        let toggled = reserve_grant(session, text_edit(19), true).unwrap();
        assert!(Arc::ptr_eq(&toggled, &first));
        assert!(toggled.selection().allow_control);
        assert!(first.allow_control.load(Ordering::SeqCst));
        assert!(!first.revoked.load(Ordering::SeqCst));
        assert!(screenshots.is_dir());
        assert!(scoped_args(
            &first,
            "set_value",
            json!({"element_token":"s0000000b:4","value":"x"})
        )
        .is_ok());
        reserve_grant(session, text_edit(19), false).unwrap();
        assert!(scoped_args(&first, "set_value", json!({"value":"x"}))
            .unwrap_err()
            .contains("read only"));
        let second = reserve_grant(session, text_edit(20), false).unwrap();
        assert!(!Arc::ptr_eq(&second, &first));
        assert!(first.revoked.load(Ordering::SeqCst));
        assert_ne!(second.driver_session, first.driver_session);
        revoke_selection(session).unwrap();
    }

    #[test]
    fn screenshots_get_a_new_name_per_read_and_old_ones_are_pruned() {
        let shared = grant(false);
        let mut last = PathBuf::new();
        for _ in 0..6 {
            last = shared.next_screenshot();
            std::fs::write(&last, b"png").unwrap();
        }
        assert!(last.ends_with("window-6.png"));
        let kept = std::fs::read_dir(shared.images.path()).unwrap().count();
        assert_eq!(kept, KEPT_SCREENSHOTS as usize);
    }

    #[test]
    fn markdown_reads_are_counted_without_an_elements_array() {
        let markdown = "- [0] AXWindow \"Recents\"\n  - [1] AXToolbar\n- AXScrollArea (desktop)\n    - [13] AXImage \"do\"";
        assert_eq!(markdown_rows(markdown), 3);
        assert_eq!(element_count(&json!({"tree_markdown": markdown})), 3);
        assert_eq!(
            element_count(&json!({"returned_element_count":17,"tree_markdown":"- [0] x"})),
            17
        );
        assert_eq!(
            element_count(&json!({"structuredContent":{"element_count":40}})),
            40
        );
        let reads = std::sync::atomic::AtomicUsize::new(0);
        let result = read_window(json!({}), Duration::from_secs(5), |_| {
            reads.fetch_add(1, Ordering::SeqCst);
            Ok(json!({"element_count":17,"tree_format":"markdown","tree_markdown":"- [0] AXWindow"}))
        })
        .unwrap();
        assert_eq!(reads.load(Ordering::SeqCst), 1);
        assert!(result.get("irgatos").is_none());
        read_window(json!({"since":"latest"}), Duration::ZERO, |_| {
            reads.fetch_add(1, Ordering::SeqCst);
            Ok(json!({"element_count":1}))
        })
        .unwrap();
        assert_eq!(reads.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn undelivered_input_is_repeated_once_in_the_foreground() {
        let calls = Mutex::new(Vec::new());
        let result = act_with_fallback(
            json!({"text":"hi","x":5,"y":6}),
            |args| {
                calls.lock().unwrap().push(args.clone());
                if args.get("delivery_mode").is_none() {
                    Err(json!({"isError":true,"error":{"code":"delivery_failed"},
                        "escalation":{"recommended":"foreground"},"route":"synthetic_events"})
                    .to_string())
                } else {
                    Ok(json!({"effect":"confirmed"}))
                }
            },
            || true,
        )
        .unwrap();
        let calls = calls.into_inner().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[1]["delivery_mode"], "foreground");
        assert_eq!(result["irgatos"]["retried_in_foreground"], true);
    }

    #[test]
    fn unconfirmed_or_chosen_mode_actions_are_not_repeated() {
        let count = std::sync::atomic::AtomicUsize::new(0);
        let unverifiable = |_: Value| {
            count.fetch_add(1, Ordering::SeqCst);
            Ok(
                json!({"structuredContent":{"effect":"unverifiable","route":"accessibility",
                "escalation":{"recommended":"foreground","reason":"Electron"}}}),
            )
        };
        let result = act_with_fallback(json!({"x":1,"y":2}), unverifiable, || true).unwrap();
        assert_eq!(count.load(Ordering::SeqCst), 1);
        assert!(result["irgatos"]["note"]
            .as_str()
            .unwrap()
            .contains("never repeat"));

        let refused = |_: Value| -> Result<Value, String> {
            count.fetch_add(1, Ordering::SeqCst);
            Err(json!({"effect":"refused","escalation":{"recommended":"foreground"}}).to_string())
        };
        assert!(
            act_with_fallback(json!({"delivery_mode":"background"}), refused, || true).is_err()
        );
        assert!(act_with_fallback(json!({}), refused, || false).is_err());
        assert_eq!(count.load(Ordering::SeqCst), 3);

        let stale = |_: Value| -> Result<Value, String> {
            count.fetch_add(1, Ordering::SeqCst);
            Err(json!({"effect":"refused","code":"stale_element_token"}).to_string())
        };
        assert!(act_with_fallback(json!({}), stale, || true).is_err());
        assert_eq!(count.load(Ordering::SeqCst), 4);
    }

    #[test]
    fn verdicts_are_found_inside_mcp_text_content() {
        let text = json!({"effect":"refused","error":"delivery_failed","escalation":{"target":"foreground"}}).to_string();
        assert_eq!(
            delivery_of(&json!({"content":[{"type":"text","text":text}]})),
            Delivery::NotDelivered { foreground: true }
        );
        assert_eq!(delivery_of(&json!({"effect":"confirmed"})), Delivery::Other);
        assert_eq!(
            with_note(json!({"effect":"confirmed"}), false),
            json!({"effect":"confirmed"})
        );
    }

    #[test]
    fn sparse_trees_are_read_again_but_filtered_reads_are_not() {
        let tree = |n: usize| json!({"elements": vec![json!({}); n]});
        let reads = std::sync::atomic::AtomicUsize::new(0);
        let grows = |_: Value| {
            let read = reads.fetch_add(1, Ordering::SeqCst);
            Ok(tree(if read == 0 { 2 } else { 40 }))
        };
        let result = read_window(json!({}), Duration::ZERO, grows).unwrap();
        assert_eq!(element_count(&result), 40);
        assert!(result.get("irgatos").is_none());
        assert_eq!(reads.load(Ordering::SeqCst), 2);

        let empty = read_window(json!({}), Duration::ZERO, |_| Ok(tree(1))).unwrap();
        assert!(empty["irgatos"]["note"]
            .as_str()
            .unwrap()
            .contains("screenshot"));

        reads.store(0, Ordering::SeqCst);
        let counted = |_: Value| {
            reads.fetch_add(1, Ordering::SeqCst);
            Ok(tree(1))
        };
        read_window(json!({"query":"Reply"}), Duration::ZERO, counted).unwrap();
        assert_eq!(reads.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn daemon_start_targets_the_driver_app_bundle() {
        assert_eq!(
            app_bundle_of(Path::new(
                "/Applications/CuaDriver.app/Contents/MacOS/cua-driver"
            )),
            Some(PathBuf::from("/Applications/CuaDriver.app"))
        );
        assert_eq!(
            app_bundle_of(Path::new("/opt/homebrew/bin/cua-driver")),
            None
        );
        assert!(daemon_not_running(
            "Cua Driver daemon is not running on /Users/me/Library/Caches/cua-driver/cua-driver.sock."
        ));
        assert!(!daemon_not_running(
            "Cua Driver returned an unreadable response"
        ));
    }

    #[test]
    fn calls_that_reach_the_daemon_are_not_retried() {
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let result = call_starting_daemon(Path::new("/opt/homebrew/bin/cua-driver"), || {
            calls.fetch_add(1, Ordering::SeqCst);
            Err("window not found".into())
        });
        assert_eq!(result.unwrap_err(), "window not found");
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn read_only_windows_reject_every_input_action() {
        for tool in [
            "click",
            "type_text",
            "scroll",
            "press_key",
            "hotkey",
            "set_value",
        ] {
            assert!(scoped_args(&grant(false), tool, json!({}))
                .unwrap_err()
                .contains("read only"));
        }
        assert!(scoped_args(&grant(false), "get_window_state", json!({"query":"text"})).is_ok());
        assert!(scoped_args(&grant(true), "click", json!([])).is_err());
    }

    #[test]
    fn stopping_revokes_pending_and_existing_session_grants() {
        let grant = Arc::new(grant(true));
        selections()
            .lock()
            .unwrap()
            .insert("pending-test".into(), grant.clone());
        assert!(computer_use_selected("pending-test".into())
            .unwrap()
            .is_none());
        revoke_selection("pending-test").unwrap();
        assert!(grant.revoked.load(Ordering::SeqCst));
        assert!(computer_use_selected("pending-test".into())
            .unwrap()
            .is_none());
        tauri::async_runtime::block_on(async {
            assert!(
                computer_use_call("pending-test".into(), "click".into(), json!({}))
                    .await
                    .is_err()
            );
        });
    }

    #[test]
    fn prefers_the_app_bundle_over_path_installs() {
        let home = Path::new("/Users/me");
        let paths = candidates(Some(home), Some(PathBuf::from("/custom/bin/cua-driver")));
        let shell = paths
            .iter()
            .position(|path| path == Path::new("/custom/bin/cua-driver"))
            .unwrap();
        if cfg!(target_os = "macos") {
            assert_eq!(
                paths[0],
                Path::new("/Applications/CuaDriver.app/Contents/MacOS/cua-driver")
            );
            assert_eq!(
                paths[1],
                Path::new("/Users/me/Applications/CuaDriver.app/Contents/MacOS/cua-driver")
            );
            assert_eq!(shell, 2);
        } else {
            assert_eq!(shell, 0);
        }
        assert!(paths.contains(&home.join(".local/bin/cua-driver")));
    }

    #[test]
    fn detects_binaries_inside_the_app_bundle() {
        assert!(inside_app_bundle(Path::new(
            "/Applications/CuaDriver.app/Contents/MacOS/cua-driver"
        )));
        assert!(!inside_app_bundle(Path::new(
            "/opt/homebrew/bin/cua-driver"
        )));
    }

    #[test]
    fn parses_update_checks() {
        assert_eq!(
            parse_update_check(
                r#"{"update_available":true,"current_version":"0.23.2","latest_version":"v0.27.1","channel":"stable"}"#
            ),
            Some((true, Some("0.27.1".into())))
        );
        assert_eq!(
            parse_update_check(r#"{"update_available":false}"#),
            Some((false, None))
        );
        assert_eq!(parse_update_check("Up to date"), None);
    }

    #[test]
    fn parses_version_output() {
        assert_eq!(
            parse_version("cua-driver 0.35.0\n").as_deref(),
            Some("0.35.0")
        );
        assert_eq!(parse_version("0.35.0").as_deref(), Some("0.35.0"));
        assert_eq!(parse_version(""), None);
    }

    #[test]
    fn parses_telemetry_status() {
        assert_eq!(
            parse_telemetry(r#"{"enabled": false, "source": "persisted"}"#),
            (Some(false), Some("persisted".into()))
        );
        assert_eq!(parse_telemetry("Telemetry: enabled"), (None, None));
    }

    #[test]
    fn parses_granted_and_unknown_permissions() {
        assert_eq!(
            parse_permissions(r#"{"accessibility": true, "screen_recording": false}"#),
            ComputerUsePermissions {
                accessibility: Some(true),
                screen_recording: Some(false),
                detail: None,
            }
        );
        assert_eq!(
            parse_permissions(
                r#"{"daemon_running": false, "status": "unknown", "reason": "No daemon"}"#
            ),
            ComputerUsePermissions {
                accessibility: None,
                screen_recording: None,
                detail: Some("No daemon".into()),
            }
        );
    }
}
