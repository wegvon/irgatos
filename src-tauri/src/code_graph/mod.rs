//! Graphify code graphs for local projects: a deterministic, offline
//! (tree-sitter AST, no LLM, no API key) map of a project's symbols, calls
//! and imports, served to agents as a project-scoped `graphify` MCP server.
//!
//! Builds run on their own threads and touch nothing the agent core shares,
//! so a missing or failing `graphify` only ever shows up as a project error.
//! Projects on connected machines are built there, by their Irgatos Host
//! (`remote.rs`).

mod config;
mod mcp;
mod remote;
mod runner;
#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager};

use config::{Meta, Settings, GRAPH_FILE, HTML_FILE, REPORT_FILE};

pub const PROGRESS_EVENT: &str = "code-graph:progress";
pub const INSTALL_EVENT: &str = "code-graph:install";
const MAX_HTML_BYTES: u64 = 64 * 1024 * 1024;
/// `irgatartifact://localhost/code-graph-<graphId>` shows a stored graph in
/// the same sandboxed frame as HTML artifacts.
pub const FRAME_PREFIX: &str = "code-graph-";

static JOBS: Mutex<Option<HashMap<PathBuf, Arc<AtomicBool>>>> = Mutex::new(None);
static INSTALLING: AtomicBool = AtomicBool::new(false);

fn job(key: &Path) -> Option<Arc<AtomicBool>> {
    JOBS.lock().ok()?.as_ref()?.get(key).cloned()
}

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvStatus {
    uv_path: Option<String>,
    graphify_path: Option<String>,
    mcp_path: Option<String>,
    installed: bool,
    installing: bool,
    /// Why the last install on a machine failed (local installs report it
    /// through `code-graph:install`).
    install_error: Option<String>,
    /// For a machine: "online", "hostOffline" or "hostUnsupported".
    host_state: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectStatus {
    root: String,
    /// "none", "building", "ready" or "error"; for a project on a machine
    /// also "hostOffline" or "hostUnsupported".
    state: &'static str,
    nodes: usize,
    edges: usize,
    communities: usize,
    updated_at: Option<i64>,
    last_error: Option<String>,
    has_html: bool,
    /// Too large for the in-app viewer; open it in the browser instead.
    html_too_large: bool,
    has_report: bool,
    /// The store folder's name, for the viewer frame's URL.
    graph_id: Option<String>,
}

fn status_of(data: &Path, root: &str) -> ProjectStatus {
    let Ok(key) = config::root_key(root) else {
        return ProjectStatus {
            root: root.into(),
            state: "none",
            nodes: 0,
            edges: 0,
            communities: 0,
            updated_at: None,
            last_error: None,
            has_html: false,
            html_too_large: false,
            has_report: false,
            graph_id: None,
        };
    };
    let out = config::project_dir(data, &key);
    let meta = config::read_meta(&out);
    let has_graph = out.join(GRAPH_FILE).is_file();
    let state = if job(&key).is_some() {
        "building"
    } else if has_graph {
        "ready"
    } else if meta.last_error.is_some() {
        "error"
    } else {
        "none"
    };
    ProjectStatus {
        root: root.into(),
        state,
        nodes: meta.nodes,
        edges: meta.edges,
        communities: meta.communities,
        updated_at: meta.updated_at,
        last_error: meta.last_error,
        has_html: out.join(HTML_FILE).is_file(),
        html_too_large: std::fs::metadata(out.join(HTML_FILE))
            .is_ok_and(|meta| meta.len() > MAX_HTML_BYTES),
        has_report: out.join(REPORT_FILE).is_file(),
        graph_id: out.file_name().map(|n| n.to_string_lossy().into_owned()),
    }
}

fn display(path: Option<PathBuf>) -> Option<String> {
    path.map(|p| p.to_string_lossy().into_owned())
}

/// Graphify on this Mac, or with `host` (an environment id) on that machine.
#[tauri::command(async)]
pub fn code_graph_env_status(app: AppHandle, host: Option<String>) -> EnvStatus {
    if let Some(host) = host {
        return remote::env_status(&app, &host);
    }
    let graphify = runner::find("graphify");
    EnvStatus {
        uv_path: display(runner::find("uv")),
        installed: graphify.is_some(),
        graphify_path: display(graphify),
        mcp_path: display(runner::mcp_runner().map(|(bin, _)| bin)),
        installing: INSTALLING.load(Ordering::Acquire),
        install_error: None,
        host_state: None,
    }
}

/// Installs Graphify with uv in the background; `code-graph:install` reports
/// `running`, then `done` or `error` with the reason.
#[tauri::command(async)]
pub fn code_graph_install(app: AppHandle, host: Option<String>) -> Result<(), String> {
    if let Some(host) = host {
        // Already installing there: its running install reports on its own.
        if remote::install(&app, &host)? {
            let _ = app.emit(INSTALL_EVENT, json!({"state": "running", "host": host}));
        }
        return Ok(());
    }
    let uv = runner::find("uv")
        .ok_or("uv is not installed. Install it with `brew install uv`, then try again.")?;
    let log = data_dir(&app)?.join(config::STORE_DIR).join("install.log");
    std::fs::create_dir_all(log.parent().unwrap_or(Path::new("/"))).map_err(|e| e.to_string())?;
    if INSTALLING.swap(true, Ordering::AcqRel) {
        return Ok(());
    }
    let _ = app.emit(INSTALL_EVENT, json!({"state": "running"}));
    std::thread::spawn(move || {
        let result = runner::install(&uv, &log);
        INSTALLING.store(false, Ordering::Release);
        let payload = match result {
            Ok(()) => json!({"state": "done"}),
            Err(error) => json!({"state": "error", "message": error}),
        };
        let _ = app.emit(INSTALL_EVENT, payload);
    });
    Ok(())
}

#[tauri::command(async)]
pub fn code_graph_settings(app: AppHandle) -> Result<Settings, String> {
    Ok(config::load_settings(&data_dir(&app)?))
}

#[tauri::command(async)]
pub fn code_graph_save_settings(app: AppHandle, settings: Settings) -> Result<Settings, String> {
    let dir = data_dir(&app)?;
    let before = config::load_settings(&dir);
    config::save_settings(&dir, &settings)?;
    if before.enabled != settings.enabled {
        remote::sync_enabled(&app, settings.enabled);
    }
    Ok(settings)
}

#[tauri::command(async)]
pub fn code_graph_status(app: AppHandle, roots: Vec<String>) -> Result<Vec<ProjectStatus>, String> {
    let data = data_dir(&app)?;
    let remote_roots: Vec<&String> = roots
        .iter()
        .filter(|root| config::is_remote(root))
        .collect();
    let mut remote = remote::statuses(&app, &remote_roots);
    Ok(roots
        .iter()
        .map(|root| {
            remote
                .remove(root)
                .unwrap_or_else(|| status_of(&data, root))
        })
        .collect())
}

/// Builds (or, with `rebuild`, fully re-scans) a project's graph in the
/// background. Returns at once; progress arrives as `code-graph:progress`.
#[tauri::command(async)]
pub fn code_graph_build(app: AppHandle, root: String, rebuild: bool) -> Result<(), String> {
    let data = data_dir(&app)?;
    if !config::load_settings(&data).enabled {
        return Err("Turn on Code Graph in Settings first".into());
    }
    if config::is_remote(&root) {
        remote::build(&app, &root, rebuild)?;
        let _ = app.emit(PROGRESS_EVENT, json!({"root": root, "state": "building"}));
        return Ok(());
    }
    let key = config::root_key(&root)?;
    if !key.is_dir() {
        return Err(format!("{} is not a folder", key.display()));
    }
    let graphify = runner::find("graphify")
        .ok_or("Graphify is not installed. Install it from Settings > Semantic Search.")?;
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut jobs = JOBS.lock().map_err(|_| "Code graph unavailable")?;
        let jobs = jobs.get_or_insert_with(HashMap::new);
        if jobs.contains_key(&key) {
            return Ok(());
        }
        jobs.insert(key.clone(), cancel.clone());
    }
    let out = config::project_dir(&data, &key);
    let _ = app.emit(PROGRESS_EVENT, json!({"root": root, "state": "building"}));
    std::thread::spawn(move || {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            build(&app, &graphify, &root, &key, &out, rebuild, &cancel)
        }))
        .unwrap_or_else(|_| Err("The code graph build crashed".into()));
        let meta = match result {
            Ok(meta) => meta,
            Err(error) => Meta {
                root: key.to_string_lossy().into_owned(),
                last_error: Some(error),
                ..config::read_meta(&out)
            },
        };
        // Stop or Remove is not a failure: keep the last good meta, and never
        // re-create a store Remove just deleted.
        if !cancel.load(Ordering::Acquire) {
            let _ = config::write_meta(&out, &meta);
        }
        if let Ok(mut jobs) = JOBS.lock() {
            if let Some(jobs) = jobs.as_mut() {
                jobs.remove(&key);
            }
        }
        if let Ok(data) = data_dir(&app) {
            let _ = app.emit(PROGRESS_EVENT, status_of(&data, &root));
        }
    });
    Ok(())
}

fn build(
    app: &AppHandle,
    graphify: &Path,
    root: &str,
    key: &Path,
    out: &Path,
    rebuild: bool,
    cancel: &AtomicBool,
) -> Result<Meta, String> {
    std::fs::create_dir_all(out).map_err(|e| e.to_string())?;
    for (step, args) in ["extract", "cluster"]
        .into_iter()
        .zip(runner::build_steps(key, out, rebuild))
    {
        let _ = app.emit(
            PROGRESS_EVENT,
            json!({"root": root, "state": "building", "step": step}),
        );
        runner::run_step(graphify, out, &args, cancel)?;
    }
    let raw = std::fs::read_to_string(out.join(GRAPH_FILE))
        .map_err(|e| format!("Graphify wrote no graph: {e}"))?;
    let (nodes, edges, communities) = config::graph_counts(&raw)?;
    Ok(Meta {
        root: key.to_string_lossy().into_owned(),
        nodes,
        edges,
        communities,
        updated_at: Some(now_ms()),
        last_error: None,
    })
}

#[tauri::command(async)]
pub fn code_graph_cancel(app: AppHandle, root: String) -> Result<(), String> {
    if config::is_remote(&root) {
        remote::cancel(&app, &root)?;
        let _ = app.emit(PROGRESS_EVENT, json!({"root": root}));
        return Ok(());
    }
    if let Some(cancel) = job(&config::root_key(&root)?) {
        cancel.store(true, Ordering::Release);
    }
    Ok(())
}

/// Stops a running build and deletes the project's stored graph.
#[tauri::command(async)]
pub fn code_graph_remove(app: AppHandle, root: String) -> Result<(), String> {
    if config::is_remote(&root) {
        remote::remove(&app, &root)?;
        let _ = app.emit(PROGRESS_EVENT, json!({"root": root}));
        return Ok(());
    }
    let data = data_dir(&app)?;
    let key = config::root_key(&root)?;
    if let Some(cancel) = job(&key) {
        // Cancel kills Graphify's process group within a poll, so this is short.
        cancel.store(true, Ordering::Release);
        for _ in 0..100 {
            if job(&key).is_none() {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        if job(&key).is_some() {
            return Err("The build is still stopping. Try again in a moment.".into());
        }
    }
    let out = config::project_dir(&data, &key);
    if out.exists() {
        std::fs::remove_dir_all(&out).map_err(|e| e.to_string())?;
    }
    let _ = app.emit(PROGRESS_EVENT, status_of(&data, &root));
    Ok(())
}

/// The `graphify` MCP server for a session in `cwd`, when Code Graph is on
/// and `cwd`'s project (or a parent folder) has a built graph.
#[tauri::command(async)]
pub fn code_graph_mcp_spec(app: AppHandle, cwd: String) -> Option<crate::shared_mcp::LaunchSpec> {
    let data = data_dir(&app).ok()?;
    if !config::load_settings(&data).enabled {
        return None;
    }
    let out = mcp::ready_dir(&data, &cwd)?;
    Some(mcp::launch_spec(&out, runner::mcp_runner()?))
}

/// A short `GRAPH_REPORT.md` excerpt, only when the session would also get
/// the MCP server.
#[tauri::command(async)]
pub fn code_graph_summary(app: AppHandle, cwd: String) -> Option<String> {
    code_graph_mcp_spec(app.clone(), cwd.clone())?;
    mcp::summary(&data_dir(&app).ok()?, &cwd)
}

fn html_path(app: &AppHandle, root: &str) -> Result<PathBuf, String> {
    let out = config::project_dir(&data_dir(app)?, &config::root_key(root)?);
    let html = out.join(HTML_FILE);
    if !html.is_file() {
        return Err("This project has no graph yet. Build it first.".into());
    }
    Ok(html)
}

fn read_html(html: &Path) -> Result<String, String> {
    let size = std::fs::metadata(html).map_err(|e| e.to_string())?.len();
    if size > MAX_HTML_BYTES {
        return Err("The graph is too large to show here. Open it in the browser.".into());
    }
    std::fs::read_to_string(html).map_err(|e| e.to_string())
}

/// The stored `graph.html` for a `graph_id`; anything but a hash, or a
/// machine's `remote-<environment>-<hash>` viewer copy, is refused.
pub fn stored_html(data_dir: &Path, graph_id: &str) -> Option<String> {
    if graph_id.starts_with(remote::GRAPH_PREFIX) {
        return read_html(&remote::cache_path(data_dir, graph_id)?).ok();
    }
    if !remote::valid_hash(graph_id) {
        return None;
    }
    let html = data_dir
        .join(config::STORE_DIR)
        .join(graph_id)
        .join(HTML_FILE);
    read_html(&html).ok()
}

#[tauri::command(async)]
pub fn code_graph_open_in_browser(app: AppHandle, root: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let html = if config::is_remote(&root) {
        remote::fetch_html(&app, &root)?
    } else {
        html_path(&app, &root)?
    };
    app.opener()
        .open_path(html.to_string_lossy(), None::<&str>)
        .map_err(|e| format!("Could not open the graph in a browser: {e}"))
}

/// Readies a project's graph for the in-app viewer: a machine's graph is
/// copied into the local viewer cache first. Nothing to do on this Mac.
#[tauri::command(async)]
pub fn code_graph_prepare_view(app: AppHandle, root: String) -> Result<(), String> {
    if config::is_remote(&root) {
        remote::fetch_html(&app, &root)?;
    }
    Ok(())
}

/// Pushes the desktop's Code graph switch to every connected machine.
pub fn sync_remote_enabled(app: &AppHandle) {
    if let Ok(dir) = data_dir(app) {
        remote::sync_enabled(app, config::load_settings(&dir).enabled);
    }
}
