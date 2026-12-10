//! MemoryBear: a self-hosted long-term memory service each Irgat can recall
//! from before a turn and write finished turns into afterwards.
//!
//! Every Irgat is one MemoryBear end user (`irgat:<id>`), and the memory all
//! Irgats share is another (`irgat:team`). The endpoint usually sits on a
//! private VPS or a Tailscale network, so private hosts are allowed; plain
//! http only goes to such hosts, never across the public internet. The key
//! lives beside the other integration keys and never reaches the webview,
//! and everything sent is scrubbed of secrets first.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use time::format_description::well_known::Rfc3339;
use url::{Host, Url};

mod cache;
mod client;
mod endpoint;
mod recall;
mod scrub;
#[cfg(test)]
mod tests;
mod validate;

use cache::*;
use client::*;
use endpoint::*;
use recall::*;
use scrub::*;
use validate::*;

pub(crate) use endpoint::base_url;

const CONFIG_FILE: &str = "memory-bear.json";
const KEY_FILE: &str = "memory-bear-key";
const TEAM_OTHER_ID: &str = "irgat:team";
const TEAM_NAME: &str = "Team";
/// A slow or offline server must never hold up a chat turn for long.
const AUTO_RECALL_TIMEOUT_MS: u64 = 3_000;
const MIN_TIMEOUT_MS: u64 = 250;
const MAX_TIMEOUT_MS: u64 = 30_000;
const TEST_TIMEOUT: Duration = Duration::from_secs(10);
const INGEST_TIMEOUT: Duration = Duration::from_secs(20);
/// MemoryBear refuses messages over 12 000 characters.
const MAX_MESSAGE_CHARS: usize = 10_000;
const MAX_MESSAGES: usize = 20;
const MAX_QUERY_CHARS: usize = 2_000;
const MAX_ITEMS: usize = 12;
const MAX_ITEM_CHARS: usize = 1_500;
const MAX_ERROR_CHARS: usize = 200;
/// Recalled items MemoryBear scores below this are noise, not memory.
const MIN_ITEM_SCORE: f64 = 0.25;
/// A negative synthesis ("no relevant memory found") is at most this long.
const MAX_NON_ANSWER_CHARS: usize = 240;
pub const STRATEGIES: [&str; 4] = ["express", "quick", "normal", "deep"];
/// Sent to every window when the settings change, so none keeps a stale copy.
pub const SETTINGS_EVENT: &str = "memory-bear:settings";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
struct Config {
    enabled: bool,
    endpoint: String,
    auto_recall: bool,
    auto_ingest: bool,
    recall_strategy: String,
    enable_rerank: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            enabled: false,
            endpoint: String::new(),
            auto_recall: true,
            auto_ingest: true,
            recall_strategy: "quick".into(),
            enable_rerank: true,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryBearSettings {
    enabled: bool,
    endpoint: String,
    has_key: bool,
    auto_recall: bool,
    auto_ingest: bool,
    recall_strategy: String,
    enable_rerank: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryBearTestResult {
    ok: bool,
    latency_ms: u64,
    status: String,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecallItem {
    /// "irgat" or "team".
    source: &'static str,
    value: Value,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MemoryBearRecallResult {
    /// What MemoryBear recalls from this Irgat's own memory.
    answer: Option<String>,
    /// What it recalls from the memory every Irgat shares.
    team_answer: Option<String>,
    items: Vec<RecallItem>,
    latency_ms: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestMessage {
    role: String,
    content: String,
    #[serde(default, alias = "dialog_at")]
    dialog_at: Option<String>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
struct OutgoingMessage {
    role: String,
    content: String,
    dialog_at: String,
}

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

fn load_config(dir: &Path) -> Config {
    std::fs::read_to_string(dir.join(CONFIG_FILE))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn read_key(dir: &Path) -> Result<Option<String>, String> {
    crate::voice::read_secret(&dir.join(KEY_FILE))
}

fn settings(dir: &Path) -> Result<MemoryBearSettings, String> {
    let config = load_config(dir);
    Ok(MemoryBearSettings {
        enabled: config.enabled,
        endpoint: config.endpoint,
        has_key: read_key(dir)?.is_some(),
        auto_recall: config.auto_recall,
        auto_ingest: config.auto_ingest,
        recall_strategy: config.recall_strategy,
        enable_rerank: config.enable_rerank,
    })
}

/// The config and key while MemoryBear is on and complete.
fn active(dir: &Path) -> Result<(Config, String), String> {
    let config = load_config(dir);
    if !config.enabled || config.endpoint.trim().is_empty() {
        return Err("MemoryBear is off in Settings".into());
    }
    let key = read_key(dir)?.ok_or("MemoryBear has no API key in Settings")?;
    Ok((config, key))
}

#[tauri::command(async)]
pub fn memory_bear_settings(app: AppHandle) -> Result<MemoryBearSettings, String> {
    settings(&data_dir(&app)?)
}

/// `key`: None leaves the stored key alone, "" removes it. MemoryBear only
/// turns on with both an endpoint and a key.
#[allow(clippy::too_many_arguments)]
#[tauri::command(async)]
pub fn memory_bear_save_settings(
    app: AppHandle,
    enabled: bool,
    endpoint: String,
    key: Option<String>,
    auto_recall: bool,
    auto_ingest: bool,
    recall_strategy: String,
    enable_rerank: bool,
) -> Result<MemoryBearSettings, String> {
    static SAVES: Mutex<()> = Mutex::new(());
    let _save = SAVES.lock().unwrap_or_else(PoisonError::into_inner);
    let dir = data_dir(&app)?;
    let endpoint = endpoint.trim().to_string();
    if !endpoint.is_empty() {
        base_url(&endpoint)?;
    }
    let recall_strategy = strategy_or(Some(&recall_strategy), "quick")?;
    if let Some(key) = key {
        crate::voice::store_secret(&dir.join(KEY_FILE), &key)?;
    }
    let has_key = read_key(&dir)?.is_some();
    let config = Config {
        enabled: enabled && has_key && !endpoint.is_empty(),
        endpoint,
        auto_recall,
        auto_ingest,
        recall_strategy,
        enable_rerank,
    };
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    crate::state_file::write_json_atomic(&dir.join(CONFIG_FILE), &config, true)?;
    // Another endpoint or key may be another workspace with other end users.
    forget_end_users();
    let saved = settings(&dir)?;
    let _ = app.emit(SETTINGS_EVENT, &saved);
    Ok(saved)
}

/// Creates (or finds) the team's end user: reachability, the key and the
/// workspace in one call.
#[tauri::command(async)]
pub fn memory_bear_test(app: AppHandle) -> Result<MemoryBearTestResult, String> {
    let dir = data_dir(&app)?;
    let config = load_config(&dir);
    if config.endpoint.trim().is_empty() {
        return Err("Enter the MemoryBear endpoint first".into());
    }
    let key = read_key(&dir)?.ok_or("Save a MemoryBear API key first")?;
    Ok(test_connection(&config.endpoint, &key))
}

fn test_connection(endpoint: &str, key: &str) -> MemoryBearTestResult {
    let started = Instant::now();
    let outcome = Client::new(endpoint, key).and_then(|client| {
        // Ask the server itself rather than trusting an earlier answer.
        forget_end_user(&client, TEAM_OTHER_ID);
        client.end_user(TEAM_OTHER_ID, TEAM_NAME, started + TEST_TIMEOUT)
    });
    let latency_ms = started.elapsed().as_millis() as u64;
    match outcome {
        Ok(_) => MemoryBearTestResult {
            ok: true,
            latency_ms,
            status: "Connected".into(),
        },
        Err(error) => MemoryBearTestResult {
            ok: false,
            latency_ms,
            status: error,
        },
    }
}

/// A deleted Irgat's end user leaves the cache with it.
#[tauri::command(async)]
pub fn memory_bear_forget_irgat(irgat_id: String) -> Result<(), String> {
    forget_other_id(&irgat_other_id(&irgat_id)?);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(async)]
pub fn memory_bear_recall(
    app: AppHandle,
    irgat_id: String,
    irgat_name: String,
    query: String,
    include_team: bool,
    strategy: Option<String>,
    timeout_ms: Option<u64>,
    auto: Option<bool>,
    team_only: Option<bool>,
) -> Result<MemoryBearRecallResult, String> {
    let (config, key) = active(&data_dir(&app)?)?;
    if auto == Some(true) && !config.auto_recall {
        return Err("Automatic recall is off in Settings".into());
    }
    let scrub = |value: &mut Value| crate::secrets::scrub_for_model(&app, value);
    let scope = match (team_only == Some(true), include_team) {
        (true, _) => Scope::Team,
        (false, true) => Scope::OwnAndTeam,
        (false, false) => Scope::Own,
    };
    let result = recall_scoped(
        &config,
        &key,
        &irgat_id,
        &irgat_name,
        &query,
        scope,
        strategy.as_deref(),
        timeout_ms,
        &scrub,
    );
    crate::system_health::record_recall(
        result
            .as_ref()
            .map(|recall| recall.latency_ms)
            .map_err(String::as_str),
    );
    result
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
fn recall_with(
    config: &Config,
    key: &str,
    irgat_id: &str,
    irgat_name: &str,
    query: &str,
    include_team: bool,
    strategy: Option<&str>,
    timeout_ms: Option<u64>,
    scrub: &dyn Fn(&mut Value),
) -> Result<MemoryBearRecallResult, String> {
    let scope = if include_team {
        Scope::OwnAndTeam
    } else {
        Scope::Own
    };
    recall_scoped(
        config, key, irgat_id, irgat_name, query, scope, strategy, timeout_ms, scrub,
    )
}

#[allow(clippy::too_many_arguments)]
fn recall_scoped(
    config: &Config,
    key: &str,
    irgat_id: &str,
    irgat_name: &str,
    query: &str,
    scope: Scope,
    strategy: Option<&str>,
    timeout_ms: Option<u64>,
    scrub: &dyn Fn(&mut Value),
) -> Result<MemoryBearRecallResult, String> {
    let other_id = irgat_other_id(irgat_id)?;
    let query = clip(scrub_text(query.trim(), scrub).trim(), MAX_QUERY_CHARS);
    if query.is_empty() {
        return Err("query is empty".into());
    }
    let strategy = strategy_or(strategy, &config.recall_strategy)?;
    let timeout = timeout_ms
        .unwrap_or(AUTO_RECALL_TIMEOUT_MS)
        .clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
    let client = Client::new(&config.endpoint, key)?;
    let name = display_name(irgat_name, &other_id);
    let mut result = client.recall(
        (&other_id, &name),
        scope,
        &query,
        &strategy,
        config.enable_rerank,
        Instant::now() + Duration::from_millis(timeout),
    )?;
    scrub_recall(&mut result, scrub);
    Ok(result)
}

#[tauri::command(async)]
pub fn memory_bear_ingest(
    app: AppHandle,
    irgat_id: String,
    irgat_name: String,
    conversation_id: String,
    messages: Vec<IngestMessage>,
    team: Option<bool>,
) -> Result<(), String> {
    let (config, key) = active(&data_dir(&app)?)?;
    // Every write is automatic; the setting decides, whatever a window cached.
    if !config.auto_ingest {
        return Ok(());
    }
    let scrub = |value: &mut Value| crate::secrets::scrub_for_model(&app, value);
    ingest_with(
        &config,
        &key,
        &irgat_id,
        &irgat_name,
        &conversation_id,
        messages,
        team == Some(true),
        &scrub,
    )
}

#[allow(clippy::too_many_arguments)]
fn ingest_with(
    config: &Config,
    key: &str,
    irgat_id: &str,
    irgat_name: &str,
    conversation_id: &str,
    messages: Vec<IngestMessage>,
    team: bool,
    scrub: &dyn Fn(&mut Value),
) -> Result<(), String> {
    let other_id = irgat_other_id(irgat_id)?;
    let conversation_id = conversation_id.trim();
    if conversation_id.is_empty() || conversation_id.len() > 200 {
        return Err("conversation id must be 1-200 characters".into());
    }
    let messages = prepare_messages(messages, scrub)?;
    if messages.is_empty() {
        return Ok(());
    }
    let client = Client::new(&config.endpoint, key)?;
    let name = display_name(irgat_name, &other_id);
    let end_user = if team {
        (TEAM_OTHER_ID, TEAM_NAME)
    } else {
        (other_id.as_str(), name.as_str())
    };
    client.ingest(
        end_user,
        conversation_id,
        &messages,
        Instant::now() + INGEST_TIMEOUT,
    )
}
