//! Code graphs of projects on connected machines. Every command for a
//! `remote://<environment>/<path>` project is answered by that machine's
//! Irgatos Host (`host/code-graph.ts`), which builds offline on its own disk;
//! no source code crosses the network. The desktop only keeps a cached copy
//! of a graph's `graph.html` to show it.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use base64::Engine as _;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use super::config::STORE_DIR;
use super::{EnvStatus, ProjectStatus, MAX_HTML_BYTES};

/// A machine that cannot be reached right now.
pub const HOST_OFFLINE: &str = "hostOffline";
/// A machine whose Irgatos Host predates code graphs.
pub const HOST_UNSUPPORTED: &str = "hostUnsupported";
/// Remote graph ids are `remote-<environment>-<64 hex>`.
pub const GRAPH_PREFIX: &str = "remote-";
const CACHE_DIR: &str = "remote-cache";
const HOST_TIMEOUT: Duration = Duration::from_secs(30);
const UPDATE_HOST: &str = "This machine's Irgatos Host predates code graphs. Update it in Settings > Connections (Update Host).";

#[derive(Debug, PartialEq)]
pub enum HostError {
    Unsupported,
    Offline(String),
}

impl HostError {
    pub fn message(self) -> String {
        match self {
            HostError::Unsupported => UPDATE_HOST.into(),
            HostError::Offline(error) => error,
        }
    }
}

/// An older host answers an unknown method as unsupported (HTTP 400); a
/// proxy in front of one may answer 404.
pub fn classify(error: String) -> HostError {
    if error.contains("Unsupported host method") || error.contains("HTTP 404") {
        HostError::Unsupported
    } else {
        HostError::Offline(error)
    }
}

pub fn split(root: &str) -> Result<(String, String), String> {
    crate::remote::split_remote_path(root)
        .ok_or_else(|| format!("{root} is not a path on a machine"))
}

fn call(
    app: &AppHandle,
    environment: &str,
    method: &str,
    params: Value,
) -> Result<Value, HostError> {
    let machine = crate::remote::connected_machines(app)
        .into_iter()
        .find(|(_, env, _)| env == environment)
        .map(|(id, _, _)| id)
        .ok_or_else(|| {
            HostError::Offline("The machine this project is on is not connected".into())
        })?;
    let state = app.state::<crate::remote::RemoteConnections>();
    crate::remote::request_timeout(app, &state, &machine, method, params, HOST_TIMEOUT)
        .map_err(classify)
}

fn call_for(
    app: &AppHandle,
    root: &str,
    method: &str,
    rebuild: Option<bool>,
) -> Result<Value, String> {
    let (environment, path) = split(root)?;
    let mut params = json!({ "root": path });
    if let Some(rebuild) = rebuild {
        params["rebuild"] = json!(rebuild);
    }
    call(app, &environment, method, params).map_err(HostError::message)
}

pub fn build(app: &AppHandle, root: &str, rebuild: bool) -> Result<(), String> {
    call_for(app, root, "codeGraph.build", Some(rebuild)).map(drop)
}

pub fn cancel(app: &AppHandle, root: &str) -> Result<(), String> {
    call_for(app, root, "codeGraph.cancel", None).map(drop)
}

pub fn remove(app: &AppHandle, root: &str) -> Result<(), String> {
    call_for(app, root, "codeGraph.remove", None)?;
    if let Some((environment, _)) = crate::remote::split_remote_path(root) {
        // The cached viewer copy goes with the graph.
        if let Ok(dir) = app.path().app_data_dir() {
            let _ = std::fs::remove_dir_all(cache_dir(&dir, &environment));
        }
    }
    Ok(())
}

/// Starts an install there; false when one is already running.
pub fn install(app: &AppHandle, environment: &str) -> Result<bool, String> {
    call(app, environment, "codeGraph.install", json!({}))
        .map(|value| value["started"].as_bool().unwrap_or(false))
        .map_err(HostError::message)
}

fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

/// Graphify on a machine; `host_state` says whether it could be asked.
pub fn env_status(app: &AppHandle, environment: &str) -> EnvStatus {
    let empty = |state: &str, error: Option<String>| EnvStatus {
        uv_path: None,
        graphify_path: None,
        mcp_path: None,
        installed: false,
        installing: false,
        install_error: error,
        host_state: Some(state.to_string()),
    };
    match call(app, environment, "codeGraph.env", json!({})) {
        Ok(value) => EnvStatus {
            uv_path: text(&value, "uvPath"),
            graphify_path: text(&value, "graphifyPath"),
            mcp_path: text(&value, "mcpPath"),
            installed: value["installed"].as_bool().unwrap_or(false),
            installing: value["installing"].as_bool().unwrap_or(false),
            install_error: text(&value, "installError"),
            host_state: Some("online".into()),
        },
        Err(HostError::Unsupported) => empty(HOST_UNSUPPORTED, None),
        Err(HostError::Offline(error)) => empty(HOST_OFFLINE, Some(error)),
    }
}

pub fn unavailable(root: &str, state: &'static str, error: Option<String>) -> ProjectStatus {
    ProjectStatus {
        root: root.into(),
        state,
        nodes: 0,
        edges: 0,
        communities: 0,
        updated_at: None,
        last_error: error,
        has_html: false,
        html_too_large: false,
        has_report: false,
        graph_id: None,
    }
}

/// A host's status entry for `root`, its graph id scoped to the machine.
pub fn from_host(root: &str, environment: &str, item: &Value) -> ProjectStatus {
    let count = |key: &str| item[key].as_u64().unwrap_or(0) as usize;
    let state = match item["state"].as_str() {
        Some("building") => "building",
        Some("ready") => "ready",
        Some("error") => "error",
        _ => "none",
    };
    let graph_id = item["graphId"]
        .as_str()
        .filter(|id| valid_hash(id) && valid_environment(environment))
        .map(|id| format!("{GRAPH_PREFIX}{environment}-{id}"));
    ProjectStatus {
        root: root.into(),
        state,
        nodes: count("nodes"),
        edges: count("edges"),
        communities: count("communities"),
        updated_at: item["updatedAt"].as_i64(),
        last_error: text(item, "lastError"),
        has_html: item["hasHtml"].as_bool().unwrap_or(false),
        html_too_large: item["htmlTooLarge"].as_bool().unwrap_or(false),
        has_report: item["hasReport"].as_bool().unwrap_or(false),
        graph_id,
    }
}

/// Statuses of remote `roots`, one host request per machine.
pub fn statuses(app: &AppHandle, roots: &[&String]) -> HashMap<String, ProjectStatus> {
    let mut by_host: HashMap<String, Vec<(String, String)>> = HashMap::new();
    let mut out = HashMap::new();
    for root in roots {
        match split(root) {
            Ok((environment, path)) => by_host
                .entry(environment)
                .or_default()
                .push((root.to_string(), path)),
            Err(error) => {
                out.insert(root.to_string(), unavailable(root, "none", Some(error)));
            }
        }
    }
    for (environment, items) in by_host {
        let paths: Vec<&String> = items.iter().map(|(_, path)| path).collect();
        let answer = call(
            app,
            &environment,
            "codeGraph.status",
            json!({ "roots": paths }),
        );
        for (index, (root, _)) in items.iter().enumerate() {
            let status = match &answer {
                Ok(list) => list
                    .get(index)
                    .map(|item| from_host(root, &environment, item))
                    .unwrap_or_else(|| unavailable(root, "none", None)),
                Err(HostError::Unsupported) => unavailable(root, HOST_UNSUPPORTED, None),
                Err(HostError::Offline(error)) => {
                    unavailable(root, HOST_OFFLINE, Some(error.clone()))
                }
            };
            out.insert(root.clone(), status);
        }
    }
    out
}

pub fn valid_hash(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

fn valid_environment(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// `remote-<environment>-<hash>` split into its parts, or None.
pub fn parse_graph_id(graph_id: &str) -> Option<(&str, &str)> {
    let rest = graph_id.strip_prefix(GRAPH_PREFIX)?;
    let split = rest.len().checked_sub(65)?;
    let (environment, hash) = (&rest[..split], &rest[split..]);
    let hash = hash.strip_prefix('-')?;
    (valid_environment(environment) && valid_hash(hash)).then_some((environment, hash))
}

fn cache_dir(data_dir: &Path, environment: &str) -> PathBuf {
    data_dir.join(STORE_DIR).join(CACHE_DIR).join(environment)
}

/// Where the viewer copy of a remote graph lives; None for a bad id.
pub fn cache_path(data_dir: &Path, graph_id: &str) -> Option<PathBuf> {
    let (environment, hash) = parse_graph_id(graph_id)?;
    Some(cache_dir(data_dir, environment).join(format!("{hash}.html")))
}

/// Downloads a remote project's `graph.html` into the local viewer cache,
/// in chunks, up to the viewer's size cap. Returns the cached file.
pub fn fetch_html(app: &AppHandle, root: &str) -> Result<PathBuf, String> {
    let (environment, path) = split(root)?;
    let list = call(
        app,
        &environment,
        "codeGraph.status",
        json!({ "roots": [path] }),
    )
    .map_err(HostError::message)?;
    let status = from_host(root, &environment, list.get(0).unwrap_or(&Value::Null));
    let graph_id = status
        .graph_id
        .filter(|_| status.has_html)
        .ok_or("This project has no graph yet. Build it first.")?;
    if status.html_too_large {
        return Err("The graph is too large to show here.".into());
    }
    let hash = &graph_id[graph_id.len() - 64..];
    let bytes = assemble_html(|offset| {
        call(
            app,
            &environment,
            "codeGraph.readHtml",
            json!({ "graphId": hash, "offset": offset }),
        )
        .map_err(HostError::message)
    })?;
    let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let file = cache_path(&data_dir, &graph_id).ok_or("Invalid graph")?;
    std::fs::create_dir_all(file.parent().unwrap_or(Path::new("/"))).map_err(|e| e.to_string())?;
    crate::state_file::write_atomic(&file, &bytes)?;
    Ok(file)
}

/// Joins a host's base64 `graph.html` chunks, read from each next offset,
/// refusing more than the viewer's cap or a chunk that makes no progress.
pub fn assemble_html(
    mut read: impl FnMut(usize) -> Result<Value, String>,
) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    loop {
        let chunk = read(bytes.len())?;
        let done = chunk["done"].as_bool() == Some(true);
        let data = base64::engine::general_purpose::STANDARD
            .decode(chunk["data"].as_str().unwrap_or(""))
            .map_err(|_| "Invalid graph data from the host")?;
        if data.is_empty() && !done {
            return Err("The host sent an empty graph chunk".into());
        }
        bytes.extend_from_slice(&data);
        if bytes.len() as u64 > MAX_HTML_BYTES {
            return Err("The graph is too large to show here.".into());
        }
        if done {
            return Ok(bytes);
        }
    }
}

/// Tells every connected machine whether code graphs are on, so remote
/// sessions follow the desktop's switch. Best effort, in the background.
pub fn sync_enabled(app: &AppHandle, enabled: bool) {
    let app = app.clone();
    std::thread::spawn(move || {
        for (_, environment, _) in crate::remote::connected_machines(&app) {
            let _ = call(
                &app,
                &environment,
                "codeGraph.saveSettings",
                json!({ "enabled": enabled }),
            );
        }
    });
}
