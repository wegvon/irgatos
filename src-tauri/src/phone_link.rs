//! iPhone app link: the phone app built from our Codync fork pairs with this Mac by QR and
//! talks to it over an end-to-end encrypted channel (`vendor/codync/phone-link`).
//!
//! Like browser access, the app answers from the live session state: every call and the
//! catch-up of the `events` stream are relayed to the main window
//! (`phone-link-request`), which answers with `phone_link_reply`; live events come back
//! with `phone_link_emit`. Pairing asks the user in the main window too.

use base64::Engine as _;
use futures::future::BoxFuture;
use futures::stream::BoxStream;
use futures::StreamExt as _;
use irgatos_phone_link::devices::Device;
use irgatos_phone_link::relay::{RelayConfig, RelayStatus};
use irgatos_phone_link::{ApiError, Backend, PairQuestion, PhoneLink};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tokio::sync::{broadcast, oneshot};

/// Phones connect here directly, over Wi-Fi or Tailscale. Browser access is 47620.
pub const PORT: u16 = 47621;
/// The iPhone app's URL scheme, which its pairing links use.
const APP_SCHEME: &str = "irgatos";
const EVENT: &str = "phone-link-request";
const WINDOW: &str = "main";
const DIR: &str = "phone-link";
const CONFIG_FILE: &str = "phone-link.json";
/// The relay token, readable by this user only.
const RELAY_TOKEN_FILE: &str = "phone-link-relay.token";
const CALL_TIMEOUT: Duration = Duration::from_secs(30);
const PAIR_TIMEOUT: Duration = Duration::from_secs(120);
/// Live events kept for a slow phone before it is told to resync.
const EVENT_BUFFER: usize = 1024;

#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    enabled: bool,
    /// The relay phones use away from Wi-Fi and Tailscale (`https://…`); none when empty.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    relay_url: Option<String>,
}

type Pending = Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>;

/// What the main window is asked.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    id: String,
    /// `call`, `catchUp` or `pair`.
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    method: Option<String>,
    body: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    device: Option<DeviceInfo>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeviceInfo {
    key: String,
    name: String,
}

impl From<&Device> for DeviceInfo {
    fn from(d: &Device) -> Self {
        Self {
            key: d.key.clone(),
            name: d.name.clone(),
        }
    }
}

#[derive(Clone)]
struct KeptEvent {
    json: String,
    rev: u64,
    value: Value,
}

#[derive(Default)]
struct Projection {
    host_id: String,
    rev: u64,
    bots: HashMap<String, KeptEvent>,
    entries: HashMap<String, HashMap<String, KeptEvent>>,
    deleted: HashMap<String, u64>,
}

impl Projection {
    fn next_rev(&mut self) -> u64 {
        self.rev += 1;
        self.rev
    }

    fn update(&mut self, bots: Vec<Value>, entries: Vec<Value>) -> Vec<Value> {
        let mut events = Vec::new();
        let shown: std::collections::HashSet<String> = bots
            .iter()
            .filter_map(|bot| bot.get("id").and_then(Value::as_str).map(str::to_string))
            .collect();
        let removed: Vec<String> = self
            .bots
            .keys()
            .filter(|id| !shown.contains(*id))
            .cloned()
            .collect();
        for id in removed {
            self.bots.remove(&id);
            self.entries.remove(&id);
            let rev = self.next_rev();
            self.deleted.insert(id.clone(), rev);
            events.push(json!({"type":"bot","rev":rev,"bot":{"id":id,"deleted":true,"rev":rev}}));
        }
        for bot in bots {
            let Some(id) = bot.get("id").and_then(Value::as_str).map(str::to_string) else {
                continue;
            };
            let json = bot.to_string();
            if self.bots.get(&id).is_some_and(|kept| kept.json == json) {
                continue;
            }
            let rev = self.next_rev();
            self.deleted.remove(&id);
            self.bots.insert(
                id.clone(),
                KeptEvent {
                    json,
                    rev,
                    value: bot.clone(),
                },
            );
            let mut changed = bot;
            changed["rev"] = json!(rev);
            events.push(json!({"type":"bot","rev":rev,"bot":changed}));
        }
        for entry in entries {
            let (Some(bot_id), Some(id)) = (
                entry.get("botId").and_then(Value::as_str),
                entry.get("id").and_then(Value::as_str),
            ) else {
                continue;
            };
            if !shown.contains(bot_id) {
                continue;
            }
            let json = entry.to_string();
            let unchanged = self
                .entries
                .get(bot_id)
                .and_then(|entries| entries.get(id))
                .is_some_and(|old| old.json == json);
            if unchanged {
                continue;
            }
            let rev = self.next_rev();
            let kept = self.entries.entry(bot_id.to_string()).or_default();
            kept.insert(
                id.to_string(),
                KeptEvent {
                    json,
                    rev,
                    value: entry.clone(),
                },
            );
            let mut changed = entry;
            changed["rev"] = json!(rev);
            events.push(json!({"type":"entry","rev":rev,"entry":changed}));
        }
        events
    }

    fn catch_up(&self, since: u64) -> Vec<Value> {
        let from = if since > self.rev { 0 } else { since };
        let mut events = Vec::new();
        for (id, rev) in &self.deleted {
            if *rev > from {
                events
                    .push(json!({"type":"bot","rev":rev,"bot":{"id":id,"deleted":true,"rev":rev}}));
            }
        }
        for kept in self.bots.values().filter(|kept| kept.rev > from) {
            let mut bot = kept.value.clone();
            bot["rev"] = json!(kept.rev);
            events.push(json!({"type":"bot","rev":kept.rev,"bot":bot}));
        }
        for entries in self.entries.values() {
            let mut newer: Vec<&KeptEvent> =
                entries.values().filter(|kept| kept.rev > from).collect();
            newer.sort_by_key(|kept| {
                kept.value
                    .get("seq")
                    .and_then(Value::as_u64)
                    .unwrap_or_default()
            });
            if from == 0 && newer.len() > 100 {
                newer = newer.split_off(newer.len() - 100);
            }
            for kept in newer {
                let mut entry = kept.value.clone();
                entry["rev"] = json!(kept.rev);
                events.push(json!({"type":"entry","rev":kept.rev,"entry":entry}));
            }
        }
        events.sort_by_key(|event| event.get("rev").and_then(Value::as_u64).unwrap_or_default());
        std::iter::once(json!({
            "type":"hello","hostId":self.host_id,"rev":self.rev,
            "usage":{"providers":[]},"catchUp":events.len(),
        }))
        .chain(events)
        .collect()
    }

    fn history(&self, bot_id: &str, before: u64, limit: usize) -> Vec<Value> {
        let mut entries: Vec<&KeptEvent> = self
            .entries
            .get(bot_id)
            .into_iter()
            .flat_map(|entries| entries.values())
            .filter(|kept| {
                kept.value
                    .get("seq")
                    .and_then(Value::as_u64)
                    .unwrap_or_default()
                    < before
            })
            .collect();
        entries.sort_by_key(|kept| {
            kept.value
                .get("seq")
                .and_then(Value::as_u64)
                .unwrap_or_default()
        });
        entries
            .into_iter()
            .rev()
            .take(limit)
            .rev()
            .map(|kept| {
                let mut entry = kept.value.clone();
                entry["rev"] = json!(kept.rev);
                entry
            })
            .collect()
    }
}

#[derive(Default)]
struct PhoneUpload {
    name: String,
    data: String,
    at: u64,
}

#[derive(Default)]
struct PhoneState {
    projection: Projection,
    new_chats: HashMap<String, Value>,
    chat_bots: HashMap<String, String>,
    uploads: HashMap<String, PhoneUpload>,
}

#[derive(Default)]
struct EnginePhone {
    state: Mutex<PhoneState>,
    refresh_lock: Mutex<()>,
    refreshing: AtomicBool,
    dirty: AtomicU64,
    headless: AtomicBool,
    hello: Mutex<Value>,
}

trait PhoneActions {
    fn call(&mut self, action: &str, input: Value) -> Result<Value, String>;

    fn upload(&mut self, _id: &str, _name: String, _bytes: Vec<u8>) -> Result<Value, String> {
        Err("Uploads need the Irgatos window on this Mac.".into())
    }
}

impl<F> PhoneActions for F
where
    F: FnMut(&str, Value) -> Result<Value, String>,
{
    fn call(&mut self, action: &str, input: Value) -> Result<Value, String> {
        self(action, input)
    }
}

fn image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

struct LocalPhoneActions<'a> {
    app: &'a AppHandle,
}

impl PhoneActions for LocalPhoneActions<'_> {
    fn call(&mut self, action: &str, input: Value) -> Result<Value, String> {
        crate::web_access::surface_action(self.app, action, input)
    }

    fn upload(&mut self, id: &str, name: String, bytes: Vec<u8>) -> Result<Value, String> {
        if bytes.is_empty() {
            crate::local_engine::surface_request(
                self.app,
                "attachments.upload",
                json!({"id":id,"data":"","offset":0,"size":0}),
            )?;
        }
        for (index, chunk) in bytes.chunks(384 * 1024).enumerate() {
            crate::local_engine::surface_request(
                self.app,
                "attachments.upload",
                json!({"id":id,"data":base64::engine::general_purpose::STANDARD.encode(chunk),"offset":index * 384 * 1024,"size":bytes.len()}),
            )?;
        }
        let mime = image_mime(&bytes).unwrap_or("application/octet-stream");
        let kind = if image_mime(&bytes).is_some() {
            "image"
        } else {
            "file"
        };
        crate::web_access::store_native_attachment(
            self.app,
            json!({"id":id,"name":name,"mimeType":mime,"kind":kind,"size":bytes.len()}),
        );
        Ok(json!({"id":id,"name":name,"size":bytes.len()}))
    }
}

fn perform(actions: &mut dyn PhoneActions, action: &str, input: Value) -> Result<Value, ApiError> {
    actions
        .call(action, input)
        .map_err(|error| ApiError::new(422, error))
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn session_bot(entry: &Value, session: Option<&Value>, id: String) -> Value {
    let requests = entry.get("requests").and_then(Value::as_array);
    let status = if requests.is_some_and(|requests| !requests.is_empty()) {
        "needsInput"
    } else if entry.get("bucket").and_then(Value::as_str) == Some("running") {
        "working"
    } else {
        "idle"
    };
    let last = session.and_then(|session| {
        session
            .get("blocks")
            .and_then(Value::as_array)
            .and_then(|blocks| {
                blocks.iter().rev().find(|block| {
                    matches!(
                        block.get("role").and_then(Value::as_str),
                        Some("user" | "assistant")
                    ) && block
                        .get("text")
                        .and_then(Value::as_str)
                        .is_some_and(|text| !text.trim().is_empty())
                })
            })
    });
    let mut bot = json!({
        "id":id,"kind":"agent","name":entry.get("title").and_then(Value::as_str).unwrap_or("New chat"),
        "description":entry.get("projectLabel").and_then(Value::as_str).unwrap_or(""),
        "avatarColor":"gray","avatarShape":"squircle","backend":entry.get("harness").and_then(Value::as_str).unwrap_or("claude"),
        "cwd":entry.get("workCwd").and_then(Value::as_str).unwrap_or(""),
        "permission":"ask","section":entry.get("projectLabel").and_then(Value::as_str).unwrap_or("Chats"),
        "pinned":false,"hidden":false,"status":status,"activity":session.and_then(|session| session.get("activity").and_then(Value::as_str)).unwrap_or(""),
        "unread":0,"lastAt":last.and_then(|block| block.get("at")).and_then(Value::as_u64).or_else(|| entry.get("at").and_then(Value::as_u64)).unwrap_or(0),
        "createdAt":0,
    });
    if let Some(session) = session {
        if let Some(model) = session.get("modelId") {
            bot["model"] = model.clone();
        }
        if let Some(mode) = session.get("runtimeMode") {
            bot["mode"] = mode.clone();
        }
    }
    if let Some(last) = last {
        bot["lastMessage"] = json!(last
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .chars()
            .take(200)
            .collect::<String>());
        if let Some(at) = last.get("at") {
            bot["lastAt"] = at.clone();
        }
    }
    bot
}

fn block_entry(
    bot_id: &str,
    block: &Value,
    seq: usize,
    turn: usize,
    requests: &[Value],
    at: u64,
) -> Option<Value> {
    let id = format!("{bot_id}/{}", block.get("id").and_then(Value::as_str)?);
    let role = block
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let base = json!({"id":id,"seq":seq,"botId":bot_id,"turn":turn,"createdAt":at,"updatedAt":at});
    if let Some(approval) = block.get("approval") {
        let request_id = approval.get("requestId").cloned().unwrap_or(json!(0));
        let open = requests.iter().find(|request| {
            request.get("kind").and_then(Value::as_str) == Some("approval")
                && request.get("requestId") == Some(&request_id)
        });
        let decided = approval.get("decided").and_then(Value::as_str);
        let mut data = json!({
            "requestId":request_id,
            "title":open.and_then(|request| request.get("label")).and_then(Value::as_str).or_else(|| block.get("text").and_then(Value::as_str)).unwrap_or("Approval"),
            "toolKind":block.pointer("/tool/kind").and_then(Value::as_str).unwrap_or("other"),
            "options":[
                {"optionId":"allow","name":"Allow","kind":"allow_once"},
                {"optionId":"allowAll","name":"Allow all in this chat","kind":"allow_always"},
                {"optionId":"deny","name":"Deny","kind":"reject_once"},
            ],
            "status":if decided.is_some() { "answered" } else if open.is_some() { "pending" } else { "expired" },
            "selected":decided.filter(|decided| *decided != "cancelled"),
        });
        if let Some(detail) = open.and_then(|request| request.get("detail")) {
            data["detail"] = detail.clone();
        }
        if decided == Some("cancelled") {
            data["status"] = json!("expired");
        }
        let mut entry = base;
        entry["kind"] = json!("permission");
        entry["data"] = data;
        return Some(entry);
    }
    let (kind, data) = match role {
        "user" => {
            let mut data =
                json!({"text":block.get("text").and_then(Value::as_str).unwrap_or_default()});
            if let Some(files) = block.get("files").and_then(Value::as_array) {
                data["attachments"] = json!(files
                    .iter()
                    .filter_map(Value::as_str)
                    .map(|name| json!({"name":name}))
                    .collect::<Vec<_>>());
            }
            ("user", data)
        }
        "assistant" => (
            "agent",
            json!({"text":block.get("text").and_then(Value::as_str).unwrap_or_default(),"final":block.get("streaming").and_then(Value::as_bool) != Some(true)}),
        ),
        "reasoning" => (
            "thought",
            json!({"text":block.get("text").and_then(Value::as_str).unwrap_or_default()}),
        ),
        "tool" => (
            "tool",
            json!({
                "title":block.pointer("/tool/label").and_then(Value::as_str).unwrap_or("Tool"),
                "toolKind":block.pointer("/tool/kind").and_then(Value::as_str).unwrap_or("other"),
                "status":block.pointer("/tool/status").and_then(Value::as_str).unwrap_or("in_progress"),
                "detail":block.pointer("/tool/detail").cloned().unwrap_or(Value::Null),
                "output":block.pointer("/tool/output").cloned().unwrap_or(Value::Null),
            }),
        ),
        "system" | "handoff"
            if block
                .get("text")
                .and_then(Value::as_str)
                .is_some_and(|text| !text.trim().is_empty()) =>
        {
            (
                "notice",
                json!({"text":block.get("text").and_then(Value::as_str).unwrap_or_default()}),
            )
        }
        _ => return None,
    };
    let mut entry = base;
    entry["kind"] = json!(kind);
    entry["data"] = data;
    Some(entry)
}

fn session_entries(bot_id: &str, session: &Value) -> Vec<Value> {
    let requests = session
        .get("requests")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let omitted = session
        .get("omitted")
        .and_then(Value::as_u64)
        .unwrap_or_default() as usize;
    let mut entries = Vec::new();
    let mut turn = 0;
    let mut last_at = 0;
    let mut count = omitted;
    for block in session
        .get("blocks")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if block.get("role").and_then(Value::as_str) == Some("user") {
            turn += 1;
        }
        let at = block.get("at").and_then(Value::as_u64).unwrap_or(last_at);
        last_at = last_at.max(at);
        if let Some(entry) = block_entry(bot_id, block, count, turn, &requests, at) {
            entries.push(entry);
        }
        count += 1;
    }
    for request in requests
        .iter()
        .filter(|request| request.get("kind").and_then(Value::as_str) == Some("question"))
    {
        let request_id = request.get("requestId").cloned().unwrap_or(json!(0));
        let id = format!(
            "{bot_id}/question-{}",
            request_id.as_u64().unwrap_or_default()
        );
        let prompt = request.get("prompt").cloned().unwrap_or(json!({}));
        let questions = prompt
            .get("questions")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let only = (questions.len() == 1).then(|| &questions[0]);
        let data = if let Some(question) = only.filter(|question| {
            !question
                .get("options")
                .and_then(Value::as_array)
                .is_none_or(Vec::is_empty)
                && question.get("multiSelect").and_then(Value::as_bool) != Some(true)
        }) {
            let options = question.get("options").and_then(Value::as_array).unwrap();
            json!({
                "decision":true,"question":question.get("prompt").and_then(Value::as_str).unwrap_or(""),
                "text":question.get("prompt").and_then(Value::as_str).unwrap_or(""),
                "choices":options.iter().filter_map(|option| option.get("label").and_then(Value::as_str)).collect::<Vec<_>>(),
                "recommended":options.iter().position(|option| option.get("recommended").and_then(Value::as_bool) == Some(true)),
                "status":"pending","selected":null,"requestId":request_id,
                "questionId":question.get("id").and_then(Value::as_str).unwrap_or_default(),
                "optionIds":options.iter().filter_map(|option| option.get("id").and_then(Value::as_str)).collect::<Vec<_>>(),
            })
        } else {
            json!({"text":format!("{}\n\nAnswer this on the Mac.",questions.iter().filter_map(|question| question.get("prompt").and_then(Value::as_str)).collect::<Vec<_>>().join("\n"))})
        };
        entries.push(json!({"id":id,"seq":count,"botId":bot_id,"kind":"notice","turn":turn,"data":data,"createdAt":last_at,"updatedAt":last_at}));
        count += 1;
    }
    entries
}

fn phone_refresh(
    engine: &EnginePhone,
    actions: &mut dyn PhoneActions,
) -> Result<Vec<Value>, String> {
    let _refresh = lock(&engine.refresh_lock);
    let overview = actions.call("overview", json!({}))?;
    let chat_bots = lock(&engine.state).chat_bots.clone();
    let mut bots = Vec::new();
    let mut entries = Vec::new();
    for bucket in ["needsYou", "running", "review", "interrupted", "idle"] {
        for item in overview
            .get(bucket)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let Some(session_id) = item.get("sessionId").and_then(Value::as_str) else {
                continue;
            };
            let session = actions
                .call("session", json!({"sessionId":session_id,"limit":80}))
                .ok();
            let bot_id = chat_bots
                .get(session_id)
                .cloned()
                .unwrap_or_else(|| format!("s-{session_id}"));
            bots.push(session_bot(item, session.as_ref(), bot_id.clone()));
            if let Some(session) = session {
                entries.extend(session_entries(&bot_id, &session));
            }
        }
    }
    let mut state = lock(&engine.state);
    bots.extend(state.new_chats.values().cloned());
    Ok(state.projection.update(bots, entries))
}

fn publish(host: &PhoneLinkHost, actions: &mut dyn PhoneActions) -> Result<(), ApiError> {
    let events = phone_refresh(&host.engine, actions).map_err(|error| ApiError::new(422, error))?;
    for event in events {
        let _ = host.events.send(event);
    }
    Ok(())
}

fn session_for_bot(state: &PhoneState, bot_id: &str) -> Result<String, ApiError> {
    if let Some(session) = bot_id.strip_prefix("s-") {
        return Ok(session.to_string());
    }
    state
        .chat_bots
        .iter()
        .find(|(_, bot)| bot.as_str() == bot_id)
        .map(|(session, _)| session.clone())
        .ok_or_else(|| ApiError::new(404, "That chat is no longer on this Mac."))
}

fn encoded_size(data: &str) -> usize {
    let padding = if data.ends_with("==") {
        2
    } else {
        usize::from(data.ends_with('='))
    };
    (data.len() / 4 * 3).saturating_sub(padding)
}

fn phone_upload(
    host: &PhoneLinkHost,
    actions: &mut dyn PhoneActions,
    body: Value,
) -> Result<Value, ApiError> {
    let id = body
        .get("uploadId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let data = body.get("data").and_then(Value::as_str).unwrap_or_default();
    if id.is_empty()
        || !data
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'='))
    {
        return Err(ApiError::new(400, "The file arrived damaged. Try again."));
    }
    let offset = body
        .get("offset")
        .and_then(Value::as_u64)
        .unwrap_or_default() as usize;
    let done = body.get("done").and_then(Value::as_bool) == Some(true);
    {
        let mut state = lock(&host.engine.state);
        let timestamp = now();
        state
            .uploads
            .retain(|_, upload| timestamp.saturating_sub(upload.at) <= 3_600_000);
        if offset == 0 {
            if !state.uploads.contains_key(id) && state.uploads.len() >= 50 {
                return Err(ApiError::new(429, "Too many files at once."));
            }
            state.uploads.insert(
                id.to_string(),
                PhoneUpload {
                    name: body
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("file")
                        .chars()
                        .take(200)
                        .collect(),
                    data: String::new(),
                    at: timestamp,
                },
            );
        }
        let upload = state
            .uploads
            .get_mut(id)
            .ok_or_else(|| ApiError::new(400, "The upload expired. Attach it again."))?;
        let current = base64::engine::general_purpose::STANDARD
            .decode(&upload.data)
            .map_err(|_| ApiError::new(400, "The file arrived damaged. Try again."))?
            .len();
        if current != offset {
            return Err(ApiError::new(
                400,
                "A piece of the file went missing. Attach it again.",
            ));
        }
        let additional = encoded_size(data);
        if current + additional > 20 * 1024 * 1024 {
            state.uploads.remove(id);
            return Err(ApiError::new(400, "Files up to 20 MB can be sent."));
        }
        upload.data.push_str(data);
        upload.at = timestamp;
    }
    if !done {
        return Ok(json!({}));
    }
    let upload = lock(&host.engine.state)
        .uploads
        .remove(id)
        .ok_or_else(|| ApiError::new(400, "The upload expired. Attach it again."))?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(upload.data)
        .map_err(|_| ApiError::new(400, "The file arrived damaged. Try again."))?;
    if bytes.len() > 20 * 1024 * 1024 {
        return Err(ApiError::new(400, "Files up to 20 MB can be sent."));
    }
    let attachment = actions
        .upload(id, upload.name, bytes)
        .map_err(|error| ApiError::new(422, error))?;
    Ok(json!({"attachment":attachment}))
}

fn phone_call(
    host: &PhoneLinkHost,
    actions: &mut dyn PhoneActions,
    method: &str,
    body: Value,
) -> Result<Value, ApiError> {
    match method {
        "hello" => {
            let projects = perform(actions, "projects", json!({}))?;
            let backends = projects
                .get("harnesses")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(|choice| {
                    let harness = choice.get("harness").and_then(Value::as_str).unwrap_or_default();
                    json!({"id":harness,"name":choice.get("title").and_then(Value::as_str).unwrap_or(harness),"available":true,"installed":true,"signedIn":true,"command":harness,"installHint":""})
                })
                .collect::<Vec<_>>();
            let state = lock(&host.engine.state);
            let mut hello = lock(&host.engine.hello).clone();
            if !hello.is_object() {
                hello = json!({});
            }
            hello["hostId"] = json!(state.projection.host_id);
            hello["version"] = json!("2.47.0");
            hello["schema"] = json!(1);
            hello["os"] = json!("macos");
            hello["device"] = json!("laptop");
            hello["backends"] = json!(backends);
            hello["rev"] = json!(state.projection.rev);
            hello["autoOrder"] = json!(false);
            hello["canUpdate"] = json!(false);
            hello["canJoinAccount"] = json!(false);
            hello["joinAccount"] = json!(false);
            Ok(hello)
        }
        "history" => {
            let bot_id = body
                .get("botId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let before = body
                .get("beforeSeq")
                .and_then(Value::as_u64)
                .unwrap_or(u64::MAX);
            let limit = body
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(100)
                .min(200) as usize;
            Ok(json!({"entries":lock(&host.engine.state).projection.history(bot_id,before,limit)}))
        }
        "upload" => phone_upload(host, actions, body),
        "send" => {
            let bot_id = body
                .get("botId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let text = body
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim();
            let files = body
                .get("attachments")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if text.is_empty() && files.is_empty() {
                return Err(ApiError::new(400, "Write a message first."));
            }
            let new_chat = lock(&host.engine.state).new_chats.get(bot_id).cloned();
            let command_id = if let Some(chat) = new_chat {
                let started = perform(
                    actions,
                    "newChat",
                    json!({
                        "text":text,"cwd":chat.get("cwd").and_then(Value::as_str).unwrap_or_default(),
                        "harness":chat.get("backend").and_then(Value::as_str).unwrap_or("claude"),
                        "model":chat.get("model").cloned().unwrap_or(Value::Null),
                        "files":files,"_native":true,
                    }),
                )?;
                let session_id = started
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| ApiError::new(500, "Irgatos did not start the chat."))?
                    .to_string();
                let command_id = started
                    .get("commandId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| ApiError::new(500, "Irgatos did not acknowledge the message."))?
                    .to_string();
                let mut state = lock(&host.engine.state);
                state.new_chats.remove(bot_id);
                state.chat_bots.insert(session_id, bot_id.to_string());
                command_id
            } else {
                let session_id = session_for_bot(&lock(&host.engine.state), bot_id)?;
                let sent = perform(
                    actions,
                    "send",
                    json!({"sessionId":session_id,"text":text,"files":files}),
                )?;
                sent.get("commandId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| ApiError::new(500, "Irgatos did not acknowledge the message."))?
                    .to_string()
            };
            {
                let mut state = lock(&host.engine.state);
                for id in files.iter().filter_map(Value::as_str) {
                    state.uploads.remove(id);
                }
            }
            publish(host, actions)?;
            let state = lock(&host.engine.state);
            let history = state.projection.history(bot_id, u64::MAX, 50);
            let entry_id = format!("{bot_id}/{command_id}");
            let mut sent = if let Some(entry) = history
                .iter()
                .find(|entry| entry.get("id").and_then(Value::as_str) == Some(&entry_id))
                .cloned()
            {
                entry
            } else {
                // A queued host command has no transcript block yet. Acknowledge
                // its exact command instead of naming the previous user turn.
                let (seq, turn) = history
                    .last()
                    .map(|entry| {
                        (
                            entry.get("seq").and_then(Value::as_u64).unwrap_or_default() + 1,
                            entry
                                .get("turn")
                                .and_then(Value::as_u64)
                                .unwrap_or_default()
                                + 1,
                        )
                    })
                    .unwrap_or((0, 1));
                json!({
                    "id":entry_id,"seq":seq,"botId":bot_id,"kind":"user","turn":turn,
                    "data":{"text":text,"queued":true},"createdAt":now(),"updatedAt":now(),
                })
            };
            if let Some(nonce) = body.get("clientNonce") {
                sent["data"]["clientNonce"] = nonce.clone();
            }
            Ok(json!({"entry":sent}))
        }
        "stop" => {
            let bot_id = body
                .get("botId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let session_id = session_for_bot(&lock(&host.engine.state), bot_id)?;
            perform(actions, "stop", json!({"sessionId":session_id}))?;
            publish(host, actions)?;
            Ok(json!({}))
        }
        "respondPermission" | "respondDecision" => {
            let entry_id = body
                .get("entryId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let (bot_id, _) = entry_id
                .split_once('/')
                .ok_or_else(|| ApiError::new(404, "That card is no longer in the chat."))?;
            let entry = lock(&host.engine.state)
                .projection
                .entries
                .get(bot_id)
                .and_then(|entries| entries.get(entry_id))
                .map(|kept| kept.value.clone())
                .ok_or_else(|| ApiError::new(404, "That card is no longer in the chat."))?;
            let session_id = session_for_bot(&lock(&host.engine.state), bot_id)?;
            if method == "respondPermission" {
                let option = body
                    .get("optionId")
                    .and_then(Value::as_str)
                    .unwrap_or("deny");
                let decision = if matches!(option, "allow" | "allowAll") {
                    option
                } else {
                    "deny"
                };
                perform(
                    actions,
                    "approval",
                    json!({"sessionId":session_id,"requestId":entry.pointer("/data/requestId"),"decision":decision}),
                )?;
            } else {
                let option = body
                    .get("option")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let choices = entry
                    .pointer("/data/choices")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let ids = entry
                    .pointer("/data/optionIds")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let question_id = entry
                    .pointer("/data/questionId")
                    .cloned()
                    .unwrap_or(json!(""));
                let index = choices
                    .iter()
                    .position(|choice| choice.as_str() == Some(option));
                let question_id = question_id.as_str().unwrap_or_default();
                let mut answers = json!({});
                let mut custom = json!({});
                if let Some(index) = index {
                    answers[question_id] =
                        json!([ids.get(index).and_then(Value::as_str).unwrap_or_default()]);
                } else {
                    custom[question_id] = json!(option);
                }
                perform(
                    actions,
                    "answer",
                    json!({"sessionId":session_id,"requestId":entry.pointer("/data/requestId"),"answers":answers,"custom":custom}),
                )?;
            }
            publish(host, actions)?;
            Ok(json!({}))
        }
        "createBot" => {
            let projects = perform(actions, "projects", json!({}))?;
            let cwd = body.get("cwd").and_then(Value::as_str).unwrap_or_default();
            let rows = projects
                .get("projects")
                .and_then(Value::as_array)
                .ok_or_else(|| ApiError::new(500, "Invalid projects"))?;
            let place = rows
                .iter()
                .find(|project| project.get("path").and_then(Value::as_str) == Some(cwd))
                .or_else(|| rows.first())
                .ok_or_else(|| ApiError::new(400, "No project is set up on this Mac."))?;
            if cwd
                != place
                    .get("path")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
            {
                return Err(ApiError::new(400, "Pick one of your projects."));
            }
            let choice = projects
                .get("harnesses")
                .and_then(Value::as_array)
                .and_then(|choices| {
                    let wanted = body.get("backend").and_then(Value::as_str);
                    choices.iter().find(|choice| {
                        wanted.is_some_and(|wanted| {
                            choice.get("harness").and_then(Value::as_str) == Some(wanted)
                        })
                    })
                })
                .or_else(|| place.get("choice"))
                .cloned()
                .unwrap_or(json!({}));
            let harness = choice
                .get("harness")
                .and_then(Value::as_str)
                .ok_or_else(|| ApiError::new(400, "No agent is set up on this Mac."))?;
            let id = format!("n-{}", uuid::Uuid::new_v4());
            let created = now();
            let mut bot = session_bot(
                &json!({"title":body.get("name").and_then(Value::as_str).filter(|name| !name.trim().is_empty()).unwrap_or("New chat"),"harness":harness,"projectLabel":place.get("label").cloned().unwrap_or(json!("Chats")),"workCwd":cwd,"bucket":"idle","at":created}),
                None,
                id.clone(),
            );
            bot["createdAt"] = json!(created);
            bot["lastAt"] = json!(created);
            bot["cwd"] = json!(cwd);
            if let Some(model) = body.get("model") {
                bot["model"] = model.clone();
            }
            lock(&host.engine.state).new_chats.insert(id.clone(), bot);
            publish(host, actions)?;
            Ok(
                json!({"bot":lock(&host.engine.state).projection.bots.get(&id).map(|kept| kept.value.clone()).ok_or_else(|| ApiError::new(500, "Irgatos made the chat but could not show it."))?}),
            )
        }
        "updateBot" => {
            let bot_id = body
                .get("id")
                .or_else(|| body.get("botId"))
                .and_then(Value::as_str)
                .unwrap_or_default();
            if lock(&host.engine.state).new_chats.contains_key(bot_id) {
                let mut state = lock(&host.engine.state);
                let chat = state.new_chats.get_mut(bot_id).unwrap();
                if let Some(name) = body.get("name").and_then(Value::as_str) {
                    chat["name"] = json!(name);
                }
                if let Some(backend) = body.get("backend").and_then(Value::as_str) {
                    chat["backend"] = json!(backend);
                }
                if let Some(model) = body.get("model").and_then(Value::as_str) {
                    chat["model"] = json!(model);
                }
                drop(state);
            } else {
                let session_id = session_for_bot(&lock(&host.engine.state), bot_id)?;
                if let Some(name) = body
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|name| !name.trim().is_empty())
                {
                    perform(
                        actions,
                        "renameChat",
                        json!({"sessionId":session_id,"title":name}),
                    )?;
                }
                if body.get("backend").is_some() || body.get("model").is_some() {
                    let current = lock(&host.engine.state)
                        .projection
                        .bots
                        .get(bot_id)
                        .map(|kept| kept.value.clone())
                        .unwrap_or(json!({}));
                    perform(
                        actions,
                        "setModel",
                        json!({"sessionId":session_id,"harness":body.get("backend").and_then(Value::as_str).or_else(|| current.get("backend").and_then(Value::as_str)).unwrap_or("claude"),"model":body.get("model").and_then(Value::as_str).or_else(|| current.get("model").and_then(Value::as_str)).unwrap_or("")}),
                    )?;
                }
                if let Some(mode) = body.get("mode").and_then(Value::as_str) {
                    perform(
                        actions,
                        "setMode",
                        json!({"sessionId":session_id,"mode":mode}),
                    )?;
                }
            }
            publish(host, actions)?;
            let bot = lock(&host.engine.state)
                .projection
                .bots
                .get(bot_id)
                .map(|kept| kept.value.clone())
                .ok_or_else(|| ApiError::new(404, "That chat is no longer on this Mac."))?;
            Ok(json!({"bot":bot}))
        }
        "deleteBot" => {
            let bot_id = body
                .get("botId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if lock(&host.engine.state).new_chats.remove(bot_id).is_none() {
                return Err(ApiError::new(403, "Delete this on the Mac."));
            }
            publish(host, actions)?;
            Ok(json!({}))
        }
        "listDirs" => {
            let projects = perform(actions, "projects", json!({}))?;
            let rows = projects
                .get("projects")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter(|project| {
                    !project
                        .get("path")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .is_empty()
                })
                .collect::<Vec<_>>();
            Ok(json!({
                "recent":rows.iter().map(|project| json!({"path":project.get("path"),"usedAt":0})).collect::<Vec<_>>(),
                "ancestors":[],"path":body.get("path").and_then(Value::as_str).unwrap_or(""),"parent":null,"isGit":false,
                "dirs":rows.iter().map(|project| json!({"name":project.get("label"),"path":project.get("path"),"isGit":true})).collect::<Vec<_>>(),
            }))
        }
        "selectWorkspace" => {
            let path = body.get("path").and_then(Value::as_str).unwrap_or_default();
            let projects = perform(actions, "projects", json!({}))?;
            if !projects
                .get("projects")
                .and_then(Value::as_array)
                .is_some_and(|rows| {
                    rows.iter()
                        .any(|project| project.get("path").and_then(Value::as_str) == Some(path))
                })
            {
                return Err(ApiError::new(
                    400,
                    "Pick one of your projects. Add new ones on the Mac.",
                ));
            }
            Ok(json!({"path":path}))
        }
        "agentModels" => {
            let backend = body
                .get("backend")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let models = perform(actions, "models", json!({}))?;
            let found = models
                .get("harnesses")
                .and_then(Value::as_array)
                .and_then(|harnesses| {
                    harnesses.iter().find(|harness| {
                        harness.get("harness").and_then(Value::as_str) == Some(backend)
                    })
                })
                .ok_or_else(|| ApiError::new(404, "That agent isn't set up on this Mac."))?;
            Ok(
                json!({"models":found.get("models").and_then(Value::as_array).into_iter().flatten().map(|model| json!({"id":model.get("id"),"name":model.get("name")})).collect::<Vec<_>>()}),
            )
        }
        "usage" => Ok(json!({"providers":[],"services":[]})),
        "setUsageShown" | "setUsageOrder" | "markRead" | "registerDevice" | "unregisterDevice"
        | "registerActivity" | "refreshBackends" => Ok(json!({})),
        _ => Err(ApiError::new(
            404,
            format!("{method} isn't available on Irgatos without its window."),
        )),
    }
}

fn engine_request(
    host: &PhoneLinkHost,
    actions: &mut dyn PhoneActions,
    request: Request,
) -> Result<Value, ApiError> {
    match request.kind {
        "call" => phone_call(
            host,
            actions,
            request.method.as_deref().unwrap_or_default(),
            request.body,
        ),
        "catchUp" => {
            phone_refresh(&host.engine, actions).map_err(|error| ApiError::new(422, error))?;
            let since = request
                .body
                .get("since")
                .and_then(Value::as_u64)
                .unwrap_or_default();
            Ok(json!(lock(&host.engine.state).projection.catch_up(since)))
        }
        _ => Err(ApiError::new(
            503,
            "Pairing needs the Irgatos window on the Mac.",
        )),
    }
}

/// The main window's side of the link.
struct WindowBackend {
    app: AppHandle,
    pending: Pending,
    events: broadcast::Sender<Value>,
}

/// Keeps a request in `pending` exactly as long as its answer can still be awaited:
/// it is removed when the wait ends and also when the phone drops the call (it
/// disconnected or gave up) before the window answered.
struct PendingEntry {
    pending: Pending,
    id: String,
}

impl PendingEntry {
    fn register(pending: &Pending, id: String) -> (Self, oneshot::Receiver<Value>) {
        let (tx, rx) = oneshot::channel();
        lock(pending).insert(id.clone(), tx);
        let entry = Self {
            pending: pending.clone(),
            id,
        };
        (entry, rx)
    }
}

impl Drop for PendingEntry {
    fn drop(&mut self) {
        lock(&self.pending).remove(&self.id);
    }
}

/// The window's answer to a registered request, or an error the phone can show.
async fn await_reply(
    entry: PendingEntry,
    rx: oneshot::Receiver<Value>,
    delivered: bool,
    wait: Duration,
) -> Result<Value, ApiError> {
    let reply = if delivered {
        tokio::time::timeout(wait, rx)
            .await
            .ok()
            .and_then(Result::ok)
    } else {
        None
    };
    drop(entry);
    let Some(reply) = reply else {
        let message = if delivered {
            "Irgatos did not answer in time. Is its window open on the Mac?"
        } else {
            "The Irgatos window is closed on the Mac."
        };
        return Err(ApiError::new(503, message));
    };
    if reply["ok"] == true {
        return Ok(reply["result"].clone());
    }
    let status = reply["status"]
        .as_u64()
        .and_then(|s| u16::try_from(s).ok())
        .unwrap_or(400);
    Err(ApiError::new(
        status,
        reply["error"]
            .as_str()
            .unwrap_or("Irgatos could not do that."),
    ))
}

fn use_local_engine<R: tauri::Runtime>(app: &AppHandle<R>, kind: &str, running: bool) -> bool {
    app.get_webview_window(WINDOW).is_none() && kind != "pair" && running
}

fn native_bot(app: &AppHandle, host: &PhoneLinkHost, bot_id: &str) -> bool {
    if let Some(session_id) = bot_id.strip_prefix("s-") {
        return crate::local_engine::is_surface_session(app, session_id);
    }
    let state = lock(&host.engine.state);
    state.new_chats.contains_key(bot_id) || state.chat_bots.values().any(|mapped| mapped == bot_id)
}

fn native_request(app: &AppHandle, host: &PhoneLinkHost, request: &Request) -> bool {
    if request.kind == "catchUp" {
        return true;
    }
    let Some(method) = request.method.as_deref() else {
        return false;
    };
    if matches!(method, "hello" | "history" | "createBot") {
        return true;
    }
    let bot_id = match method {
        "respondPermission" | "respondDecision" => request
            .body
            .get("entryId")
            .and_then(Value::as_str)
            .and_then(|id| id.split('/').next()),
        "send" | "stop" | "upload" | "deleteBot" => {
            request.body.get("botId").and_then(Value::as_str)
        }
        "updateBot" => request
            .body
            .get("id")
            .or_else(|| request.body.get("botId"))
            .and_then(Value::as_str),
        _ => None,
    };
    bot_id.is_some_and(|id| native_bot(app, host, id))
}

impl WindowBackend {
    fn ask(&self, request: Request, wait: Duration) -> BoxFuture<'static, Result<Value, ApiError>> {
        let native = use_local_engine(
            &self.app,
            request.kind,
            crate::local_engine::running(&self.app),
        ) || (crate::web_access::hybrid_phone_active(&self.app)
            && native_request(&self.app, &self.app.state::<PhoneLinkHost>(), &request));
        if !native {
            return self.ask_window(request, wait);
        }
        let app = self.app.clone();
        Box::pin(async move {
            tauri::async_runtime::spawn_blocking(move || {
                let host = app.state::<PhoneLinkHost>();
                engine_request(&host, &mut LocalPhoneActions { app: &app }, request)
            })
            .await
            .map_err(|_| ApiError::new(503, "The local engine did not answer."))?
        })
    }

    /// Hands a request to the main window; its answer, or an error the phone can show.
    fn ask_window(
        &self,
        mut request: Request,
        wait: Duration,
    ) -> BoxFuture<'static, Result<Value, ApiError>> {
        let id = uuid::Uuid::new_v4().to_string();
        request.id = id.clone();
        let (entry, rx) = PendingEntry::register(&self.pending, id);
        let delivered = self.app.get_webview_window(WINDOW).is_some()
            && self.app.emit_to(WINDOW, EVENT, request).is_ok();
        Box::pin(await_reply(entry, rx, delivered, wait))
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Backend for WindowBackend {
    fn call(
        &self,
        device: &Device,
        method: &str,
        body: Value,
    ) -> BoxFuture<'static, Result<Value, ApiError>> {
        let request = Request {
            id: String::new(),
            kind: "call",
            method: Some(method.to_owned()),
            body,
            device: Some(device.into()),
        };
        self.ask(request, CALL_TIMEOUT)
    }

    /// `events`: subscribed to the live events first, then the window's catch-up after
    /// `since`, then live. Duplicates are fine: the app upserts by id and rev.
    fn subscribe(
        &self,
        device: &Device,
        kind: &str,
        body: &Value,
    ) -> Result<BoxStream<'static, Value>, ApiError> {
        if kind != "events" {
            return Err(ApiError::not_found(kind));
        }
        let live = self.events.subscribe();
        let catch_up = self.ask(
            Request {
                id: String::new(),
                kind: "catchUp",
                method: None,
                body: body.clone(),
                device: Some(device.into()),
            },
            CALL_TIMEOUT,
        );
        let tail = futures::stream::unfold(Some(live), |live| async move {
            let mut live = live?;
            match live.recv().await {
                Ok(event) => Some((event, Some(live))),
                // Fell behind: the phone starts over from its last rev.
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    Some((json!({"type": "resync"}), None))
                }
                Err(broadcast::error::RecvError::Closed) => None,
            }
        });
        let mut tail = Some(tail);
        // Without its catch-up (the window closed or slow) the stream ends; the phone retries.
        let stream =
            futures::stream::once(catch_up).flat_map(move |reply| match (reply, tail.take()) {
                (Ok(Value::Array(events)), Some(tail)) => {
                    futures::stream::iter(events).chain(tail).boxed()
                }
                _ => futures::stream::empty().boxed(),
            });
        Ok(stream.boxed())
    }

    fn ask_pairing(&self, q: PairQuestion) -> BoxFuture<'static, bool> {
        let body = json!({"name": q.name, "platform": q.platform, "checkCode": q.check_code, "deviceKey": q.device_key});
        let answer = self.ask(
            Request {
                id: String::new(),
                kind: "pair",
                method: None,
                body,
                device: None,
            },
            PAIR_TIMEOUT,
        );
        Box::pin(async move { answer.await.is_ok_and(|v| v["allow"] == true) })
    }
}

#[derive(Default)]
struct Inner {
    link: Option<PhoneLink>,
    error: Option<String>,
}

pub struct PhoneLinkHost {
    inner: Arc<tokio::sync::Mutex<Inner>>,
    pending: Pending,
    events: broadcast::Sender<Value>,
    engine: Arc<EnginePhone>,
}

impl Default for PhoneLinkHost {
    fn default() -> Self {
        Self {
            inner: Arc::default(),
            pending: Arc::default(),
            events: broadcast::channel(EVENT_BUFFER).0,
            engine: Arc::new(EnginePhone {
                state: Mutex::new(PhoneState {
                    projection: Projection {
                        host_id: uuid::Uuid::new_v4().to_string(),
                        ..Projection::default()
                    },
                    ..PhoneState::default()
                }),
                ..EnginePhone::default()
            }),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneLinkStatus {
    enabled: bool,
    running: bool,
    port: u16,
    error: Option<String>,
    /// Where phones reach this Mac, best first.
    urls: Vec<String>,
    devices: Vec<Device>,
    computer_id: Option<String>,
    relay: Option<RelayView>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayView {
    url: String,
    #[serde(flatten)]
    status: RelayStatus,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingOffer {
    link: String,
    /// The link as a QR code (SVG markup).
    qr: String,
    expires_at: i64,
}

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

fn write_config(dir: &Path, config: &Config) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    crate::state_file::write_json_atomic(&dir.join(CONFIG_FILE), config, true)
}

/// The relay this Mac uses, with its token; `None` until both are set.
fn relay_config(dir: &Path, config: &Config) -> Option<RelayConfig> {
    let url = config.relay_url.clone()?;
    let token = std::fs::read_to_string(dir.join(RELAY_TOKEN_FILE))
        .ok()?
        .trim()
        .to_owned();
    (!token.is_empty()).then(|| RelayConfig {
        url,
        token,
        platform: std::env::consts::OS.replace("darwin", "macos"),
        version: env!("CARGO_PKG_VERSION").to_owned(),
    })
}

fn read_config(dir: &Path) -> Config {
    std::fs::read_to_string(dir.join(CONFIG_FILE))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

/// This computer's name as phones show it.
fn computer_name() -> String {
    crate::sys_info::computer_name()
        .or_else(|| std::env::var("HOSTNAME").ok().filter(|n| !n.is_empty()))
        .unwrap_or_else(|| "My computer".into())
}

/// Tailscale (100.64.0.0/10) before the private LAN ranges.
fn rank(ip: IpAddr) -> Option<u8> {
    let IpAddr::V4(v4) = ip else { return None };
    let [a, b, ..] = v4.octets();
    match (a, b) {
        (100, 64..=127) => Some(0),
        (192, 168) => Some(1),
        (10, _) => Some(2),
        (172, 16..=31) => Some(3),
        _ => None,
    }
}

/// Direct addresses for phones, best first.
fn direct_urls() -> Vec<String> {
    ranked_urls(&crate::sys_info::inet_addresses_in(
        &crate::sys_info::interface_listing(),
    ))
}

fn ranked_urls(ips: &[IpAddr]) -> Vec<String> {
    let mut ranked: Vec<(u8, IpAddr)> = ips
        .iter()
        .filter_map(|ip| rank(*ip).map(|r| (r, *ip)))
        .collect();
    ranked.sort_by_key(|(r, _)| *r);
    ranked.dedup_by_key(|(_, ip)| *ip);
    ranked
        .into_iter()
        .map(|(_, ip)| format!("http://{ip}:{PORT}"))
        .collect()
}

async fn apply(app: &AppHandle, host: &PhoneLinkHost, enabled: bool) {
    let mut inner = host.inner.lock().await;
    if !enabled {
        inner.link = None;
        inner.error = None;
        return;
    }
    if inner.link.is_some() {
        return;
    }
    let started = async {
        let root = data_dir(app)?;
        let dir = root.join(DIR);
        let backend = Arc::new(WindowBackend {
            app: app.clone(),
            pending: host.pending.clone(),
            events: host.events.clone(),
        });
        let mut link =
            PhoneLink::open(&dir, &computer_name(), backend).map_err(|e| format!("{e:#}"))?;
        link.listen(SocketAddr::from(([0, 0, 0, 0], PORT)))
            .await
            .map_err(|e| format!("Port {PORT} is not free: {e:#}"))?;
        // The saved relay is joined again on every start, not only when it is set.
        link.set_relay(relay_config(&root, &read_config(&root)));
        *lock(&host.engine.hello) = link.hello_fields();
        Ok::<_, String>(link)
    }
    .await;
    match started {
        Ok(link) => {
            inner.link = Some(link);
            inner.error = None;
        }
        Err(error) => inner.error = Some(error),
    }
}

async fn status(app: &AppHandle, host: &PhoneLinkHost) -> Result<PhoneLinkStatus, String> {
    let config = read_config(&data_dir(app)?);
    let enabled = config.enabled;
    let urls = tauri::async_runtime::spawn_blocking(direct_urls)
        .await
        .map_err(|e| e.to_string())?;
    let inner = host.inner.lock().await;
    Ok(PhoneLinkStatus {
        enabled,
        running: inner.link.is_some(),
        port: PORT,
        error: inner.error.clone(),
        urls,
        devices: inner
            .link
            .as_ref()
            .map(PhoneLink::devices)
            .unwrap_or_default(),
        computer_id: inner.link.as_ref().map(PhoneLink::computer_id),
        relay: config.relay_url.map(|url| RelayView {
            url,
            status: inner
                .link
                .as_ref()
                .and_then(PhoneLink::relay_status)
                .unwrap_or_default(),
        }),
    })
}

pub fn init(app: &AppHandle) -> Result<(), String> {
    let enabled = read_config(&data_dir(app)?).enabled;
    app.manage(PhoneLinkHost::default());
    if enabled {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let host = app.state::<PhoneLinkHost>();
            apply(&app, &host, true).await;
        });
    }
    Ok(())
}

#[tauri::command]
pub async fn phone_link_status(
    app: AppHandle,
    host: State<'_, PhoneLinkHost>,
) -> Result<PhoneLinkStatus, String> {
    status(&app, &host).await
}

#[tauri::command]
pub async fn phone_link_set_enabled(
    app: AppHandle,
    host: State<'_, PhoneLinkHost>,
    enabled: bool,
) -> Result<PhoneLinkStatus, String> {
    let dir = data_dir(&app)?;
    let config = Config {
        enabled,
        ..read_config(&dir)
    };
    write_config(&dir, &config)?;
    apply(&app, &host, enabled).await;
    status(&app, &host).await
}

/// A relay address as saved: HTTPS, or HTTP on this machine for a local
/// relay, never with user info. Empty clears it. Saved as the URL parser
/// writes it, so the host the client signs is the one the relay checks.
fn relay_address(url: &str) -> Result<String, String> {
    let url = url.trim();
    if url.is_empty() {
        return Ok(String::new());
    }
    let parsed = crate::net_guard::validate_https_or_loopback(url)
        .map_err(|e| format!("Relay address refused: {e}"))?;
    let url = parsed.as_str().trim_end_matches('/').to_owned();
    irgatos_phone_link::relay::authority(&url).map_err(|e| format!("{e:#}"))?;
    Ok(url)
}

/// The relay for phones away from home: its address and token, or none (both empty).
#[tauri::command]
pub async fn phone_link_set_relay(
    app: AppHandle,
    host: State<'_, PhoneLinkHost>,
    url: String,
    token: String,
) -> Result<PhoneLinkStatus, String> {
    let dir = data_dir(&app)?;
    let url = relay_address(&url)?;
    // An empty token keeps the saved one, so the address can change on its own.
    if !token.trim().is_empty() || url.is_empty() {
        crate::voice::store_secret(
            &dir.join(RELAY_TOKEN_FILE),
            if url.is_empty() { "" } else { token.trim() },
        )?;
    }
    let config = Config {
        relay_url: (!url.is_empty()).then_some(url),
        ..read_config(&dir)
    };
    if config.relay_url.is_some() && relay_config(&dir, &config).is_none() {
        return Err("Enter the relay token too.".into());
    }
    write_config(&dir, &config)?;
    if let Some(link) = host.inner.lock().await.link.as_mut() {
        link.set_relay(relay_config(&dir, &config));
        *lock(&host.engine.hello) = link.hello_fields();
    }
    status(&app, &host).await
}

/// A new one-time code, as a link and a QR code.
#[tauri::command]
pub async fn phone_link_pairing(host: State<'_, PhoneLinkHost>) -> Result<PairingOffer, String> {
    let urls = tauri::async_runtime::spawn_blocking(direct_urls)
        .await
        .map_err(|e| e.to_string())?;
    if urls.is_empty() {
        return Err("This Mac has no Wi-Fi or Tailscale address a phone could reach.".into());
    }
    let inner = host.inner.lock().await;
    let link = inner
        .link
        .as_ref()
        .ok_or("Turn on the iPhone app link first.")?;
    let (link, issued) = link.pairing_link(APP_SCHEME, &urls);
    let qr = irgatos_phone_link::pairing::qr_svg(&link)
        .ok_or("The pairing code is too long for a QR code.")?;
    Ok(PairingOffer {
        link,
        qr,
        expires_at: issued.expires_at,
    })
}

#[tauri::command]
pub async fn phone_link_remove_device(
    app: AppHandle,
    host: State<'_, PhoneLinkHost>,
    key: String,
) -> Result<PhoneLinkStatus, String> {
    {
        let inner = host.inner.lock().await;
        if let Some(link) = inner.link.as_ref() {
            link.remove_device(&key).map_err(|e| format!("{e:#}"))?;
        }
    }
    status(&app, &host).await
}

/// The identity fields of the app's `hello` answer.
#[tauri::command]
pub async fn phone_link_hello_fields(host: State<'_, PhoneLinkHost>) -> Result<Value, String> {
    let inner = host.inner.lock().await;
    inner
        .link
        .as_ref()
        .map(PhoneLink::hello_fields)
        .ok_or_else(|| "The iPhone app link is off.".into())
}

#[tauri::command]
pub fn phone_link_reply(
    window: WebviewWindow,
    host: State<'_, PhoneLinkHost>,
    id: String,
    response: Value,
) -> Result<(), String> {
    if window.label() != WINDOW {
        return Ok(());
    }
    if let Some(reply) = lock(&host.pending).remove(&id) {
        let _ = reply.send(response);
    }
    Ok(())
}

/// Recomputes changed Codync bots and entries outside the host's SSE reader.
/// Bursts coalesce, and a change arriving during a refresh schedules one more.
pub(crate) fn local_engine_event(app: &AppHandle) {
    let Some(host) = app.try_state::<PhoneLinkHost>() else {
        return;
    };
    let window_only =
        app.get_webview_window(WINDOW).is_some() && !crate::web_access::hybrid_phone_active(app);
    if window_only {
        if host.engine.headless.swap(false, Ordering::SeqCst) {
            let _ = host.events.send(json!({"type":"resync"}));
        }
        return;
    }
    if !host.engine.headless.swap(true, Ordering::SeqCst) {
        // The window projection and the native one have independent revision
        // domains. Force a fresh hello instead of mixing them mid-stream.
        let _ = host.events.send(json!({"type":"resync"}));
    }
    if host.events.receiver_count() == 0 {
        return;
    }
    host.engine.dirty.fetch_add(1, Ordering::SeqCst);
    if host.engine.refreshing.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || loop {
        let host = app.state::<PhoneLinkHost>();
        let before = host.engine.dirty.load(Ordering::SeqCst);
        match phone_refresh(&host.engine, &mut LocalPhoneActions { app: &app }) {
            Ok(events) => {
                for event in events {
                    let _ = host.events.send(event);
                }
            }
            Err(_) => {
                let _ = host.events.send(json!({"type":"resync"}));
            }
        }
        host.engine.refreshing.store(false, Ordering::SeqCst);
        if host.engine.dirty.load(Ordering::SeqCst) == before
            || host.engine.refreshing.swap(true, Ordering::SeqCst)
        {
            break;
        }
    });
}

/// Whether any phone has an `events` stream open: the window takes snapshots only then.
#[tauri::command]
pub fn phone_link_listening(host: State<'_, PhoneLinkHost>) -> bool {
    host.events.receiver_count() > 0
}

/// Live events for every connected phone, in rev order.
#[tauri::command]
pub fn phone_link_emit(window: WebviewWindow, host: State<'_, PhoneLinkHost>, events: Vec<Value>) {
    if window.label() != WINDOW {
        return;
    }
    if crate::web_access::hybrid_phone_active(window.app_handle()) {
        local_engine_event(window.app_handle());
        return;
    }
    for event in events {
        // No phone listening is fine.
        let _ = host.events.send(event);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pending_ids(pending: &Pending) -> Vec<String> {
        lock(pending).keys().cloned().collect()
    }

    #[test]
    fn a_dropped_call_forgets_its_pending_request() {
        let pending = Pending::default();
        let (entry, rx) = PendingEntry::register(&pending, "unpolled".into());
        let call = await_reply(entry, rx, true, PAIR_TIMEOUT);
        assert_eq!(pending_ids(&pending), ["unpolled"]);
        drop(call);
        assert!(pending_ids(&pending).is_empty());

        tauri::async_runtime::block_on(async {
            let (entry, rx) = PendingEntry::register(&pending, "waiting".into());
            let mut call = Box::pin(await_reply(entry, rx, true, PAIR_TIMEOUT));
            assert!(futures::poll!(call.as_mut()).is_pending());
            assert_eq!(pending_ids(&pending), ["waiting"]);
            // The phone disconnected mid-wait.
            drop(call);
        });
        assert!(pending_ids(&pending).is_empty());
    }

    #[test]
    fn an_answered_or_undelivered_call_forgets_its_pending_request() {
        let pending = Pending::default();
        tauri::async_runtime::block_on(async {
            let (entry, rx) = PendingEntry::register(&pending, "answered".into());
            let call = await_reply(entry, rx, true, CALL_TIMEOUT);
            let tx = lock(&pending).remove("answered").unwrap();
            tx.send(json!({"ok": true, "result": 7})).unwrap();
            assert_eq!(call.await.unwrap(), json!(7));

            let (entry, rx) = PendingEntry::register(&pending, "closed".into());
            assert_eq!(
                await_reply(entry, rx, false, CALL_TIMEOUT)
                    .await
                    .unwrap_err()
                    .status,
                503
            );
        });
        assert!(pending_ids(&pending).is_empty());
    }

    #[test]
    fn native_images_keep_their_mime_type() {
        assert_eq!(image_mime(b"\x89PNG\r\n\x1a\nrest"), Some("image/png"));
        assert_eq!(image_mime(&[0xff, 0xd8, 0xff, 0xdb]), Some("image/jpeg"));
        assert_eq!(image_mime(b"GIF89a-rest"), Some("image/gif"));
        assert_eq!(image_mime(b"RIFF1234WEBP-rest"), Some("image/webp"));
        assert_eq!(image_mime(b"plain text"), None);
    }

    #[test]
    fn upload_size_excludes_base64_padding() {
        assert_eq!(encoded_size("TQ=="), 1);
        assert_eq!(encoded_size("TWE="), 2);
        assert_eq!(encoded_size("TWFU"), 3);
        assert_eq!(encoded_size(""), 0);
    }

    #[test]
    fn unfinished_uploads_are_counted_and_expire() {
        let host = PhoneLinkHost::default();
        let mut actions = |_: &str, _: Value| unreachable!();
        for index in 0..50 {
            phone_upload(
                &host,
                &mut actions,
                json!({"uploadId":format!("upload-{index}"),"offset":0,"data":"","done":false}),
            )
            .unwrap();
        }
        assert_eq!(lock(&host.engine.state).uploads.len(), 50);
        assert_eq!(
            phone_upload(
                &host,
                &mut actions,
                json!({"uploadId":"overflow","offset":0,"data":"","done":false}),
            )
            .unwrap_err()
            .status,
            429
        );
        for upload in lock(&host.engine.state).uploads.values_mut() {
            upload.at = 0;
        }
        phone_upload(
            &host,
            &mut actions,
            json!({"uploadId":"fresh","offset":0,"data":"","done":false}),
        )
        .unwrap();
        assert_eq!(lock(&host.engine.state).uploads.len(), 1);
    }

    #[test]
    fn relay_addresses_are_parsed_not_prefix_matched() {
        assert_eq!(
            relay_address(" https://relay.example.com/ ").unwrap(),
            "https://relay.example.com"
        );
        assert_eq!(relay_address("").unwrap(), "");
        assert!(relay_address("http://127.0.0.1:8787").is_ok());
        for same in ["http://[0:0:0:0:0:0:0:1]:8787/", "http://[::1]:8787"] {
            assert_eq!(relay_address(same).unwrap(), "http://[::1]:8787", "{same}");
        }
        for same in [
            "http://127.1:8787",
            "http://127.0.0.1:8787/",
            "HTTP://127.0.0.1:8787",
        ] {
            assert_eq!(
                relay_address(same).unwrap(),
                "http://127.0.0.1:8787",
                "{same}"
            );
        }
        assert_eq!(
            relay_address("https://Relay.Example.com:443/").unwrap(),
            "https://relay.example.com"
        );
        for bad in [
            "http://127.0.0.1:x@169.254.169.254",
            "http://localhost:x@evil.example",
            "http://localhost.attacker.example",
            "http://127.0.0.1.attacker.example",
            "https://user:pass@example.com",
            "http://relay.example.com",
        ] {
            assert!(relay_address(bad).is_err(), "{bad}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn mainless_backend_lists_acts_and_streams_codync_events() {
        let _listening = crate::local_engine::surface_test_support::LISTENING
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let app = tauri::test::mock_app();
        let app = app.handle();
        assert!(app.get_webview_window(WINDOW).is_none());
        assert!(use_local_engine(app, "call", true));
        assert!(use_local_engine(app, "catchUp", true));
        assert!(!use_local_engine(app, "pair", true));
        assert!(!use_local_engine(app, "call", false));
        let fake = crate::local_engine::surface_test_support::FakeSurfaceHost::start();
        app.manage(PhoneLinkHost::default());
        let host = app.state::<PhoneLinkHost>();
        let mut live = host.events.subscribe();
        let mut rpc = |method: &str, params: Value| fake.call(method, params);
        let mut actions =
            |action: &str, input: Value| crate::web_access::engine_action(&mut rpc, action, input);
        let request = |kind, method: Option<&str>, body| Request {
            id: String::new(),
            kind,
            method: method.map(str::to_string),
            body,
            device: None,
        };
        let caught_up = engine_request(
            &host,
            &mut actions,
            request("catchUp", None, json!({"since":0})),
        )
        .unwrap();
        let events = caught_up.as_array().unwrap();
        assert_eq!(events[0]["type"], "hello");
        assert!(!events[0]["hostId"].as_str().unwrap().is_empty());
        assert!(events
            .iter()
            .any(|event| event["type"] == "bot" && event["bot"]["id"] == "s-s1"));
        assert!(events
            .iter()
            .any(|event| event["type"] == "entry" && event["entry"]["kind"] == "permission"));
        assert!(events
            .iter()
            .any(|event| event["type"] == "entry" && event["entry"]["data"]["decision"] == true));

        let sent = engine_request(
            &host,
            &mut actions,
            request(
                "call",
                Some("send"),
                json!({"botId":"s-s1","text":"Continue","clientNonce":"phone-1"}),
            ),
        )
        .unwrap();
        assert_eq!(sent["entry"]["data"]["text"], "Continue");
        assert_eq!(sent["entry"]["data"]["clientNonce"], "phone-1");
        fake.queue_steer();
        let queued = engine_request(
            &host,
            &mut actions,
            request(
                "call",
                Some("send"),
                json!({"botId":"s-s1","text":"Queued follow-up","clientNonce":"phone-2"}),
            ),
        )
        .unwrap();
        assert_eq!(queued["entry"]["data"]["text"], "Queued follow-up");
        assert_eq!(queued["entry"]["data"]["queued"], true);
        assert_eq!(queued["entry"]["data"]["clientNonce"], "phone-2");
        for (method, body) in [
            (
                "respondPermission",
                json!({"entryId":"s-s1/a1","optionId":"allow"}),
            ),
            (
                "respondDecision",
                json!({"entryId":"s-s1/question-8","option":"Yes"}),
            ),
            ("stop", json!({"botId":"s-s1"})),
        ] {
            engine_request(&host, &mut actions, request("call", Some(method), body))
                .unwrap_or_else(|error| panic!("{method}: {error:?}"));
        }
        let saved = fake.session("s1");
        assert_eq!(saved["status"], "idle");
        assert!(saved["session"]["pendingQuestion"].is_null());
        assert!(saved["session"]["blocks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|block| block["text"] == "Continue"));
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let mut pushed = Vec::new();
        while std::time::Instant::now() < deadline {
            match live.try_recv() {
                Ok(event) => pushed.push(event),
                Err(broadcast::error::TryRecvError::Empty)
                    if pushed.iter().any(|event: &Value| {
                        event["type"] == "entry" && event["entry"]["data"]["text"] == "Continue"
                    }) =>
                {
                    break
                }
                Err(broadcast::error::TryRecvError::Empty) => {
                    std::thread::sleep(Duration::from_millis(20))
                }
                Err(_) => break,
            }
        }
        assert!(
            pushed
                .iter()
                .any(|event| event["type"] == "entry"
                    && event["entry"]["data"]["text"] == "Continue"),
            "{pushed:?}"
        );
    }

    #[test]
    fn tailscale_first_then_the_lan_and_nothing_public() {
        let ifconfig = "lo0: flags=8049\n\tinet 127.0.0.1 netmask 0xff000000\n\
            en0: flags=8863\n\tinet 192.168.1.20 netmask 0xffffff00 broadcast 192.168.1.255\n\
            utun4: flags=8051\n\tinet 100.101.102.103 --> 100.101.102.103 netmask 0xffffffff\n\
            en5: flags=8863\n\tinet 8.8.8.8 netmask 0xffffff00\n";
        assert_eq!(
            ranked_urls(&crate::sys_info::inet_addresses_in(ifconfig)),
            vec![
                format!("http://100.101.102.103:{PORT}"),
                format!("http://192.168.1.20:{PORT}")
            ]
        );
        let ip = "2: eth0    inet 10.0.0.5/24 brd 10.0.0.255 scope global eth0\n";
        assert_eq!(
            ranked_urls(&crate::sys_info::inet_addresses_in(ip)),
            vec![format!("http://10.0.0.5:{PORT}")]
        );
    }
}
