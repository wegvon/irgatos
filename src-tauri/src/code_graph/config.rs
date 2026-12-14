//! Settings, per-project storage paths and `meta.json` for code graphs.
//!
//! Every project's artifacts live under
//! `<app_data>/code-graph/<sha256 of its canonical root>/`, never inside the
//! project, so its `git status` stays clean.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub const CONFIG_FILE: &str = "code-graph.json";
pub const STORE_DIR: &str = "code-graph";
pub const META_FILE: &str = "meta.json";
pub const GRAPH_FILE: &str = "graph.json";
pub const REPORT_FILE: &str = "GRAPH_REPORT.md";
pub const HTML_FILE: &str = "graph.html";
pub const DEFAULT_REFRESH_MINUTES: u32 = 30;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub enabled: bool,
    /// 0 turns periodic refresh off.
    pub auto_refresh_minutes: u32,
    /// Also build the open project's first graph unasked. Off by default:
    /// refresh only touches graphs the user built.
    pub auto_build_active: bool,
    /// Also refresh built graphs of projects on connected machines.
    pub include_remote: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            enabled: true,
            auto_refresh_minutes: DEFAULT_REFRESH_MINUTES,
            auto_build_active: false,
            include_remote: true,
        }
    }
}

/// What the last build of one project left behind.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Meta {
    pub root: String,
    pub nodes: usize,
    pub edges: usize,
    pub communities: usize,
    /// Unix milliseconds of the last successful build.
    pub updated_at: Option<i64>,
    pub last_error: Option<String>,
}

pub fn load_settings(dir: &Path) -> Settings {
    std::fs::read_to_string(dir.join(CONFIG_FILE))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

pub fn save_settings(dir: &Path, settings: &Settings) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    crate::state_file::write_json_atomic(&dir.join(CONFIG_FILE), settings, true)
}

pub fn is_remote(path: &str) -> bool {
    path.starts_with(crate::remote::REMOTE_PREFIX)
}

/// The canonical path a local project is stored under. A folder that no
/// longer exists keeps its expanded path, so its graph can still be removed.
pub fn root_key(root: &str) -> Result<PathBuf, String> {
    if is_remote(root) {
        return Err("A project on a machine is stored by that machine".into());
    }
    let expanded = crate::fs::expand_home(root.trim());
    if expanded.as_os_str().is_empty() {
        return Err("No project folder".into());
    }
    Ok(std::fs::canonicalize(&expanded).unwrap_or(expanded))
}

pub fn project_dir(data_dir: &Path, key: &Path) -> PathBuf {
    let hash = Sha256::digest(key.to_string_lossy().as_bytes());
    let hex: String = hash.iter().map(|b| format!("{b:02x}")).collect();
    data_dir.join(STORE_DIR).join(hex)
}

pub fn read_meta(out: &Path) -> Meta {
    std::fs::read_to_string(out.join(META_FILE))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

pub fn write_meta(out: &Path, meta: &Meta) -> Result<(), String> {
    std::fs::create_dir_all(out).map_err(|e| e.to_string())?;
    crate::state_file::write_json_atomic(&out.join(META_FILE), meta, true)
}

/// Node, edge and community counts of a Graphify `graph.json`
/// (networkx node-link: `nodes` with a `community` id, `links` or `edges`).
pub fn graph_counts(raw: &str) -> Result<(usize, usize, usize), String> {
    let value: Value = serde_json::from_str(raw).map_err(|e| format!("graph.json: {e}"))?;
    let nodes = value["nodes"].as_array().map(Vec::as_slice).unwrap_or(&[]);
    let edges = value["links"]
        .as_array()
        .or_else(|| value["edges"].as_array())
        .map_or(0, Vec::len);
    let communities: HashSet<String> = nodes
        .iter()
        .filter_map(|node| match &node["community"] {
            Value::Null => None,
            other => Some(other.to_string()),
        })
        .collect();
    Ok((nodes.len(), edges, communities.len()))
}
