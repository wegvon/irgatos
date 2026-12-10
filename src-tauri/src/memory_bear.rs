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

/// `http(s)://host[:port][/prefix]`, without a trailing `/v1`. Private,
/// loopback and Tailscale hosts are allowed; plain http only reaches those.
pub(crate) fn base_url(endpoint: &str) -> Result<Url, String> {
    let mut url = Url::parse(endpoint.trim())
        .map_err(|_| "The MemoryBear endpoint is not a valid URL".to_string())?;
    if !matches!(url.scheme(), "http" | "https") || url.host().is_none() {
        return Err("The MemoryBear endpoint must be an http(s) URL".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("The MemoryBear endpoint must not carry a user name or password".into());
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err("The MemoryBear endpoint must not carry a query".into());
    }
    if url.scheme() == "http" && !private_host(&url) {
        return Err(
            "Use https for a MemoryBear endpoint on the internet; plain http only works on this Mac, a private network or Tailscale"
                .into(),
        );
    }
    let path = url.path().trim_end_matches('/');
    let path = path.strip_suffix("/v1").unwrap_or(path).to_string();
    url.set_path(&path);
    Ok(url)
}

/// This Mac, a private LAN, Tailscale (100.64.0.0/10, fd7a:115c:a1e0::/48,
/// `*.ts.net`) or a single-label MagicDNS name.
fn private_host(url: &Url) -> bool {
    match url.host() {
        Some(Host::Ipv4(ip)) => private_ip(IpAddr::V4(ip)),
        Some(Host::Ipv6(ip)) => private_ip(IpAddr::V6(ip)),
        Some(Host::Domain(domain)) => {
            let domain = domain.trim_end_matches('.').to_ascii_lowercase();
            domain == "localhost"
                || !domain.contains('.')
                || [".ts.net", ".local", ".internal", ".lan", ".home.arpa"]
                    .iter()
                    .any(|suffix| domain.ends_with(suffix))
        }
        None => false,
    }
}

/// Loopback, RFC 1918, Tailscale's CGNAT range or an IPv6 unique-local address.
fn private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, ..] = ip.octets();
            ip.is_loopback() || ip.is_private() || (a == 100 && (b & 0xc0) == 64)
        }
        IpAddr::V6(ip) => match ip.to_ipv4_mapped() {
            Some(v4) => private_ip(IpAddr::V4(v4)),
            None => ip.is_loopback() || (ip.segments()[0] & 0xfe00) == 0xfc00,
        },
    }
}

/// A plain-http name only goes where it resolves privately: the key and the
/// memories would otherwise cross the internet in the clear.
fn only_private(addrs: Vec<SocketAddr>) -> std::io::Result<Vec<SocketAddr>> {
    if addrs.is_empty() || addrs.iter().any(|addr| !private_ip(addr.ip())) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "the MemoryBear host name resolves to a public address; use https",
        ));
    }
    Ok(addrs)
}

fn api(base: &Url, route: &str) -> String {
    format!("{}/v1/{route}", base.as_str().trim_end_matches('/'))
}

/// `other_id -> end_user_id`, by endpoint and key, so a turn does not create
/// its end user again and another key or workspace never reuses an id.
/// Cleared when the settings change.
type EndUsers = HashMap<(String, String, String), String>;
static END_USERS: Mutex<Option<EndUsers>> = Mutex::new(None);

/// A short, one-way tag for the key; the key itself never sits in the cache.
fn key_fingerprint(key: &str) -> String {
    Sha256::digest(key.as_bytes())[..8]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn cache_key(client: &Client, other_id: &str) -> (String, String, String) {
    (
        client.base.to_string(),
        client.key_tag.clone(),
        other_id.to_string(),
    )
}

fn cached_end_user(client: &Client, other_id: &str) -> Option<String> {
    END_USERS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .as_ref()?
        .get(&cache_key(client, other_id))
        .cloned()
}

fn remember_end_user(client: &Client, other_id: &str, id: &str) {
    END_USERS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get_or_insert_with(HashMap::new)
        .insert(cache_key(client, other_id), id.to_string());
}

fn forget_end_user(client: &Client, other_id: &str) {
    if let Some(users) = END_USERS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .as_mut()
    {
        users.remove(&cache_key(client, other_id));
    }
}

/// Drops `other_id` under every endpoint and key.
fn forget_other_id(other_id: &str) {
    if let Some(users) = END_USERS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .as_mut()
    {
        users.retain(|(_, _, other), _| other != other_id);
    }
}

fn forget_end_users() {
    *END_USERS.lock().unwrap_or_else(PoisonError::into_inner) = None;
}

/// MemoryBear no longer knows the end user a cached id points at (it was
/// reset, or the user deleted it).
fn missing_end_user(error: &str) -> bool {
    let error = error.to_lowercase();
    error.contains("answered 404")
        || ((error.contains("end_user") || error.contains("end user"))
            && (error.contains("not found")
                || error.contains("not exist")
                || error.contains("invalid")))
}

fn clip(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((end, _)) => text[..end].to_string(),
        None => text.to_string(),
    }
}

fn server_message(raw: &str) -> Option<String> {
    let value: Value = serde_json::from_str(raw).ok()?;
    ["msg", "message", "detail", "error"]
        .iter()
        .find_map(|field| value.get(field).and_then(Value::as_str))
        .map(str::trim)
        .filter(|message| !message.is_empty())
        .map(|message| clip(message, MAX_ERROR_CHARS))
}

const TIMED_OUT: &str = "MemoryBear did not answer in time";

/// Whose memory a recall reads.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Scope {
    Own,
    OwnAndTeam,
    Team,
}

struct Client {
    base: Url,
    key: String,
    key_tag: String,
    agent: ureq::Agent,
}

impl Client {
    fn new(endpoint: &str, key: &str) -> Result<Self, String> {
        let key = key.trim();
        if key.is_empty() {
            return Err("Add a MemoryBear API key first".into());
        }
        let base = base_url(endpoint)?;
        // A redirect could carry the key to another host.
        let mut agent = ureq::AgentBuilder::new().redirects(0);
        if base.scheme() == "http" && matches!(base.host(), Some(Host::Domain(_))) {
            // Checked on the addresses actually connected to, so a name that
            // looks private but resolves publicly never gets the key.
            agent =
                agent.resolver(|netloc: &str| only_private(netloc.to_socket_addrs()?.collect()));
        }
        Ok(Self {
            base,
            key: key.to_string(),
            key_tag: key_fingerprint(key),
            agent: agent.build(),
        })
    }

    /// One `/v1` call; returns the reply's `data`.
    fn post(&self, route: &str, body: &Value, deadline: Instant) -> Result<Value, String> {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(TIMED_OUT.into());
        }
        let response = self
            .agent
            .post(&api(&self.base, route))
            .timeout(remaining)
            .set("Authorization", &format!("Bearer {}", self.key))
            .set("Content-Type", "application/json")
            .set("Accept", "application/json")
            // MemoryBear labels entities and summaries in Chinese without it.
            .set("X-Language-Type", "en")
            .send_string(&body.to_string());
        let raw = match response {
            Ok(response) if response.status() >= 300 => {
                return Err(format!(
                    "MemoryBear answered {} instead of a reply; use its final address",
                    response.status()
                ))
            }
            Ok(response) => response
                .into_string()
                .map_err(|_| "MemoryBear sent an unreadable reply".to_string())?,
            Err(ureq::Error::Status(401 | 403, _)) => {
                return Err("MemoryBear rejected the API key".into())
            }
            Err(ureq::Error::Status(code, response)) => {
                let detail = server_message(&response.into_string().unwrap_or_default());
                return Err(match detail {
                    Some(detail) => format!("MemoryBear answered {code}: {detail}"),
                    None => format!("MemoryBear answered {code}"),
                });
            }
            Err(ureq::Error::Transport(error)) => {
                return Err(
                    if Instant::now() >= deadline || error.to_string().contains("timed out") {
                        TIMED_OUT.into()
                    } else {
                        format!("Could not reach MemoryBear ({})", error.kind())
                    },
                )
            }
        };
        envelope(&raw)
    }

    /// The MemoryBear end user for `other_id`, created on first use.
    fn end_user(&self, other_id: &str, name: &str, deadline: Instant) -> Result<String, String> {
        if let Some(id) = cached_end_user(self, other_id) {
            return Ok(id);
        }
        let data = self.post(
            "end_user/create",
            &json!({"other_id": other_id, "other_name": name}),
            deadline,
        )?;
        let id = ["end_user_id", "id"]
            .iter()
            .find_map(|field| data.get(field).and_then(Value::as_str))
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .ok_or("MemoryBear did not return an end user id")?
            .to_string();
        remember_end_user(self, other_id, &id);
        Ok(id)
    }

    /// Runs `call` with `other_id`'s end user. A cached id the server no
    /// longer knows is dropped and created again, once.
    fn with_end_user<T>(
        &self,
        other: (&str, &str),
        deadline: Instant,
        call: impl Fn(&str) -> Result<T, String>,
    ) -> Result<T, String> {
        let was_cached = cached_end_user(self, other.0).is_some();
        let id = self.end_user(other.0, other.1, deadline)?;
        match call(&id) {
            Err(error) if was_cached && missing_end_user(&error) => {
                forget_end_user(self, other.0);
                let id = self.end_user(other.0, other.1, deadline)?;
                call(&id)
            }
            result => result,
        }
    }

    /// One end user's recall, attributed to `source` alone.
    fn read_one(
        &self,
        other: (&str, &str),
        query: &str,
        strategy: &str,
        rerank: bool,
        deadline: Instant,
    ) -> Result<(Option<String>, Vec<Value>), String> {
        self.with_end_user(other, deadline, |id| {
            let data = self.post(
                "memory/read/sync",
                &json!({
                    "message": query,
                    "search_switch": strategy,
                    "end_user_id": id,
                    "enable_rerank": rerank,
                }),
                deadline,
            )?;
            Ok(parse_part(&data, id))
        })
    }

    /// The memories `scope` asks for, each read on its own so nothing from
    /// `irgat:team` is ever labelled as the Irgat's, and a team-only search
    /// never depends on the Irgat's own end user.
    fn recall(
        &self,
        irgat: (&str, &str),
        scope: Scope,
        query: &str,
        strategy: &str,
        rerank: bool,
        deadline: Instant,
    ) -> Result<MemoryBearRecallResult, String> {
        let started = Instant::now();
        let none = || (None, Vec::new());
        let own = match scope {
            Scope::Team => none(),
            _ => self.read_one(irgat, query, strategy, rerank, deadline)?,
        };
        let team = match scope {
            Scope::Own => none(),
            _ => self.read_one(
                (TEAM_OTHER_ID, TEAM_NAME),
                query,
                strategy,
                rerank,
                deadline,
            )?,
        };
        let mut result = combine_recall(own, team);
        result.latency_ms = started.elapsed().as_millis() as u64;
        Ok(result)
    }

    fn ingest(
        &self,
        end_user: (&str, &str),
        conversation_id: &str,
        messages: &[OutgoingMessage],
        deadline: Instant,
    ) -> Result<(), String> {
        self.with_end_user(end_user, deadline, |id| {
            self.post(
                "memory/write",
                &json!({
                    "end_user_id": id,
                    "conversation_id": conversation_id,
                    "messages": messages,
                }),
                deadline,
            )
            .map(|_| ())
        })
    }
}

/// `{"code":0,"data":…}`: the data, or the server's message for another code.
fn envelope(raw: &str) -> Result<Value, String> {
    let value: Value = serde_json::from_str(raw)
        .map_err(|_| "MemoryBear sent a reply that is not JSON".to_string())?;
    let code = value.get("code").and_then(Value::as_i64).unwrap_or(0);
    if code != 0 {
        return Err(match server_message(raw) {
            Some(message) => format!("MemoryBear refused the request ({code}): {message}"),
            None => format!("MemoryBear refused the request ({code})"),
        });
    }
    Ok(value.get("data").cloned().unwrap_or(value))
}

fn clip_strings(value: &mut Value) {
    match value {
        Value::String(text) => {
            if text.chars().count() > MAX_ITEM_CHARS {
                *text = format!("{}…", clip(text, MAX_ITEM_CHARS));
            }
        }
        Value::Array(items) => items.iter_mut().for_each(clip_strings),
        Value::Object(map) => map.values_mut().for_each(clip_strings),
        _ => {}
    }
}

/// A negative synthesis ("no relevant memory found", "I don't have
/// information about …"): saying nothing beats injecting a non-answer.
fn non_answer(answer: &str) -> bool {
    const NEGATIVE: [&str; 14] = [
        "no relevant memor",
        "no relevant information",
        "no relevant data",
        "no memories found",
        "no memory found",
        "no related memor",
        "no information available",
        "no information about",
        "nothing relevant",
        "don't have information",
        "don't have any information",
        "do not have information",
        "do not have any information",
        "there is no information",
    ];
    let text = answer.to_lowercase().replace('\u{2019}', "'");
    let text = text.trim();
    text.is_empty()
        || text == "none"
        || text == "n/a"
        || text.contains("没有相关")
        || (text.chars().count() <= MAX_NON_ANSWER_CHARS
            && NEGATIVE.iter().any(|phrase| text.contains(phrase)))
}

/// An item whose `score` / `rerank_score` / `relevance_score` is below the
/// floor; items without a score are kept.
fn low_relevance(item: &Value) -> bool {
    ["rerank_score", "relevance_score", "score"]
        .iter()
        .find_map(|field| item.get(field).and_then(Value::as_f64))
        .is_some_and(|score| score < MIN_ITEM_SCORE)
}

/// One end user's `{answer, intermediate_outputs}`. A reply keyed by the end
/// user id is unwrapped; anything else is that user's alone, because only
/// that user was asked.
fn parse_part(data: &Value, id: &str) -> (Option<String>, Vec<Value>) {
    let data = data.get(id).unwrap_or(data);
    let answer = data
        .get("answer")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|answer| !non_answer(answer))
        .map(str::to_string);
    let items = data
        .get("intermediate_outputs")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter(|item| !low_relevance(item))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    (answer, items)
}

fn combine_recall(
    own: (Option<String>, Vec<Value>),
    team: (Option<String>, Vec<Value>),
) -> MemoryBearRecallResult {
    let items = own
        .1
        .into_iter()
        .map(|value| ("irgat", value))
        .chain(team.1.into_iter().map(|value| ("team", value)))
        .take(MAX_ITEMS)
        .map(|(source, mut value)| {
            clip_strings(&mut value);
            RecallItem { source, value }
        })
        .collect();
    MemoryBearRecallResult {
        answer: own.0,
        team_answer: team.0,
        items,
        latency_ms: 0,
    }
}

/// Credentials written out in prose ("password: hunter2", "şifre = …"),
/// which the well-known formats in `secrets` do not cover.
fn strip_credentials(text: &str) -> String {
    static LABELLED: OnceLock<Regex> = OnceLock::new();
    let labelled = LABELLED.get_or_init(|| {
        Regex::new(
            r#"(?i)\b(passwords?|passwd|passphrase|pwd|parola(?:sı)?|şifre(?:si)?|sifre(?:si)?|tokens?|api[ _-]?keys?|secrets?|access[ _-]?keys?|private[ _-]?keys?|client[ _-]?secret)(\s*(?:[:=]|\bis\b|\bwas\b)\s*)("[^"\r\n]+"|'[^'\r\n]+'|“[^”\r\n]+”|‘[^’\r\n]+’|«[^»\r\n]+»|[^\s,;]+)"#,
        )
        .expect("valid credential pattern")
    });
    labelled.replace_all(text, "$1$2[REDACTED]").into_owned()
}

/// What goes over the network: scrubbed of saved and well-known secrets and
/// of labelled credentials, and short enough for MemoryBear.
fn prepare_messages(
    messages: Vec<IngestMessage>,
    scrub: &dyn Fn(&mut Value),
) -> Result<Vec<OutgoingMessage>, String> {
    if messages.len() > MAX_MESSAGES {
        return Err(format!("At most {MAX_MESSAGES} messages go in one write"));
    }
    let now = time::OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .map_err(|e| e.to_string())?;
    let mut out = Vec::with_capacity(messages.len());
    for message in messages {
        if !matches!(message.role.as_str(), "user" | "assistant") {
            return Err("A message's role must be user or assistant".into());
        }
        let mut content = Value::String(message.content);
        scrub(&mut content);
        let content = strip_credentials(content.as_str().unwrap_or_default());
        let content = clip(content.trim(), MAX_MESSAGE_CHARS);
        if content.is_empty() {
            continue;
        }
        let dialog_at = message
            .dialog_at
            .as_deref()
            .and_then(|at| time::OffsetDateTime::parse(at.trim(), &Rfc3339).ok())
            .and_then(|at| at.to_offset(time::UtcOffset::UTC).format(&Rfc3339).ok())
            .unwrap_or_else(|| now.clone());
        out.push(OutgoingMessage {
            role: message.role,
            content,
            dialog_at,
        });
    }
    Ok(out)
}

fn scrub_text(text: &str, scrub: &dyn Fn(&mut Value)) -> String {
    let mut value = Value::String(text.to_string());
    scrub(&mut value);
    strip_credentials(value.as_str().unwrap_or_default())
}

fn scrub_recall(result: &mut MemoryBearRecallResult, scrub: &dyn Fn(&mut Value)) {
    for answer in [&mut result.answer, &mut result.team_answer]
        .into_iter()
        .flatten()
    {
        *answer = scrub_text(answer, scrub);
    }
    for item in &mut result.items {
        scrub(&mut item.value);
        strip_credentials_in(&mut item.value);
    }
}

/// `strip_credentials` on every string inside a recalled item.
fn strip_credentials_in(value: &mut Value) {
    match value {
        Value::String(text) => *text = strip_credentials(text),
        Value::Array(items) => items.iter_mut().for_each(strip_credentials_in),
        Value::Object(map) => map.values_mut().for_each(strip_credentials_in),
        _ => {}
    }
}

fn irgat_other_id(irgat_id: &str) -> Result<String, String> {
    let id = irgat_id.trim();
    let valid = !id.is_empty()
        && id.len() <= 100
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-');
    if !valid {
        return Err("Not a Irgat id".into());
    }
    Ok(format!("irgat:{id}"))
}

fn display_name(name: &str, fallback: &str) -> String {
    let name = clip(name.trim(), 100);
    if name.is_empty() {
        fallback.to_string()
    } else {
        name
    }
}

fn strategy_or(strategy: Option<&str>, fallback: &str) -> Result<String, String> {
    let strategy = strategy
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback)
        .to_ascii_lowercase();
    if STRATEGIES.contains(&strategy.as_str()) {
        Ok(strategy)
    } else {
        Err(format!(
            "The recall strategy must be one of {}",
            STRATEGIES.join(", ")
        ))
    }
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    type Handler = dyn Fn(&str, &Value) -> (u16, Value, Duration) + Send + Sync;
    /// (path, Authorization header, body) for each request.
    type Requests = Arc<Mutex<Vec<(String, Option<String>, Value)>>>;
    /// (path, X-Language-Type header) for each request.
    type Languages = Arc<Mutex<Vec<(String, Option<String>)>>>;

    struct Mock {
        url: String,
        requests: Requests,
        languages: Languages,
    }

    impl Mock {
        fn paths(&self) -> Vec<String> {
            self.requests
                .lock()
                .unwrap()
                .iter()
                .map(|(path, _, _)| path.clone())
                .collect()
        }
        fn body(&self, path: &str) -> Value {
            self.requests
                .lock()
                .unwrap()
                .iter()
                .rev()
                .find(|(p, _, _)| p == path)
                .map(|(_, _, body)| body.clone())
                .unwrap()
        }
    }

    fn mock(handler: Box<Handler>) -> Mock {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://{}", server.server_addr().to_ip().unwrap());
        let requests = Arc::new(Mutex::new(Vec::new()));
        let seen = requests.clone();
        let languages = Arc::new(Mutex::new(Vec::new()));
        let seen_languages = languages.clone();
        std::thread::spawn(move || {
            for mut request in server.incoming_requests() {
                let mut raw = String::new();
                let _ = request.as_reader().read_to_string(&mut raw);
                let body: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
                let auth = request
                    .headers()
                    .iter()
                    .find(|h| h.field.equiv("Authorization"))
                    .map(|h| h.value.to_string());
                let path = request.url().to_string();
                let language = request
                    .headers()
                    .iter()
                    .find(|h| h.field.equiv("X-Language-Type"))
                    .map(|h| h.value.to_string());
                seen_languages
                    .lock()
                    .unwrap()
                    .push((path.clone(), language));
                seen.lock()
                    .unwrap()
                    .push((path.clone(), auth, body.clone()));
                let (status, reply, delay) = handler(&path, &body);
                std::thread::sleep(delay);
                let _ = request.respond(
                    tiny_http::Response::from_string(reply.to_string()).with_status_code(status),
                );
            }
        });
        Mock {
            url,
            requests,
            languages,
        }
    }

    /// MemoryBear as the docs describe it: one uuid per other_id.
    fn bear(delay: Duration) -> Mock {
        mock(Box::new(move |path, body| {
            let ok = |data: Value| (200, json!({"code": 0, "data": data}), Duration::ZERO);
            match path {
                "/v1/end_user/create" => {
                    let other = body["other_id"].as_str().unwrap_or_default();
                    ok(json!({"end_user_id": format!("uuid-{other}")}))
                }
                "/v1/memory/read/sync" => {
                    let id = body["end_user_id"].as_str().unwrap_or_default();
                    let (status, reply, _) = ok(
                        json!({"answer": format!("answer for {id}"), "intermediate_outputs": [format!("item {id}")]}),
                    );
                    (status, reply, delay)
                }
                "/v1/memory/write" => ok(json!({"task_id": "t"})),
                _ => (404, json!({"msg": "no route"}), Duration::ZERO),
            }
        }))
    }

    fn config(url: &str) -> Config {
        Config {
            enabled: true,
            endpoint: url.to_string(),
            ..Config::default()
        }
    }

    fn no_saved(value: &mut Value) {
        crate::secrets::scrub_with(value, &[]);
    }

    #[test]
    fn sends_the_bearer_key_and_creates_each_end_user_once() {
        let server = bear(Duration::ZERO);
        let config = config(&format!("{}/v1/", server.url));
        for _ in 0..3 {
            recall_with(
                &config, "key-1", "irgat-a", "Irgat A", "sunucu", true, None, None, &no_saved,
            )
            .unwrap();
        }
        let requests = server.requests.lock().unwrap().clone();
        assert!(requests
            .iter()
            .all(|(_, auth, _)| auth.as_deref() == Some("Bearer key-1")));
        let creates: Vec<_> = requests
            .iter()
            .filter(|(path, _, _)| path == "/v1/end_user/create")
            .map(|(_, _, body)| body["other_id"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(creates, vec!["irgat:irgat-a", "irgat:team"]);
        assert_eq!(
            server.body("/v1/end_user/create"),
            json!({"other_id": "irgat:team", "other_name": "Team"})
        );
    }

    #[test]
    fn asks_for_english_labels_on_reads_and_writes() {
        let server = bear(Duration::ZERO);
        let config = config(&server.url);
        recall_with(
            &config, "k", "irgat-l", "L", "q", false, None, None, &no_saved,
        )
        .unwrap();
        ingest_with(
            &config,
            "k",
            "irgat-l",
            "L",
            "chat-1",
            vec![IngestMessage {
                role: "user".into(),
                content: "hello".into(),
                dialog_at: None,
            }],
            false,
            &no_saved,
        )
        .unwrap();
        let languages = server.languages.lock().unwrap().clone();
        for route in ["/v1/memory/write", "/v1/memory/read/sync"] {
            let sent: Vec<_> = languages.iter().filter(|(path, _)| path == route).collect();
            assert!(!sent.is_empty(), "{route} was not called");
            assert!(
                sent.iter()
                    .all(|(_, language)| language.as_deref() == Some("en")),
                "{route}: {sent:?}"
            );
        }
    }

    #[test]
    fn recalls_personal_and_team_memory_together() {
        let server = bear(Duration::ZERO);
        let result = recall_with(
            &config(&server.url),
            "k",
            "irgat-b",
            "B",
            "kurulum",
            true,
            Some("deep"),
            Some(5_000),
            &no_saved,
        )
        .unwrap();
        assert_eq!(
            result.answer.as_deref(),
            Some("answer for uuid-irgat:irgat-b")
        );
        assert_eq!(
            result.team_answer.as_deref(),
            Some("answer for uuid-irgat:team")
        );
        assert_eq!(result.items.len(), 2);
        assert_eq!(result.items[0].source, "irgat");
        assert_eq!(result.items[0].value, "item uuid-irgat:irgat-b");
        assert_eq!(result.items[1].source, "team");
        assert_eq!(result.items[1].value, "item uuid-irgat:team");
        // Each memory is read on its own, never as one combined query.
        let reads: Vec<Value> = server
            .requests
            .lock()
            .unwrap()
            .iter()
            .filter(|(path, _, _)| path == "/v1/memory/read/sync")
            .map(|(_, _, body)| body.clone())
            .collect();
        assert_eq!(reads.len(), 2);
        assert!(reads.iter().all(|body| body.get("end_user_ids").is_none()));
        assert_eq!(reads[0]["end_user_id"], "uuid-irgat:irgat-b");
        assert_eq!(reads[1]["end_user_id"], "uuid-irgat:team");
        assert_eq!(reads[1]["search_switch"], "deep");
        assert_eq!(reads[1]["enable_rerank"], true);
    }

    #[test]
    fn recalls_one_user_with_the_single_user_shape() {
        let server = bear(Duration::ZERO);
        let result = recall_with(
            &config(&server.url),
            "k",
            "irgat-c",
            "C",
            "deploy",
            false,
            None,
            None,
            &no_saved,
        )
        .unwrap();
        assert_eq!(
            result.answer.as_deref(),
            Some("answer for uuid-irgat:irgat-c")
        );
        assert_eq!(result.team_answer, None);
        let body = server.body("/v1/memory/read/sync");
        assert_eq!(body["end_user_id"], "uuid-irgat:irgat-c");
        assert_eq!(body["search_switch"], "quick");
        assert!(body.get("end_user_ids").is_none());
    }

    #[test]
    fn a_slow_server_times_out_instead_of_holding_the_turn() {
        let server = bear(Duration::from_millis(1_500));
        let started = Instant::now();
        let result = recall_with(
            &config(&server.url),
            "k",
            "irgat-d",
            "D",
            "anything",
            false,
            None,
            Some(300),
            &no_saved,
        );
        assert_eq!(result, Err(TIMED_OUT.to_string()));
        assert!(started.elapsed() < Duration::from_millis(1_200));
    }

    #[test]
    fn reports_a_rejected_key_and_a_refused_request() {
        let server = mock(Box::new(|path, _| match path {
            "/v1/end_user/create" => (401, json!({"msg": "bad key"}), Duration::ZERO),
            _ => (200, json!({}), Duration::ZERO),
        }));
        let error = recall_with(
            &config(&server.url),
            "k",
            "x",
            "X",
            "q",
            false,
            None,
            None,
            &no_saved,
        )
        .unwrap_err();
        assert_eq!(error, "MemoryBear rejected the API key");
        let refused = mock(Box::new(|_, _| {
            (
                200,
                json!({"code": 4001, "msg": "workspace missing"}),
                Duration::ZERO,
            )
        }));
        let error = recall_with(
            &config(&refused.url),
            "k",
            "x",
            "X",
            "q",
            false,
            None,
            None,
            &no_saved,
        )
        .unwrap_err();
        assert!(error.contains("workspace missing"), "{error}");
        let test = test_connection(&refused.url, "k");
        assert!(!test.ok);
        assert!(test.status.contains("workspace missing"));
        let good = bear(Duration::ZERO);
        let test = test_connection(&good.url, "k");
        assert!(test.ok, "{}", test.status);
    }

    #[test]
    fn scrubs_and_clamps_what_it_writes() {
        let server = bear(Duration::ZERO);
        let long = "a".repeat(15_000);
        let messages = vec![
            IngestMessage {
                role: "user".into(),
                content: "şifre: “doğru at pil zımbası” then deploy with password: hunter2-secret and sk-ant-FAKEFAKEFAKEFAKEFAKEFAKE1234 please\n-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----".into(),
                dialog_at: Some("2026-12-09T10:00:00+01:00".into()),
            },
            IngestMessage {
                role: "assistant".into(),
                content: long,
                dialog_at: None,
            },
            IngestMessage {
                role: "assistant".into(),
                content: "   ".into(),
                dialog_at: None,
            },
        ];
        ingest_with(
            &config(&server.url),
            "k",
            "irgat-e",
            "E",
            "chat-1",
            messages,
            false,
            &no_saved,
        )
        .unwrap();
        let body = server.body("/v1/memory/write");
        assert_eq!(body["end_user_id"], "uuid-irgat:irgat-e");
        assert_eq!(body["conversation_id"], "chat-1");
        let sent = body["messages"].as_array().unwrap();
        assert_eq!(sent.len(), 2);
        let first = sent[0]["content"].as_str().unwrap();
        assert!(!first.contains("hunter2"), "{first}");
        assert!(!first.contains("pil"), "{first}");
        assert!(!first.contains("sk-ant-"), "{first}");
        assert!(!first.contains("abc"), "{first}");
        assert!(first.contains("password: [REDACTED]"), "{first}");
        assert_eq!(sent[0]["dialog_at"], "2026-12-09T09:00:00Z");
        assert_eq!(
            sent[1]["content"].as_str().unwrap().chars().count(),
            MAX_MESSAGE_CHARS
        );
        assert!(sent[1]["dialog_at"].as_str().unwrap().ends_with('Z'));

        ingest_with(
            &config(&server.url),
            "k",
            "irgat-e",
            "E",
            "chat-1",
            vec![IngestMessage {
                role: "assistant".into(),
                content: "saved value VALUE-1234 here".into(),
                dialog_at: None,
            }],
            true,
            &|value| crate::secrets::scrub_with(value, &["VALUE-1234"]),
        )
        .unwrap();
        let body = server.body("/v1/memory/write");
        assert_eq!(body["end_user_id"], "uuid-irgat:team");
        assert_eq!(
            body["messages"][0]["content"],
            "saved value [REDACTED] here"
        );
        assert!(ingest_with(
            &config(&server.url),
            "k",
            "irgat-e",
            "E",
            "chat-1",
            vec![IngestMessage {
                role: "system".into(),
                content: "x".into(),
                dialog_at: None,
            }],
            false,
            &no_saved,
        )
        .is_err());
    }

    #[test]
    fn scrubs_the_query_it_sends() {
        let server = bear(Duration::ZERO);
        recall_with(
            &config(&server.url),
            "k",
            "irgat-f",
            "F",
            "what is the token = abc123xyz for prod",
            false,
            None,
            None,
            &no_saved,
        )
        .unwrap();
        let body = server.body("/v1/memory/read/sync");
        assert_eq!(body["message"], "what is the token = [REDACTED] for prod");
        assert!(server.paths().iter().all(|path| path.starts_with("/v1/")));
    }

    #[test]
    fn validates_the_endpoint() {
        for ok in [
            "http://127.0.0.1:8002",
            "http://localhost:8002/",
            "http://100.101.102.103:8002",
            "http://192.168.1.20:8002/v1",
            "http://10.0.0.5",
            "http://memory-vps:8002",
            "http://vps.tail1234.ts.net:8002",
            "http://[fd7a:115c:a1e0::1]:8002",
            "https://memory.turel.se",
            "https://memory.turel.se/bear/v1/",
        ] {
            assert!(base_url(ok).is_ok(), "{ok}");
        }
        assert_eq!(
            api(
                &base_url("https://memory.turel.se/bear/v1/").unwrap(),
                "memory/write"
            ),
            "https://memory.turel.se/bear/v1/memory/write"
        );
        assert_eq!(
            api(
                &base_url("http://127.0.0.1:8002").unwrap(),
                "end_user/create"
            ),
            "http://127.0.0.1:8002/v1/end_user/create"
        );
        for bad in [
            "memory.turel.se",
            "ftp://memory.turel.se",
            "http://memory.turel.se",
            "http://8.8.8.8:8002",
            "https://user:pass@memory.turel.se",
            "http://127.0.0.1:x@169.254.169.254/",
            "https://memory.turel.se/?key=1",
            "file:///etc/passwd",
        ] {
            assert!(base_url(bad).is_err(), "{bad}");
        }
        assert!(strategy_or(Some("DEEP"), "quick").is_ok());
        assert!(strategy_or(Some("fast"), "quick").is_err());
        assert!(irgat_other_id("../x").is_err());
    }

    #[test]
    fn plain_http_names_must_resolve_privately() {
        let addr = |text: &str| text.parse::<SocketAddr>().unwrap();
        assert!(only_private(vec![addr("100.101.1.2:8002"), addr("127.0.0.1:8002")]).is_ok());
        assert!(only_private(vec![addr("[fd7a:115c:a1e0::1]:8002")]).is_ok());
        assert!(only_private(vec![addr("[::ffff:192.168.1.2]:80")]).is_ok());
        assert!(only_private(vec![addr("10.0.0.1:80"), addr("8.8.8.8:80")]).is_err());
        assert!(only_private(vec![addr("[2001:db8::1]:80")]).is_err());
        assert!(only_private(Vec::new()).is_err());
        // An http name goes through the checking resolver; localhost resolves privately.
        let server = bear(Duration::ZERO);
        let port = server.url.rsplit(':').next().unwrap();
        let result = recall_with(
            &config(&format!("http://localhost:{port}")),
            "k",
            "irgat-g",
            "G",
            "q",
            false,
            None,
            Some(5_000),
            &no_saved,
        );
        assert!(result.is_ok(), "{result:?}");
    }

    #[test]
    fn does_not_follow_redirects() {
        let server = mock(Box::new(|_, _| (302, json!({}), Duration::ZERO)));
        let error = recall_with(
            &config(&server.url),
            "k",
            "x",
            "X",
            "q",
            false,
            None,
            None,
            &no_saved,
        )
        .unwrap_err();
        assert!(error.contains("302"), "{error}");
        assert_eq!(server.paths().len(), 1);
    }

    #[test]
    fn config_defaults_recall_and_ingest_on() {
        let config: Config = serde_json::from_str(r#"{"enabled":true}"#).unwrap();
        assert!(config.auto_recall && config.auto_ingest);
        assert_eq!(config.recall_strategy, "quick");
        assert!(config.enable_rerank);
        let off: Config = serde_json::from_str(r#"{"enableRerank":false}"#).unwrap();
        assert!(!off.enable_rerank);
    }

    #[test]
    fn a_flat_answer_is_only_ever_the_asked_users_own() {
        // A server that ignores ids and answers flat: the team's reply must
        // still land as team memory, never as "Your memory".
        let server = mock(Box::new(|path, body| match path {
            "/v1/end_user/create" => {
                let other = body["other_id"].as_str().unwrap_or_default();
                (
                    200,
                    json!({"code": 0, "data": {"end_user_id": format!("uuid-{other}")}}),
                    Duration::ZERO,
                )
            }
            _ => {
                let id = body["end_user_id"].as_str().unwrap_or_default();
                let answer = if id.ends_with("team") {
                    "ripefy BGP is on AS 1234"
                } else {
                    "own disk is 80% full"
                };
                (
                    200,
                    json!({"code": 0, "data": {"answer": answer}}),
                    Duration::ZERO,
                )
            }
        }));
        let result = recall_with(
            &config(&server.url),
            "k",
            "irgat-flat",
            "Flat",
            "disk",
            true,
            None,
            Some(5_000),
            &no_saved,
        )
        .unwrap();
        assert_eq!(result.answer.as_deref(), Some("own disk is 80% full"));
        assert_eq!(
            result.team_answer.as_deref(),
            Some("ripefy BGP is on AS 1234")
        );
    }

    #[test]
    fn a_team_only_search_reads_just_the_team() {
        // The Irgat's own end user is broken; a team search must not care.
        let server = mock(Box::new(|path, body| match path {
            "/v1/end_user/create" if body["other_id"] == "irgat:team" => (
                200,
                json!({"code": 0, "data": {"end_user_id": "uuid-team-only"}}),
                Duration::ZERO,
            ),
            "/v1/end_user/create" => (500, json!({"msg": "own broken"}), Duration::ZERO),
            _ => (
                200,
                json!({"code": 0, "data": {"answer": "Answer in Turkish"}}),
                Duration::ZERO,
            ),
        }));
        let result = recall_scoped(
            &config(&server.url),
            "k",
            "irgat-team-only",
            "T",
            "language",
            Scope::Team,
            None,
            Some(5_000),
            &no_saved,
        )
        .unwrap();
        assert_eq!(result.answer, None);
        assert_eq!(result.team_answer.as_deref(), Some("Answer in Turkish"));
        let reads = server
            .paths()
            .iter()
            .filter(|path| *path == "/v1/memory/read/sync")
            .count();
        assert_eq!(reads, 1);
        assert_eq!(
            server.body("/v1/memory/read/sync")["end_user_id"],
            "uuid-team-only"
        );
    }

    #[test]
    fn drops_non_answers_and_low_relevance_items() {
        for empty in [
            "",
            "No relevant memory found.",
            "I don’t have information about that.",
            "I do not have any information on IBASE06.",
            "There is no information about this in memory.",
            "没有相关记忆",
        ] {
            assert!(non_answer(empty), "{empty}");
        }
        assert!(!non_answer("IBASE06 has a 2 TB disk, 80% used."));
        let long = format!(
            "{} I don't have information about the backup, though.",
            "The disk on IBASE06 was replaced in March and runs ZFS. ".repeat(6)
        );
        assert!(!non_answer(&long));
        let data = json!({
            "answer": "No relevant memory found",
            "intermediate_outputs": [
                {"text": "keep", "score": 0.9},
                {"text": "drop", "score": 0.1},
                {"text": "drop rerank", "rerank_score": 0.2, "score": 0.9},
                {"text": "no score"},
                "plain string",
            ],
        });
        let (answer, items) = parse_part(&data, "uuid-1");
        assert_eq!(answer, None);
        let texts: Vec<String> = items
            .iter()
            .map(|item| {
                item.get("text")
                    .and_then(Value::as_str)
                    .map_or_else(|| item.to_string(), str::to_string)
            })
            .collect();
        assert_eq!(texts, vec!["keep", "no score", "\"plain string\""]);
        // A reply keyed by the asked id is unwrapped.
        let keyed = json!({"uuid-1": {"answer": "keyed answer"}});
        assert_eq!(
            parse_part(&keyed, "uuid-1").0.as_deref(),
            Some("keyed answer")
        );
    }

    #[test]
    fn scrubs_prose_credentials_in_recalled_items() {
        let mut result = MemoryBearRecallResult {
            answer: Some("password: hunter2".into()),
            team_answer: Some("parola = gizli123".into()),
            items: vec![RecallItem {
                source: "irgat",
                value: json!({"text": "root şifre: s3cr3t!", "nested": ["api key: abcdef"]}),
            }],
            latency_ms: 0,
        };
        scrub_recall(&mut result, &no_saved);
        assert_eq!(result.answer.as_deref(), Some("password: [REDACTED]"));
        assert_eq!(result.team_answer.as_deref(), Some("parola = [REDACTED]"));
        let item = result.items[0].value.to_string();
        assert!(
            !item.contains("s3cr3t") && !item.contains("abcdef"),
            "{item}"
        );
        assert!(item.contains("[REDACTED]"), "{item}");
    }

    #[test]
    fn the_end_user_cache_follows_the_key_and_heals_a_reset_server() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        let reset = Arc::new(AtomicBool::new(false));
        let created = Arc::new(AtomicUsize::new(0));
        let (seen_reset, counter) = (reset.clone(), created.clone());
        let server = mock(Box::new(move |path, body| match path {
            "/v1/end_user/create" => {
                let n = counter.fetch_add(1, Ordering::SeqCst) + 1;
                (
                    200,
                    json!({"code": 0, "data": {"end_user_id": format!("uuid-{n}")}}),
                    Duration::ZERO,
                )
            }
            _ if seen_reset.load(Ordering::SeqCst) && body["end_user_id"] == "uuid-1" => {
                (404, json!({"msg": "end_user not found"}), Duration::ZERO)
            }
            _ => (
                200,
                json!({"code": 0, "data": {"answer": "ok"}}),
                Duration::ZERO,
            ),
        }));
        let recall = |key: &str| {
            recall_with(
                &config(&server.url),
                key,
                "irgat-cache",
                "C",
                "disk",
                false,
                None,
                Some(5_000),
                &no_saved,
            )
        };
        recall("key-a").unwrap();
        recall("key-a").unwrap();
        assert_eq!(created.load(Ordering::SeqCst), 1);
        // Another key is another workspace: its own end user.
        recall("key-b").unwrap();
        assert_eq!(created.load(Ordering::SeqCst), 2);
        // The server forgot uuid-1: dropped, created again, retried once.
        reset.store(true, Ordering::SeqCst);
        assert_eq!(recall("key-a").unwrap().answer.as_deref(), Some("ok"));
        assert_eq!(created.load(Ordering::SeqCst), 3);
        recall("key-a").unwrap();
        assert_eq!(created.load(Ordering::SeqCst), 3);
        // A deleted Irgat leaves the cache under every key.
        memory_bear_forget_irgat("irgat-cache".into()).unwrap();
        recall("key-a").unwrap();
        recall("key-b").unwrap();
        assert_eq!(created.load(Ordering::SeqCst), 5);
        assert!(memory_bear_forget_irgat("../x".into()).is_err());
        assert!(missing_end_user("MemoryBear answered 404"));
        assert!(missing_end_user(
            "MemoryBear refused the request (4004): End user does not exist"
        ));
        assert!(!missing_end_user("MemoryBear did not answer in time"));
    }
}
