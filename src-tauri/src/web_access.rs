//! Browser access: the running app serves a small web page so its chats can
//! be followed and answered from any browser on the user's own devices.
//!
//! The page is a thin client. Every API call is relayed to the main window,
//! which answers from the live session state, so the browser and the app
//! always show the same thing: there is only one Irgatos.
//!
//! Who may connect: loopback, and Tailscale addresses (100.64.0.0/10 and
//! fd7a:115c:a1e0::/48) while this Mac is on a tailnet itself; every request
//! needs the access token, sent as a
//! cookie set by `/?token=…` or as `Authorization: Bearer …`. Writes also
//! need an `X-Irgatos-Web` header, which a cross-site form cannot send.
//!
//! `GET /api/events` is a Server-Sent Events stream of small change notes
//! (`{"type":"session","sessionId":…}` or `{"type":"overview"}`) the main
//! window hands over with `web_access_emit`, so the page and the MCP server
//! learn of a change at once instead of polling for it.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

use crate::sys_info::tailnet_address;

pub const PORT: u16 = 47620;
const EVENT: &str = "web-access-request";
const WINDOW: &str = "main";
const CONFIG_FILE: &str = "web-access.json";
const TOKEN_FILE: &str = "web-access.token";
const COOKIE: &str = "irgatos_web";
const WRITE_HEADER: &str = "X-Irgatos-Web";
const MAX_BODY_BYTES: usize = 256 * 1024;
const MAX_IN_FLIGHT: usize = 16;
/// Open event streams, counted apart from `MAX_IN_FLIGHT`: a stream lasts as
/// long as its page, so it must never starve the calls the page makes.
const MAX_STREAMS: usize = 16;
const EVENTS_ACTION: &str = "events";
/// A comment this often, so a proxy keeps the stream open and a gone client
/// shows up as a failed write.
const KEEPALIVE: Duration = Duration::from_secs(15);
/// The longest `sessionId` a change note carries.
const MAX_EVENT_ID: usize = 256;
const REPLY_TIMEOUT: Duration = Duration::from_secs(20);
/// A new chat answers once its first turn is accepted; a chat on a connected
/// machine first waits for its pane to reach the machine and load its models.
const LAUNCH_REPLY_TIMEOUT: Duration = Duration::from_secs(60);
const RECV_POLL: Duration = Duration::from_millis(250);
/// How long a look at the Tailscale interface and CLI is reused, so neither
/// runs per request or per status poll.
const TAILSCALE_TTL: Duration = Duration::from_secs(5);
/// How long a stop waits for the listener, and a start for the port to come
/// free: tiny_http's accept thread lets go of the socket a moment after the
/// server is dropped.
const LISTENER_WAIT: Duration = Duration::from_secs(2);
/// The page is the app's own `web.html` build, served from its bundled assets.
const PAGE: &str = "web.html";
/// Files the page loads besides its hashed `/assets/…` bundles; `sw.js` is
/// the service worker that shows Web Push banners.
const PUBLIC_FILES: [&str; 5] = [
    "/web.webmanifest",
    "/irgat.png",
    "/apple-touch-icon.png",
    "/sw.js",
    // The microphone worklet of a Live call.
    "/live-voice-capture.js",
];
const PAGE_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' wss://generativelanguage.googleapis.com; manifest-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

/// Reads relayed with GET; everything else changes state and needs POST.
const READ_ACTIONS: [&str; 26] = [
    "overview",
    "session",
    "projects",
    "ideas",
    "services",
    "irgats",
    "pushKey",
    "mail",
    "mailThread",
    "search",
    "inbox",
    "inboxItem",
    "usage",
    "agents",
    "automations",
    "automationRuns",
    "irgat",
    "irgatOptions",
    "voice",
    // A chat's model and access pickers, its images and saved history.
    "image",
    "history",
    "models",
    "branches",
    "worktrees",
    // The desktop's Goals: each request with its progress and result.
    "goals",
    // Per-chat Auto Review & Code Pipeline status and settings.
    "autoReview",
];
const WRITE_ACTIONS: [&str; 43] = [
    "upload",
    "send",
    "approval",
    "answer",
    "stop",
    "renameChat",
    "forkChat",
    "deleteChat",
    "removeWorktree",
    "newChat",
    "irgatOpen",
    "irgatNewChat",
    "ideaAdd",
    "ideaUpdate",
    "ideaMove",
    "ideaDelete",
    "pushSubscribe",
    "pushUnsubscribe",
    "mailMarkRead",
    "automationRun",
    "automationEnabled",
    "irgatCreate",
    "irgatUpdate",
    "irgatSoul",
    "irgatForget",
    "irgatHabit",
    "irgatTask",
    "voiceReply",
    "voiceAudio",
    "nextPrompt",
    "dictateStart",
    "dictateChunk",
    "dictateFinish",
    "inboxStart",
    "setModel",
    "setEffort",
    "setMode",
    "secretApproval",
    // A Live voice call the phone runs with a one-use Gemini token.
    "live",
    "goalDone",
    "goalResume",
    "reviewMark",
    "setAutoReview",
];

/// Feed, Notes, Board and Artifacts, as the desktop rail shows them.
const WORKSPACE_READ_ACTIONS: [&str; 7] = [
    "feed",
    "feedTrending",
    "notes",
    "note",
    "board",
    "artifacts",
    "artifact",
];
const WORKSPACE_WRITE_ACTIONS: [&str; 13] = [
    "feedMark",
    "feedMarkAll",
    "feedInterest",
    "feedInterestDelete",
    "feedCollect",
    "noteSave",
    "noteDelete",
    "noteChat",
    "boardAdd",
    "boardUpdate",
    "boardMove",
    "boardDelete",
    "boardOpenChat",
];
/// An HTML artifact's own page, which the page shows in a sandboxed frame.
const ARTIFACT_FRAME: &str = "artifactFrame";
/// The artifact runs with the desktop viewer's limits, and only this page
/// may frame it.
const ARTIFACT_FRAME_CSP: &str = "sandbox allow-scripts; default-src 'none'; \
    script-src 'unsafe-inline' https:; style-src 'unsafe-inline' https:; \
    img-src data: blob: https:; font-src data: https:; media-src data: blob: https:; \
    worker-src blob:; connect-src 'none'; frame-src 'none'; form-action 'none'; \
    base-uri 'none'; frame-ancestors 'self'";

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    enabled: bool,
}

struct Running {
    stop: Arc<AtomicBool>,
    /// Disconnects once the listener has dropped its server.
    stopped: mpsc::Receiver<()>,
    listener: Option<JoinHandle<()>>,
    /// Event streams still open.
    streams: Arc<AtomicUsize>,
}

impl Running {
    /// Stops the listener and waits for it to drop its server, and for the
    /// event streams to see `stop` and close, at most `LISTENER_WAIT`, so a
    /// client stalling a reply cannot hold up the lifecycle lock.
    fn stop(mut self) {
        let deadline = Instant::now() + LISTENER_WAIT;
        self.stop.store(true, Ordering::SeqCst);
        if self.stopped.recv_timeout(LISTENER_WAIT) == Err(mpsc::RecvTimeoutError::Disconnected) {
            if let Some(listener) = self.listener.take() {
                let _ = listener.join();
            }
        }
        while self.streams.load(Ordering::SeqCst) > 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

/// One of `max` slots of a pool, given back when dropped, even if serving
/// the request panics.
struct Slot(Arc<AtomicUsize>);

impl Slot {
    fn take(pool: &Arc<AtomicUsize>, max: usize) -> Option<Self> {
        if pool.fetch_add(1, Ordering::SeqCst) >= max {
            pool.fetch_sub(1, Ordering::SeqCst);
            return None;
        }
        Some(Self(Arc::clone(pool)))
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

#[derive(Default)]
struct NativeUpload {
    data: String,
    mime_type: String,
}

#[derive(Default)]
struct Inner {
    token: String,
    running: Option<Running>,
    error: Option<String>,
    pending: HashMap<String, mpsc::Sender<Value>>,
    native_uploads: HashMap<String, NativeUpload>,
    native_attachments: HashMap<String, Value>,
}

/// What changed, as the main window tells it: a chat, or the lists.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum WebEventKind {
    Session,
    Overview,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebEvent {
    #[serde(rename = "type")]
    kind: WebEventKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
}

impl WebEvent {
    fn valid(&self) -> bool {
        match (&self.kind, &self.session_id) {
            (WebEventKind::Session, Some(id)) => !id.is_empty() && id.len() <= MAX_EVENT_ID,
            (WebEventKind::Session, None) => false,
            (WebEventKind::Overview, id) => id.as_ref().is_none_or(|id| id.len() <= MAX_EVENT_ID),
        }
    }
}

/// The open event streams, each fed by its own channel.
#[derive(Default)]
struct Events {
    clients: Mutex<Vec<(u64, mpsc::Sender<Arc<str>>)>>,
    next: AtomicUsize,
}

/// One stream's place among the clients, given up when it closes.
struct Subscription<'a> {
    events: &'a Events,
    id: u64,
    rx: mpsc::Receiver<Arc<str>>,
}

impl Drop for Subscription<'_> {
    fn drop(&mut self) {
        self.events.lock().retain(|(id, _)| *id != self.id);
    }
}

impl Events {
    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<(u64, mpsc::Sender<Arc<str>>)>> {
        self.clients.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn subscribe(&self) -> Subscription<'_> {
        let id = self.next.fetch_add(1, Ordering::SeqCst) as u64;
        let (tx, rx) = mpsc::channel();
        self.lock().push((id, tx));
        Subscription {
            events: self,
            id,
            rx,
        }
    }

    fn listening(&self) -> bool {
        !self.lock().is_empty()
    }

    /// Sends `message` to every stream; false, and nothing done, when none is open.
    fn broadcast(&self, message: &str) -> bool {
        let mut clients = self.lock();
        if clients.is_empty() {
            return false;
        }
        let message: Arc<str> = message.into();
        clients.retain(|(_, tx)| tx.send(Arc::clone(&message)).is_ok());
        !clients.is_empty()
    }

    /// Ends every stream, e.g. once the token they signed in with is gone.
    fn close_all(&self) {
        self.lock().clear();
    }
}

#[derive(Default)]
pub struct WebAccess {
    inner: Arc<Mutex<Inner>>,
    /// Held across a whole start or stop, so two toggles cannot interleave.
    lifecycle: Mutex<()>,
    events: Arc<Events>,
}

impl WebAccess {
    /// Brings the server to the state `enabled` reads, checked once this
    /// transition holds the lifecycle lock. Transitions run one at a time,
    /// and a stop waits for the listener to let go of the port.
    fn transition(
        &self,
        enabled: impl FnOnce() -> bool,
        start: impl FnOnce() -> Result<Running, String>,
    ) {
        let _transition = self.lifecycle.lock().unwrap_or_else(|e| e.into_inner());
        let enabled = enabled();
        let Ok(mut state) = self.inner.lock() else {
            return;
        };
        if !enabled {
            let running = state.running.take();
            state.error = None;
            drop(state);
            if let Some(running) = running {
                running.stop();
            }
            return;
        }
        if state.running.is_some() {
            return;
        }
        drop(state);
        let started = start();
        if let Ok(mut state) = self.inner.lock() {
            match started {
                Ok(running) => {
                    state.running = Some(running);
                    state.error = None;
                }
                Err(error) => state.error = Some(error),
            }
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebAccessStatus {
    enabled: bool,
    running: bool,
    port: u16,
    token: String,
    error: Option<String>,
    /// Addresses to open, the Tailscale one first when this Mac has one.
    urls: Vec<String>,
    tailscale: bool,
}

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

fn new_token() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

fn read_config(dir: &Path) -> Config {
    crate::state_file::read_json_or_recover::<Config>(&dir.join(CONFIG_FILE))
        .ok()
        .and_then(|(config, _)| config)
        .unwrap_or_default()
}

fn load_token(dir: &Path) -> Result<String, String> {
    let path = dir.join(TOKEN_FILE);
    if let Ok(token) = std::fs::read_to_string(&path) {
        let token = token.trim().to_string();
        if valid_token(&token) {
            return Ok(token);
        }
    }
    let token = new_token();
    crate::voice::store_secret(&path, &token)?;
    Ok(token)
}

fn valid_token(token: &str) -> bool {
    (32..=128).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// Loopback always; an address Tailscale hands out to tailnet devices only
/// while this Mac is on a tailnet (`tailnet`). Without Tailscale, the same
/// range is carrier-grade NAT, shared with strangers.
fn allowed_peer(ip: IpAddr, tailnet: bool) -> bool {
    ip.to_canonical().is_loopback() || (tailnet && tailnet_address(ip))
}

/// Constant-time comparison, so response timing says nothing about the token.
fn same_token(given: &str, token: &str) -> bool {
    given.len() == token.len()
        && given
            .bytes()
            .zip(token.bytes())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0
}

fn header<'a>(request: &'a tiny_http::Request, name: &str) -> Option<&'a str> {
    request
        .headers()
        .iter()
        .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str())
}

fn cookie_token(cookies: &str) -> Option<&str> {
    cookies.split(';').find_map(|pair| {
        let (name, value) = pair.trim().split_once('=')?;
        (name == COOKIE).then_some(value)
    })
}

fn presented_token(request: &tiny_http::Request) -> Option<String> {
    if let Some(bearer) = header(request, "Authorization").and_then(|v| v.strip_prefix("Bearer ")) {
        return Some(bearer.trim().to_string());
    }
    header(request, "Cookie")
        .and_then(cookie_token)
        .map(str::to_string)
}

fn query_param(url: &str, name: &str) -> Option<String> {
    let query = url.split_once('?')?.1;
    url::form_urlencoded::parse(query.as_bytes())
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.into_owned())
}

fn query_object(url: &str) -> Value {
    let mut object = serde_json::Map::new();
    if let Some((_, query)) = url.split_once('?') {
        for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
            if key != "token" {
                object.insert(key.into_owned(), Value::String(value.into_owned()));
            }
        }
    }
    Value::Object(object)
}

/// How one request should be answered, decided before anything is relayed.
#[derive(Debug, PartialEq)]
enum Route {
    Page,
    /// A bundled file the page needs: public, like the page itself.
    Static(String),
    /// `/?token=…` with the right token: set the cookie and drop the token from the URL.
    Login,
    Api {
        action: String,
        write: bool,
    },
    /// The change stream, served here rather than relayed.
    Events,
    Reject(u16, &'static str),
}

/// A request for the change stream, told apart before a slot is taken so
/// streams draw on their own pool.
fn is_event_stream(method: &str, url: &str) -> bool {
    method.eq_ignore_ascii_case("GET")
        && url.split('?').next() == Some(&format!("/api/{EVENTS_ACTION}")[..])
}

/// Hashed Vite bundles and the few public files; nothing else of the app.
fn static_path(path: &str) -> bool {
    if PUBLIC_FILES.contains(&path) {
        return true;
    }
    path.strip_prefix("/assets/").is_some_and(|name| {
        !name.is_empty()
            && !name.starts_with('.')
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    })
}

fn route(
    method: &str,
    url: &str,
    peer: Option<IpAddr>,
    token: &str,
    presented: Option<&str>,
    write_header: bool,
) -> Route {
    if !peer.is_some_and(|ip| allowed_peer(ip, true)) {
        return Route::Reject(403, "Only this Mac and your Tailscale devices can connect.");
    }
    let path = url.split('?').next().unwrap_or_default();
    let get = method.eq_ignore_ascii_case("GET");
    if path == "/" && get {
        // A wrong token still gets the page, which then asks for it again.
        if query_param(url, "token").is_some_and(|given| same_token(&given, token)) {
            return Route::Login;
        }
        return Route::Page;
    }
    if get && static_path(path) {
        return Route::Static(path.to_string());
    }
    let Some(action) = path.strip_prefix("/api/") else {
        return Route::Reject(404, "Not found");
    };
    if !presented.is_some_and(|given| same_token(given, token)) {
        return Route::Reject(401, "Sign in with the access token from Irgatos Settings.");
    }
    if action == EVENTS_ACTION {
        return if get {
            Route::Events
        } else {
            Route::Reject(405, "Use GET")
        };
    }
    if READ_ACTIONS.contains(&action)
        || WORKSPACE_READ_ACTIONS.contains(&action)
        || action == ARTIFACT_FRAME
    {
        return if get {
            Route::Api {
                action: action.into(),
                write: false,
            }
        } else {
            Route::Reject(405, "Use GET")
        };
    }
    if WRITE_ACTIONS.contains(&action) || WORKSPACE_WRITE_ACTIONS.contains(&action) {
        if !method.eq_ignore_ascii_case("POST") {
            return Route::Reject(405, "Use POST");
        }
        if !write_header {
            return Route::Reject(403, "Missing X-Irgatos-Web header");
        }
        return Route::Api {
            action: action.into(),
            write: true,
        };
    }
    Route::Reject(404, "Not found")
}

fn respond(request: tiny_http::Request, status: u16, content_type: &str, body: String) {
    respond_bytes(request, status, content_type, body.into_bytes(), &[]);
}

fn respond_bytes(
    request: tiny_http::Request,
    status: u16,
    content_type: &str,
    body: Vec<u8>,
    extra: &[(&str, &str)],
) {
    let mut response = tiny_http::Response::from_data(body).with_status_code(status);
    // `extra` replaces a default of the same name, e.g. a longer cache.
    let defaults = [
        ("Content-Type", content_type),
        ("Cache-Control", "no-store"),
        ("X-Content-Type-Options", "nosniff"),
        ("X-Frame-Options", "DENY"),
        ("Referrer-Policy", "no-referrer"),
    ];
    for (name, value) in defaults
        .into_iter()
        .filter(|(name, _)| !extra.iter().any(|(given, _)| given == name))
        .chain(extra.iter().copied())
    {
        if let Ok(header) = tiny_http::Header::from_bytes(name.as_bytes(), value.as_bytes()) {
            response = response.with_header(header);
        }
    }
    let _ = request.respond(response);
}

fn respond_json(request: tiny_http::Request, status: u16, body: Value) {
    respond(
        request,
        status,
        "application/json; charset=utf-8",
        body.to_string(),
    );
}

fn login(request: tiny_http::Request, token: &str) {
    let mut response = tiny_http::Response::empty(302);
    let cookie = format!("{COOKIE}={token}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict");
    for (name, value) in [
        ("Set-Cookie", cookie.as_str()),
        ("Location", "/"),
        ("Cache-Control", "no-store"),
        ("Referrer-Policy", "no-referrer"),
    ] {
        if let Ok(header) = tiny_http::Header::from_bytes(name.as_bytes(), value.as_bytes()) {
            response = response.with_header(header);
        }
    }
    let _ = request.respond(response);
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RelayEvent {
    id: String,
    action: String,
    input: Value,
}

fn reply_timeout(action: &str) -> Duration {
    if action == "newChat" {
        LAUNCH_REPLY_TIMEOUT
    } else {
        REPLY_TIMEOUT
    }
}

const ENGINE_ACTIONS: [&str; 17] = [
    "overview",
    "session",
    "projects",
    "models",
    "send",
    "approval",
    "answer",
    "stop",
    "setModel",
    "setEffort",
    "setMode",
    "renameChat",
    "forkChat",
    "deleteChat",
    "newChat",
    "worktrees",
    "removeWorktree",
];
const ENGINE_PROVIDERS: [&str; 3] = ["claude", "antigravity", "vibe"];
const EFFORT_SETTINGS: [&str; 5] = [
    "effort",
    "reasoning",
    "reasoningEffort",
    "thinking",
    "variant",
];

pub(crate) trait EngineRpc {
    fn call(&mut self, method: &str, params: Value) -> Result<Value, String>;

    fn free_chat_dir(&mut self) -> Result<String, String> {
        Err("Choose one of your projects.".into())
    }

    fn attachments(&mut self, input: &Value) -> Result<Vec<Value>, String> {
        if input
            .get("files")
            .and_then(Value::as_array)
            .is_some_and(|files| !files.is_empty())
        {
            Err("Attachments need the Irgatos window on this Mac.".into())
        } else {
            Ok(Vec::new())
        }
    }
}

impl<F> EngineRpc for F
where
    F: FnMut(&str, Value) -> Result<Value, String>,
{
    fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self(method, params)
    }
}

pub(crate) fn store_native_attachment(app: &AppHandle, attachment: Value) {
    let Some(id) = attachment
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_string)
    else {
        return;
    };
    if let Some(host) = app.try_state::<WebAccess>() {
        if let Ok(mut state) = host.inner.lock() {
            state.native_attachments.insert(id, attachment);
        }
    }
}

struct LocalEngineRpc<'a> {
    app: &'a AppHandle,
}

impl EngineRpc for LocalEngineRpc<'_> {
    fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        crate::local_engine::surface_request(self.app, method, params)
    }

    fn free_chat_dir(&mut self) -> Result<String, String> {
        crate::local_engine::free_chat_dir(self.app)
    }

    fn attachments(&mut self, input: &Value) -> Result<Vec<Value>, String> {
        let host = self.app.state::<WebAccess>();
        let state = host
            .inner
            .lock()
            .map_err(|_| "Browser access unavailable")?;
        input
            .get("files")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(|id| {
                let id = id.as_str().ok_or("Invalid attachment")?;
                state
                    .native_attachments
                    .get(id)
                    .cloned()
                    .ok_or_else(|| "A file is missing. Attach it again.".into())
            })
            .collect()
    }
}

fn text(input: &Value, key: &str) -> Result<String, String> {
    input
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| format!("Missing {key}"))
}

fn session_id(input: &Value) -> Result<String, String> {
    input
        .get("sessionId")
        .or_else(|| input.get("id"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| "Missing sessionId".into())
}

fn command(engine: &mut dyn EngineRpc, value: Value) -> Result<Value, String> {
    engine.call("commands.dispatch", value)
}

fn session_snapshot(engine: &mut dyn EngineRpc, session_id: &str) -> Result<Value, String> {
    let sync = engine.call("sessions.sync", json!({"sessionId": session_id}))?;
    match sync.get("kind").and_then(Value::as_str) {
        Some("snapshot") => sync
            .get("value")
            .cloned()
            .ok_or_else(|| "Invalid session snapshot".into()),
        Some("chunked") => {
            let transfer = text(&sync, "transfer")?;
            let mut raw = String::new();
            loop {
                let offset = raw.encode_utf16().count();
                let chunk = engine.call(
                    "sessions.syncChunk",
                    json!({"sessionId": session_id, "transfer": transfer, "offset": offset}),
                )?;
                let data = chunk
                    .get("data")
                    .and_then(Value::as_str)
                    .ok_or("Invalid session transfer")?;
                if data.is_empty() {
                    return Err("Invalid session transfer".into());
                }
                raw.push_str(data);
                let done = sync
                    .get("length")
                    .and_then(Value::as_u64)
                    .is_some_and(|length| raw.encode_utf16().count() as u64 >= length);
                if done {
                    break;
                }
            }
            let parsed: Value =
                serde_json::from_str(&raw).map_err(|_| "Invalid session transfer".to_string())?;
            parsed
                .get("value")
                .cloned()
                .ok_or_else(|| "Invalid session snapshot".into())
        }
        _ => Err("Invalid session snapshot".into()),
    }
}

pub(crate) fn local_session_snapshot(app: &AppHandle, session_id: &str) -> Result<Value, String> {
    session_snapshot(&mut LocalEngineRpc { app }, session_id)
}

fn projects(engine: &mut dyn EngineRpc) -> Result<Vec<Value>, String> {
    engine
        .call("projects.list", json!({}))?
        .as_array()
        .cloned()
        .ok_or_else(|| "Invalid project list".into())
}

fn project_name(path: &str) -> String {
    path.rsplit('/')
        .find(|part| !part.is_empty())
        .unwrap_or("Chat")
        .into()
}

fn provider_title(provider: &str) -> &str {
    match provider {
        "claude" => "Claude Code",
        "antigravity" => "Antigravity",
        "vibe" => "Mistral Vibe",
        _ => provider,
    }
}

fn effort_setting(model: &Value) -> Option<Value> {
    model
        .get("settings")?
        .as_array()?
        .iter()
        .find(|setting| {
            setting.get("kind").and_then(Value::as_str) == Some("select")
                && setting
                    .get("id")
                    .and_then(Value::as_str)
                    .is_some_and(|id| EFFORT_SETTINGS.contains(&id))
        })
        .cloned()
}

fn model_view(model: &Value) -> Value {
    let mut view = json!({
        "id": model.get("id").and_then(Value::as_str).unwrap_or_default(),
        "name": model.get("name").and_then(Value::as_str).unwrap_or_default(),
    });
    if let Some(setting) = effort_setting(model) {
        let options = setting
            .get("options")
            .and_then(Value::as_array)
            .map(|options| {
                options
                    .iter()
                    .filter_map(|option| option.get("value").and_then(Value::as_str))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        view["effort"] = json!({
            "default": setting.get("value").and_then(Value::as_str).unwrap_or_default(),
            "options": options,
        });
    }
    view
}

fn catalog(engine: &mut dyn EngineRpc, project_id: Option<&str>) -> Result<Value, String> {
    let params = project_id.map_or(json!({}), |project_id| json!({"projectId": project_id}));
    engine.call("models.list", params)
}

fn catalog_models(catalog: &Value) -> Vec<Value> {
    ENGINE_PROVIDERS
        .iter()
        .filter_map(|provider| {
            let models = catalog.get("models")?.get(provider)?.as_array()?;
            Some(json!({
                "harness": provider,
                "title": provider_title(provider),
                "models": models.iter().map(model_view).collect::<Vec<_>>(),
            }))
        })
        .collect()
}

fn requests(session: &Value) -> Vec<Value> {
    let mut requests = Vec::new();
    for block in session
        .pointer("/session/blocks")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(approval) = block.get("approval") else {
            continue;
        };
        if approval.get("decided").is_some() {
            continue;
        }
        let tool = block.get("tool");
        let label = tool
            .and_then(|tool| {
                tool.get("title")
                    .or_else(|| tool.get("intent"))
                    .or_else(|| tool.get("detail"))
                    .or_else(|| tool.get("kind"))
            })
            .and_then(Value::as_str)
            .or_else(|| block.get("text").and_then(Value::as_str))
            .unwrap_or("Approval");
        let mut request = json!({
            "kind": "approval",
            "requestId": approval.get("requestId").cloned().unwrap_or(Value::Null),
            "label": label,
        });
        if let Some(detail) = tool
            .and_then(|tool| tool.get("detail"))
            .and_then(Value::as_str)
            .filter(|detail| *detail != label)
        {
            request["detail"] = json!(detail);
        }
        if let Some(at) = approval.get("askedAt") {
            request["at"] = at.clone();
        }
        requests.push(request);
    }
    if let Some(prompt) = session
        .pointer("/session/pendingQuestion")
        .filter(|prompt| !prompt.is_null())
    {
        requests.push(json!({
            "kind": "question",
            "requestId": prompt.get("requestId").cloned().unwrap_or(Value::Null),
            "prompt": prompt,
        }));
    }
    requests
}

fn web_block(block: &Value) -> Value {
    let role = block
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or("system");
    let mut view = json!({
        "id": block.get("id").cloned().unwrap_or(Value::Null),
        "role": role,
        "text": if role == "tool" { "" } else { block.get("text").and_then(Value::as_str).unwrap_or("") },
    });
    for key in ["streaming", "approval", "durationMs"] {
        if let Some(value) = block.get(key) {
            view[key] = value.clone();
        }
    }
    if let Some(at) = block.get("sentAt").or_else(|| block.get("startedAt")) {
        view["at"] = at.clone();
    }
    if let Some(tool) = block.get("tool") {
        let label = tool
            .get("title")
            .or_else(|| tool.get("intent"))
            .or_else(|| tool.get("kind"))
            .and_then(Value::as_str)
            .unwrap_or("Tool");
        let mut out = json!({"label": label});
        for key in ["status", "kind", "detail"] {
            if let Some(value) = tool.get(key) {
                out[key] = value.clone();
            }
        }
        if let Some(output) = tool.pointer("/preview/output") {
            out["output"] = output.clone();
        }
        view["tool"] = out;
    }
    if let Some(files) = block.get("attachments").and_then(Value::as_array) {
        let names: Vec<_> = files
            .iter()
            .filter_map(|file| file.get("name").and_then(Value::as_str))
            .collect();
        if !names.is_empty() {
            view["files"] = json!(names);
        }
    }
    view
}

fn session_view(snapshot: &Value, limit: usize) -> Value {
    let session = snapshot
        .get("session")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let blocks = session
        .get("blocks")
        .and_then(Value::as_array)
        .map(|blocks| {
            blocks
                .iter()
                .filter(|block| {
                    block.get("internal") != Some(&Value::Bool(true))
                        && block.get("draft") != Some(&Value::Bool(true))
                        && block.get("irgatSessionCompletion").is_none()
                })
                .cloned()
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let omitted = blocks.len().saturating_sub(limit);
    let requests = requests(snapshot);
    let busy = session.get("busy").and_then(Value::as_bool) == Some(true)
        || snapshot.get("status").and_then(Value::as_str) == Some("running");
    let cwd = session
        .get("worktreeCwd")
        .or_else(|| session.get("cwd"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    let mut activity = None;
    if busy {
        activity = blocks.iter().rev().find_map(|block| {
            if block.get("streaming").and_then(Value::as_bool) == Some(true) {
                return Some("Writing a reply".to_string());
            }
            (block.get("role").and_then(Value::as_str) == Some("tool"))
                .then(|| "Working".to_string())
        });
    }
    let mut view = json!({
        "id": session.get("id").cloned().unwrap_or(Value::Null),
        "title": session.get("title").and_then(Value::as_str).unwrap_or("New session"),
        "harness": session.get("harness").and_then(Value::as_str).unwrap_or("claude"),
        "model": session.get("model").and_then(Value::as_str).unwrap_or_default(),
        "modelId": session.get("model").and_then(Value::as_str).unwrap_or_default(),
        "cwd": session.get("cwd").and_then(Value::as_str).unwrap_or_default(),
        "projectLabel": session.get("cwd").and_then(Value::as_str).map(project_name).unwrap_or_else(|| "Chat".into()),
        "busy": busy,
        "requests": requests,
        "omitted": omitted,
        "blocks": blocks.iter().skip(omitted).map(web_block).collect::<Vec<_>>(),
        "deletable": true,
        "runtimeMode": session.get("runtimeMode").and_then(Value::as_str).unwrap_or("supervised"),
    });
    if let Some(branch) = session.get("branch") {
        view["branch"] = branch.clone();
    }
    if let Some(activity) = activity {
        view["activity"] = json!(activity);
    }
    if cwd
        != session
            .get("cwd")
            .and_then(Value::as_str)
            .unwrap_or_default()
    {
        view["worktreeCwd"] = json!(cwd);
    }
    view
}

fn fleet_entry(snapshot: &Value) -> Option<Value> {
    let session = snapshot.get("session")?;
    let view = session_view(snapshot, 80);
    let listed = view["busy"].as_bool().unwrap_or(false)
        || !view["requests"].as_array().is_none_or(Vec::is_empty)
        || session
            .get("blocks")
            .and_then(Value::as_array)
            .is_some_and(|blocks| {
                blocks.iter().any(|block| {
                    block.get("role").and_then(Value::as_str) == Some("user")
                        && block.get("draft") != Some(&Value::Bool(true))
                })
            });
    if !listed {
        return None;
    }
    let bucket = if !view["requests"].as_array().is_none_or(Vec::is_empty) {
        "needsYou"
    } else if view["busy"].as_bool().unwrap_or(false) {
        "running"
    } else if snapshot.get("status").and_then(Value::as_str) == Some("interrupted") {
        "interrupted"
    } else {
        "idle"
    };
    let mut entry = json!({
        "sessionId": view["id"],
        "bucket": bucket,
        "title": view["title"],
        "harness": view["harness"],
        "project": view["cwd"],
        "projectLabel": view["projectLabel"],
        "worktree": view["worktreeCwd"].is_string(),
        "workCwd": view["worktreeCwd"].as_str().or_else(|| view["cwd"].as_str()).unwrap_or_default(),
        "requests": view["requests"],
        "editedPaths": [],
        "artifacts": 0,
        "unseen": false,
        "turnAt": view["blocks"].as_array().and_then(|blocks| blocks.last()).and_then(|block| block.get("at")).cloned().unwrap_or(json!(0)),
        "at": snapshot.get("updatedAt").cloned().unwrap_or(json!(0)),
    });
    for key in ["branch", "activity"] {
        if let Some(value) = view.get(key) {
            entry[key] = value.clone();
        }
    }
    Some(entry)
}

fn all_sessions(engine: &mut dyn EngineRpc) -> Result<Vec<Value>, String> {
    let mut snapshots = Vec::new();
    for project in projects(engine)? {
        let project_id = project
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let listed = engine.call("sessions.list", json!({"projectId": project_id}))?;
        for summary in listed.as_array().into_iter().flatten() {
            if let Some(id) = summary.get("id").and_then(Value::as_str) {
                // A chat deleted between the list and its read is already gone
                // from the next Fleet snapshot, not a reason to fail the Fleet.
                if let Ok(snapshot) = session_snapshot(engine, id) {
                    snapshots.push(snapshot);
                }
            }
        }
    }
    Ok(snapshots)
}

fn engine_overview(engine: &mut dyn EngineRpc) -> Result<Value, String> {
    let mut overview = json!({
        "needsYou": [], "running": [], "review": [], "interrupted": [], "idle": [],
        "appearance": {"preference":"system","hue":220,"saturation":0.5,"darkLightness":0.5,"accent":null},
        "owner": "",
        "at": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64,
    });
    for snapshot in all_sessions(engine)? {
        let Some(entry) = fleet_entry(&snapshot) else {
            continue;
        };
        let bucket = entry["bucket"].as_str().unwrap_or("idle").to_string();
        overview[bucket].as_array_mut().unwrap().push(entry);
    }
    for bucket in ["needsYou", "running", "interrupted", "idle"] {
        overview[bucket]
            .as_array_mut()
            .unwrap()
            .sort_by_key(|entry| std::cmp::Reverse(entry["at"].as_u64().unwrap_or_default()));
    }
    Ok(overview)
}

fn current_model<'a>(catalog: &'a Value, harness: &str, model: &str) -> Option<&'a Value> {
    catalog
        .get("models")?
        .get(harness)?
        .as_array()?
        .iter()
        .find(|entry| entry.get("id").and_then(Value::as_str) == Some(model))
}

fn configure_session(engine: &mut dyn EngineRpc, snapshot: &Value) -> Result<Value, String> {
    let session = snapshot.get("session").ok_or("Invalid session")?;
    command(
        engine,
        json!({
            "type": "configure",
            "commandId": uuid::Uuid::new_v4().to_string(),
            "sessionId": session.get("id"),
            "model": session.get("model").and_then(Value::as_str).unwrap_or_default(),
            "modelSettings": session.get("modelSettings").cloned().unwrap_or(json!({})),
            "runtimeMode": session.get("runtimeMode").and_then(Value::as_str).unwrap_or("supervised"),
        }),
    )
}

pub(crate) fn engine_action(
    engine: &mut dyn EngineRpc,
    action: &str,
    input: Value,
) -> Result<Value, String> {
    match action {
        "overview" => engine_overview(engine),
        "session" => {
            let id = session_id(&input)?;
            let limit = input
                .get("limit")
                .and_then(|limit| {
                    limit
                        .as_u64()
                        .or_else(|| limit.as_str()?.parse::<u64>().ok())
                })
                .filter(|&limit| limit > 0)
                .map(|limit| limit.min(2_000) as usize)
                .unwrap_or(80);
            Ok(session_view(&session_snapshot(engine, &id)?, limit))
        }
        "models" => {
            let catalog = catalog(engine, None)?;
            Ok(json!({"harnesses": catalog_models(&catalog)}))
        }
        "projects" => {
            let catalog = catalog(engine, None)?;
            let harnesses = catalog_models(&catalog);
            let choice = |harness: &Value| {
                json!({
                    "harness": harness["harness"],
                    "title": harness["title"],
                    "model": harness["models"].as_array().and_then(|models| models.first()).and_then(|model| model["id"].as_str()).unwrap_or_default(),
                    "modelName": harness["models"].as_array().and_then(|models| models.first()).and_then(|model| model["name"].as_str()).unwrap_or_default(),
                })
            };
            let first = harnesses.first().map(choice).unwrap_or(
                json!({"harness":"claude","title":"Claude Code","model":"","modelName":""}),
            );
            let mut rows = vec![json!({"path":"","label":"Chat","choice":first})];
            for project in projects(engine)?.into_iter().take(200) {
                rows.push(json!({
                    "path": project.get("cwd").and_then(Value::as_str).unwrap_or_default(),
                    "label": project.get("name").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| project_name(project.get("cwd").and_then(Value::as_str).unwrap_or_default())),
                    "choice": first,
                }));
            }
            Ok(
                json!({"projects":rows,"mode":"supervised","harnesses":harnesses.iter().map(choice).collect::<Vec<_>>()}),
            )
        }
        "newChat" => {
            let prompt = input
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim();
            let attachments = engine.attachments(&input)?;
            if prompt.is_empty() && attachments.is_empty() {
                return Err("Write what the chat should do.".into());
            }
            let cwd = input.get("cwd").and_then(Value::as_str).unwrap_or_default();
            let listed = projects(engine)?;
            let project = if cwd.is_empty() {
                let free = engine.free_chat_dir()?;
                match listed
                    .iter()
                    .find(|project| project.get("cwd").and_then(Value::as_str) == Some(&free))
                {
                    Some(project) => project.clone(),
                    None => engine.call("projects.open", json!({"cwd":free}))?,
                }
            } else {
                listed
                    .iter()
                    .find(|project| project.get("cwd").and_then(Value::as_str) == Some(cwd))
                    .cloned()
                    .ok_or("Pick one of your projects.")?
            };
            let project_id = project
                .get("id")
                .and_then(Value::as_str)
                .ok_or("Invalid project")?;
            let catalog = catalog(engine, Some(project_id))?;
            let harnesses = catalog_models(&catalog);
            let asked = input
                .get("harness")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let selected = if asked.is_empty() {
                harnesses.first()
            } else {
                harnesses
                    .iter()
                    .find(|entry| entry["harness"].as_str() == Some(asked))
            }
            .ok_or("That provider is not available on your Mac.")?;
            let model = input
                .get("model")
                .and_then(Value::as_str)
                .filter(|model| !model.is_empty())
                .map(str::to_string)
                .or_else(|| {
                    selected["models"]
                        .as_array()
                        .and_then(|models| models.first())
                        .and_then(|model| model["id"].as_str())
                        .map(str::to_string)
                })
                .ok_or("No model is available for this provider.")?;
            if selected["models"]
                .as_array()
                .is_some_and(|models| !models.is_empty())
                && !selected["models"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|entry| entry["id"].as_str() == Some(&model))
            {
                return Err("That model is not available on your Mac.".into());
            }
            let mode = input
                .get("mode")
                .and_then(Value::as_str)
                .unwrap_or("supervised");
            let harness = selected["harness"].as_str().unwrap_or_default();
            let mut model_settings = json!({});
            if let Some(effort) = input
                .get("effort")
                .and_then(Value::as_str)
                .filter(|effort| !effort.is_empty())
            {
                let setting = current_model(&catalog, harness, &model)
                    .and_then(effort_setting)
                    .ok_or("This model has no effort levels to choose from.")?;
                let id = setting
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let valid = setting
                    .get("options")
                    .and_then(Value::as_array)
                    .is_some_and(|options| {
                        options.iter().any(|option| {
                            option.get("value").and_then(Value::as_str) == Some(effort)
                        })
                    });
                if !valid {
                    return Err("This model has no such effort level.".into());
                }
                model_settings[id] = json!(effort);
            }
            let project_cwd = project
                .get("cwd")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let mut execution_cwd = project_cwd.to_string();
            let mut worktree_cwd = None;
            let mut auto_branch = None;
            let workspace = input
                .get("worktree")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if !workspace.is_empty() && workspace != "current" {
                let branches = engine.call(
                    "git.branches",
                    json!({"projectId":project_id,"cwd":project_cwd}),
                )?;
                let current = branches
                    .get("current")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let base = match workspace {
                    "auto" => current,
                    "HEAD" => "HEAD",
                    named => named,
                };
                // Automatic isolation is a no-op for a non-git project. Every
                // explicit worktree request still goes through host validation.
                if workspace != "auto" || !base.is_empty() {
                    let branch =
                        format!("irgat/{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
                    let tree = engine.call(
                        "git.worktreeCreate",
                        json!({"projectId":project_id,"cwd":project_cwd,"branch":branch,"base":base,"existing":false}),
                    )?;
                    execution_cwd = tree
                        .get("path")
                        .and_then(Value::as_str)
                        .ok_or("Invalid worktree")?
                        .to_string();
                    worktree_cwd = Some(execution_cwd.clone());
                    auto_branch = tree.get("branch").cloned();
                }
            }
            let mut create = json!({
                "type":"create","commandId":uuid::Uuid::new_v4().to_string(),"projectId":project_id,
                "harness":selected["harness"],"model":model,"modelSettings":model_settings,"runtimeMode":mode,
            });
            if let Some(cwd) = worktree_cwd {
                create["worktreeCwd"] = json!(cwd);
            }
            if let Some(branch) = auto_branch {
                create["autoWorktreeBranch"] = branch;
            }
            let created = command(engine, create)?;
            let session_id = created
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or("Invalid create receipt")?;
            let command_id = uuid::Uuid::new_v4().to_string();
            let mut send = json!({
                "type":"send","commandId":command_id,"sessionId":session_id,"text":prompt,
                "attachments":attachments,"cwd":execution_cwd,
                "appAccess":input.get("appAccess").and_then(Value::as_bool).unwrap_or(false),
            });
            if input.get("plan").and_then(Value::as_bool) == Some(true) {
                send["intent"] = json!("plan");
            }
            command(engine, send)?;
            Ok(json!({"sessionId":session_id,"commandId":command_id}))
        }
        "send" => {
            let session_id = session_id(&input)?;
            let message = input
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim();
            let attachments = engine.attachments(&input)?;
            if message.is_empty() && attachments.is_empty() {
                return Err("Write a message first.".into());
            }
            let snapshot = session_snapshot(engine, &session_id)?;
            let running = snapshot.get("status").and_then(Value::as_str) == Some("running");
            let plan = input.get("plan").and_then(Value::as_bool) == Some(true);
            let command_id = uuid::Uuid::new_v4().to_string();
            let mut call = json!({
                "type":if running && !plan { "steer" } else if running { "queue" } else { "send" },
                "commandId":command_id,"sessionId":session_id,"text":message,"attachments":attachments,
                "cwd":snapshot.pointer("/session/cwd").and_then(Value::as_str).unwrap_or_default(),
                "appAccess":input.get("appAccess").and_then(Value::as_bool).unwrap_or(false),
            });
            if running && !plan {
                call["runId"] = snapshot
                    .get("runId")
                    .cloned()
                    .ok_or("This turn is not ready for a message.")?;
            }
            if plan {
                call["intent"] = json!("plan");
            }
            command(engine, call)?;
            Ok(json!({"sent":true,"commandId":command_id}))
        }
        "approval" | "answer" => {
            let session_id = session_id(&input)?;
            let snapshot = session_snapshot(engine, &session_id)?;
            let run_id = snapshot
                .get("runId")
                .cloned()
                .ok_or("This request belongs to a finished turn.")?;
            let request_id = input
                .get("requestId")
                .and_then(Value::as_u64)
                .ok_or("Invalid request ID")?;
            if action == "approval" {
                let decision = input
                    .get("decision")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if decision == "allowAll" {
                    return Err(
                        "Allow this request, then change its access when the turn ends.".into(),
                    );
                }
                if !matches!(decision, "allow" | "deny") {
                    return Err("Decision must be allow or deny".into());
                }
                command(
                    engine,
                    json!({"type":"approve","commandId":uuid::Uuid::new_v4().to_string(),"sessionId":session_id,"runId":run_id,"requestId":request_id,"decision":decision}),
                )?;
                Ok(json!({"decided":decision}))
            } else {
                let reply = if input.get("skip").and_then(Value::as_bool) == Some(true) {
                    json!({"kind":"skipped"})
                } else {
                    let answers = input.get("answers").cloned().unwrap_or(json!({}));
                    let custom = input.get("custom").cloned().unwrap_or(json!({}));
                    if answers.as_object().is_none_or(serde_json::Map::is_empty)
                        && custom.as_object().is_none_or(serde_json::Map::is_empty)
                    {
                        return Err("Answer the question or skip it.".into());
                    }
                    json!({"kind":"answered","answers":answers,"custom":custom})
                };
                let kind = reply["kind"].as_str().unwrap_or("answered").to_string();
                command(
                    engine,
                    json!({"type":"answer","commandId":uuid::Uuid::new_v4().to_string(),"sessionId":session_id,"runId":run_id,"requestId":request_id,"reply":reply}),
                )?;
                Ok(json!({"answered":kind}))
            }
        }
        "stop" => {
            let session_id = session_id(&input)?;
            let snapshot = session_snapshot(engine, &session_id)?;
            let running = snapshot.get("status").and_then(Value::as_str) == Some("running");
            if running {
                command(
                    engine,
                    json!({"type":"cancel","commandId":uuid::Uuid::new_v4().to_string(),"sessionId":session_id,"runId":snapshot.get("runId").cloned().ok_or("Missing run ID")?}),
                )?;
            }
            Ok(json!({"stopped":running}))
        }
        "setModel" | "setEffort" | "setMode" => {
            let session_id = session_id(&input)?;
            let mut snapshot = session_snapshot(engine, &session_id)?;
            let project_id = snapshot
                .get("projectId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let session = snapshot
                .get_mut("session")
                .and_then(Value::as_object_mut)
                .ok_or("Invalid session")?;
            if action == "setMode" {
                let mode = input
                    .get("mode")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if !matches!(
                    mode,
                    "supervised" | "auto-accept-edits" | "auto" | "full-access"
                ) {
                    return Err("Pick one of the access modes.".into());
                }
                session.insert("runtimeMode".into(), json!(mode));
            } else {
                let catalog = catalog(engine, Some(&project_id))?;
                let harness = session
                    .get("harness")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                if action == "setModel" {
                    let asked_harness = input
                        .get("harness")
                        .and_then(Value::as_str)
                        .unwrap_or(&harness);
                    if asked_harness != harness {
                        return Err("A local engine chat keeps its provider.".into());
                    }
                    let model = text(&input, "model")?;
                    let found = current_model(&catalog, &harness, &model).cloned();
                    if catalog
                        .get("models")
                        .and_then(|models| models.get(&harness))
                        .and_then(Value::as_array)
                        .is_some_and(|models| !models.is_empty())
                        && found.is_none()
                    {
                        return Err("That model is not available on your Mac.".into());
                    }
                    session.insert("model".into(), json!(model));
                    if let Some(effort) = input.get("effort").and_then(Value::as_str) {
                        let setting = found
                            .as_ref()
                            .and_then(effort_setting)
                            .ok_or("This model has no effort levels to choose from.")?;
                        let id = setting
                            .get("id")
                            .and_then(Value::as_str)
                            .unwrap_or_default();
                        let valid = setting
                            .get("options")
                            .and_then(Value::as_array)
                            .is_some_and(|options| {
                                options.iter().any(|option| {
                                    option.get("value").and_then(Value::as_str) == Some(effort)
                                })
                            });
                        if !valid {
                            return Err("This model has no such effort level.".into());
                        }
                        session
                            .entry("modelSettings")
                            .or_insert(json!({}))
                            .as_object_mut()
                            .unwrap()
                            .insert(id.into(), json!(effort));
                    }
                } else {
                    let value = text(&input, "value")?;
                    let model = session
                        .get("model")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    let setting = current_model(&catalog, &harness, model)
                        .and_then(effort_setting)
                        .ok_or("This model has no effort levels to choose from.")?;
                    let id = setting
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    let valid = setting
                        .get("options")
                        .and_then(Value::as_array)
                        .is_some_and(|options| {
                            options.iter().any(|option| {
                                option.get("value").and_then(Value::as_str) == Some(&value)
                            })
                        });
                    if !valid {
                        return Err("This model has no such effort level.".into());
                    }
                    session
                        .entry("modelSettings")
                        .or_insert(json!({}))
                        .as_object_mut()
                        .unwrap()
                        .insert(id.into(), json!(value));
                }
            }
            configure_session(engine, &snapshot)?;
            Ok(match action {
                "setMode" => json!({"mode":input.get("mode")}),
                "setEffort" => json!({"effort":input.get("value")}),
                _ => json!({"model":input.get("model"),"effort":input.get("effort")}),
            })
        }
        "forkChat" => {
            let session_id = session_id(&input)?;
            let mut fork = json!({
                "type":"fork","commandId":uuid::Uuid::new_v4().to_string(),"sessionId":session_id,
            });
            if let Some(block_id) = input.get("blockId").and_then(Value::as_str) {
                fork["throughBlockId"] = json!(block_id);
            }
            let receipt = command(engine, fork)?;
            Ok(json!({"sessionId":receipt["sessionId"]}))
        }
        "renameChat" | "deleteChat" => {
            let session_id = session_id(&input)?;
            let snapshot = session_snapshot(engine, &session_id)?;
            let project_id = snapshot
                .get("projectId")
                .and_then(Value::as_str)
                .ok_or("Invalid project")?;
            if action == "renameChat" {
                let title = text(&input, "title")?.trim().to_string();
                if title.is_empty() {
                    return Err("Give the chat a name.".into());
                }
                engine.call(
                    "sessions.update",
                    json!({"sessionId":session_id,"projectId":project_id,"title":title}),
                )?;
                Ok(json!({"renamed":true}))
            } else {
                engine.call(
                    "sessions.delete",
                    json!({"sessionId":session_id,"projectId":project_id}),
                )?;
                Ok(json!({"deleted":true}))
            }
        }
        "worktrees" | "removeWorktree" => {
            let cwd = text(&input, "cwd")?;
            let project = projects(engine)?
                .into_iter()
                .find(|project| project.get("cwd").and_then(Value::as_str) == Some(&cwd))
                .ok_or("Pick one of your projects.")?;
            let project_id = project
                .get("id")
                .and_then(Value::as_str)
                .ok_or("Invalid project")?;
            if action == "worktrees" {
                let found = engine.call("git.worktrees", json!({"projectId":project_id}))?;
                Ok(json!({"worktrees":found}))
            } else {
                let path = text(&input, "path")?;
                engine.call("git.worktreeRemove", json!({"projectId":project_id,"path":path,"force":input.get("force").and_then(Value::as_bool).unwrap_or(false)}))?;
                Ok(json!({"removed":true}))
            }
        }
        _ => Err("This action needs the Irgatos window on this Mac.".into()),
    }
}

pub(crate) fn local_action(app: &AppHandle, action: &str, input: Value) -> Result<Value, String> {
    let result = engine_action(&mut LocalEngineRpc { app }, action, input.clone());
    if let Ok(value) = &result {
        let session_id = if matches!(action, "newChat" | "forkChat") {
            value.get("sessionId").and_then(Value::as_str)
        } else {
            input
                .get("sessionId")
                .or_else(|| input.get("id"))
                .and_then(Value::as_str)
        };
        if let Some(session_id) = session_id {
            crate::local_engine::mark_surface_session(app, session_id);
        }
    }
    if result.is_ok()
        && matches!(action, "send" | "newChat")
        && app.get_webview_window(WINDOW).is_some()
        && input
            .get("files")
            .and_then(Value::as_array)
            .is_some_and(|files| !files.is_empty())
    {
        let host = app.state::<WebAccess>();
        let _ = relay_window(
            app,
            &host.inner,
            "upload".into(),
            json!({"release":true,"files":input.get("files").cloned().unwrap_or_default()}),
        );
    }
    result
}

pub(crate) fn local_engine_event<R: tauri::Runtime>(app: &AppHandle<R>, session_id: Option<&str>) {
    let Some(host) = app.try_state::<WebAccess>() else {
        return;
    };
    let session = session_id.map(|session_id| WebEvent {
        kind: WebEventKind::Session,
        session_id: Some(session_id.to_string()),
    });
    let overview = WebEvent {
        kind: WebEventKind::Overview,
        session_id: None,
    };
    let events = session
        .into_iter()
        .chain(std::iter::once(overview))
        .collect::<Vec<_>>();
    broadcast(&host.events, &events);
}

fn use_local_engine<R: tauri::Runtime>(app: &AppHandle<R>, action: &str, running: bool) -> bool {
    app.get_webview_window(WINDOW).is_none() && ENGINE_ACTIONS.contains(&action) && running
}

/// Hands one API call to the main window and waits for its answer.
fn relay_window(app: &AppHandle, inner: &Arc<Mutex<Inner>>, action: String, input: Value) -> Value {
    let id = uuid::Uuid::new_v4().to_string();
    let (tx, rx) = mpsc::channel();
    if let Ok(mut state) = inner.lock() {
        state.pending.insert(id.clone(), tx);
    }
    let timeout = reply_timeout(&action);
    let delivered = app.get_webview_window(WINDOW).is_some()
        && app
            .emit_to(
                WINDOW,
                EVENT,
                RelayEvent {
                    id: id.clone(),
                    action,
                    input,
                },
            )
            .is_ok();
    let reply = if delivered {
        rx.recv_timeout(timeout).unwrap_or_else(|_| {
            json!({"ok": false, "error": "Irgatos did not answer in time. Is its window open on the Mac?"})
        })
    } else {
        json!({"ok": false, "error": "The Irgatos window is closed on the Mac."})
    };
    if let Ok(mut state) = inner.lock() {
        state.pending.remove(&id);
    }
    reply
}

fn native_envelope(result: Result<Value, String>) -> Value {
    match result {
        Ok(result) => json!({"ok":true,"result":result}),
        Err(error) => json!({"ok":false,"error":error}),
    }
}

pub(crate) fn hybrid_phone_active(app: &AppHandle) -> bool {
    app.get_webview_window(WINDOW).is_some()
        && crate::local_engine::running(app)
        && crate::local_engine::has_surface_sessions(app)
}

fn merge_overviews(
    window: Value,
    native: Value,
    surface_sessions: &std::collections::HashSet<String>,
) -> Value {
    let mut native = native;
    for bucket in ["needsYou", "running", "review", "interrupted", "idle"] {
        if let Some(entries) = native["result"][bucket].as_array_mut() {
            entries.retain(|entry| {
                entry["sessionId"]
                    .as_str()
                    .is_some_and(|id| surface_sessions.contains(id))
            });
        }
    }
    let native_ids: std::collections::HashSet<String> =
        ["needsYou", "running", "interrupted", "idle"]
            .into_iter()
            .flat_map(|bucket| {
                native["result"][bucket]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|entry| entry["sessionId"].as_str().map(str::to_string))
                    .collect::<Vec<_>>()
            })
            .collect();
    let mut merged = window;
    for bucket in ["needsYou", "running", "review", "interrupted", "idle"] {
        let native_entries = native["result"][bucket]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let entries = merged["result"][bucket].as_array_mut().unwrap();
        entries.retain(|entry| {
            entry["sessionId"]
                .as_str()
                .is_none_or(|id| !native_ids.contains(id))
        });
        entries.extend(native_entries);
    }
    merged["result"]["at"] = native["result"]["at"].clone();
    merged
}

fn relay(app: &AppHandle, inner: &Arc<Mutex<Inner>>, action: String, input: Value) -> Value {
    let running = crate::local_engine::running(app);
    let forced_native = input.get("_native").and_then(Value::as_bool) == Some(true);
    let native_target = input
        .get("sessionId")
        .or_else(|| input.get("id"))
        .and_then(Value::as_str)
        .is_some_and(|id| crate::local_engine::is_surface_session(app, id));
    if ENGINE_ACTIONS.contains(&action.as_str())
        && ((use_local_engine(app, &action, running))
            || (running && (native_target || forced_native)))
    {
        return native_envelope(local_action(app, &action, input));
    }
    if action == "overview" && hybrid_phone_active(app) {
        let window = relay_window(app, inner, action, input);
        if window["ok"] != true {
            return window;
        }
        let native = native_envelope(local_action(app, "overview", json!({})));
        if native["ok"] != true {
            return native;
        }
        return merge_overviews(
            window,
            native,
            &crate::local_engine::surface_session_ids(app),
        );
    }
    relay_window(app, inner, action, input)
}

pub(crate) fn surface_action(app: &AppHandle, action: &str, input: Value) -> Result<Value, String> {
    let host = app.state::<WebAccess>();
    let reply = relay(app, &host.inner, action.to_string(), input);
    if reply["ok"] == true {
        Ok(reply["result"].clone())
    } else {
        Err(reply["error"]
            .as_str()
            .unwrap_or("Irgatos could not do that.")
            .to_string())
    }
}

/// A browser upload has no chat ID yet. Mirror it into both stores under the
/// same ID so either the window or an engine-owned chat can consume it later.
fn hybrid_upload(app: &AppHandle, inner: &Arc<Mutex<Inner>>, input: Value) -> Value {
    let reply = relay_window(app, inner, "upload".into(), input.clone());
    if reply["ok"] != true {
        return reply;
    }
    let Some(id) = reply["result"]["uploadId"].as_str().map(str::to_string) else {
        return json!({"ok":false,"error":"Invalid upload response"});
    };
    let last = input.get("last").and_then(Value::as_bool) == Some(true);
    {
        let Ok(mut state) = inner.lock() else {
            return json!({"ok":false,"error":"Browser access unavailable"});
        };
        let upload = state.native_uploads.entry(id.clone()).or_default();
        upload.data.push_str(
            input
                .get("chunk")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        );
        if let Some(mime) = input.get("type").and_then(Value::as_str) {
            upload.mime_type = mime.to_string();
        }
    }
    if !last {
        return reply;
    }
    let upload = inner
        .lock()
        .ok()
        .and_then(|mut state| state.native_uploads.remove(&id));
    let Some(upload) = upload else {
        return json!({"ok":false,"error":"The upload expired. Attach it again."});
    };
    let bytes = base64::engine::general_purpose::STANDARD.decode(upload.data);
    let Ok(bytes) = bytes else {
        return json!({"ok":false,"error":"The file arrived damaged. Try again."});
    };
    if bytes.is_empty() {
        if let Err(error) = crate::local_engine::surface_request(
            app,
            "attachments.upload",
            json!({"id":id,"data":"","offset":0,"size":0}),
        ) {
            return json!({"ok":false,"error":error});
        }
    }
    for (offset, chunk) in bytes.chunks(384 * 1024).enumerate() {
        let data = base64::engine::general_purpose::STANDARD.encode(chunk);
        let uploaded = crate::local_engine::surface_request(
            app,
            "attachments.upload",
            json!({"id":id,"data":data,"offset":offset * 384 * 1024,"size":bytes.len()}),
        );
        if let Err(error) = uploaded {
            return json!({"ok":false,"error":error});
        }
    }
    let attachment = json!({
        "id":id,
        "name":reply["result"]["name"].as_str().unwrap_or("file"),
        "mimeType":if upload.mime_type.is_empty() { "application/octet-stream" } else { &upload.mime_type },
        "kind":reply["result"]["kind"].as_str().unwrap_or("file"),
        "size":bytes.len(),
    });
    if let Ok(mut state) = inner.lock() {
        state.native_attachments.insert(id, attachment);
    }
    reply
}

/// Keys of the bundled frontend, so a missing file is a 404 rather than the
/// resolver's fallback to the app's own `index.html`.
fn bundled(app: &AppHandle, path: &str) -> bool {
    static KEYS: std::sync::OnceLock<std::collections::HashSet<String>> =
        std::sync::OnceLock::new();
    let keys = KEYS.get_or_init(|| {
        app.asset_resolver()
            .iter()
            .map(|(key, _)| format!("/{}", key.trim_start_matches('/')))
            .collect()
    });
    keys.contains(path)
}

fn serve_asset(request: tiny_http::Request, app: &AppHandle, path: &str) {
    let asset = bundled(app, path)
        .then(|| app.asset_resolver().get(path.to_string()))
        .flatten();
    let Some(asset) = asset else {
        return respond_json(request, 404, json!({"ok": false, "error": "Not found"}));
    };
    let page = path.ends_with(".html");
    let mime = if page {
        "text/html; charset=utf-8".to_string()
    } else if path.ends_with(".webmanifest") {
        "application/manifest+json".to_string()
    } else {
        asset.mime_type.clone()
    };
    let headers: &[(&str, &str)] = if page {
        &[("Content-Security-Policy", PAGE_CSP)]
    } else if path.starts_with("/assets/") {
        // Vite names bundles by content hash, so a cached copy never goes stale.
        &[("Cache-Control", "public, max-age=31536000, immutable")]
    } else {
        &[("Cache-Control", "public, max-age=3600")]
    };
    respond_bytes(request, 200, &mime, asset.bytes, headers);
}

/// Streams change notes to one client until it goes, the server stops or
/// its subscription is closed. The body is chunked so its end is a last
/// empty chunk the client sees at once: tiny_http keeps the socket itself,
/// so dropping the writer alone would leave the page waiting.
///
/// `signed_in` is checked again once subscribed: a token rotation clears
/// the subscriptions, so a stream that subscribes after that clear must
/// see the new token or go.
fn stream_events(
    request: tiny_http::Request,
    events: &Events,
    stop: &AtomicBool,
    signed_in: impl FnOnce() -> bool,
) {
    let subscription = events.subscribe();
    if !signed_in() {
        return respond_json(
            request,
            401,
            json!({"ok": false, "error": "Sign in with the access token from Irgatos Settings."}),
        );
    }
    let mut writer = request.into_writer();
    let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\n\
        Transfer-Encoding: chunked\r\nCache-Control: no-store\r\nConnection: close\r\n\
        X-Content-Type-Options: nosniff\r\nX-Accel-Buffering: no\r\n\
        Referrer-Policy: no-referrer\r\n\r\n";
    let opened = writer.write_all(head.as_bytes()).is_ok()
        && send_chunk(&mut writer, "retry: 3000\n: connected\n\n").is_ok();
    if opened && pump(&mut writer, &subscription.rx, stop, KEEPALIVE) {
        let _ = writer.write_all(b"0\r\n\r\n").and_then(|()| writer.flush());
    }
}

fn send_chunk(writer: &mut impl Write, text: &str) -> std::io::Result<()> {
    write!(writer, "{:x}\r\n{text}\r\n", text.len())?;
    writer.flush()
}

/// Writes each message as an SSE `data:` line, and a comment after
/// `keepalive` of quiet. Returns when `stop` is set or the channel closes
/// (true, the client is still there), or a write fails (false).
fn pump(
    writer: &mut impl Write,
    rx: &mpsc::Receiver<Arc<str>>,
    stop: &AtomicBool,
    keepalive: Duration,
) -> bool {
    let mut last = Instant::now();
    while !stop.load(Ordering::SeqCst) {
        let chunk = match rx.recv_timeout(RECV_POLL) {
            Ok(message) => format!("data: {message}\n\n"),
            Err(mpsc::RecvTimeoutError::Timeout) if last.elapsed() >= keepalive => {
                ": keepalive\n\n".to_string()
            }
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => return true,
        };
        if send_chunk(writer, &chunk).is_err() {
            return false;
        }
        last = Instant::now();
    }
    true
}

fn serve(
    mut request: tiny_http::Request,
    app: &AppHandle,
    inner: &Arc<Mutex<Inner>>,
    events: &Events,
    stop: &AtomicBool,
) {
    let token = match inner.lock() {
        Ok(state) => state.token.clone(),
        Err(_) => return respond_json(request, 500, json!({"ok": false, "error": "Unavailable"})),
    };
    // A tailnet address only counts while this Mac is on the tailnet.
    let peer = request
        .remote_addr()
        .map(SocketAddr::ip)
        .filter(|ip| allowed_peer(*ip, tailscale_ip().is_some()));
    let presented = presented_token(&request);
    let route = route(
        request.method().as_str(),
        request.url(),
        peer,
        &token,
        presented.as_deref(),
        header(&request, WRITE_HEADER).is_some(),
    );
    match route {
        Route::Page => serve_asset(request, app, &format!("/{PAGE}")),
        Route::Static(path) => serve_asset(request, app, &path),
        Route::Login => login(request, &token),
        Route::Events => stream_events(request, events, stop, || {
            let current = inner.lock().map(|state| state.token.clone());
            current.is_ok_and(|token| {
                presented
                    .as_deref()
                    .is_some_and(|given| same_token(given, &token))
            })
        }),
        Route::Reject(status, error) => {
            respond_json(request, status, json!({"ok": false, "error": error}))
        }
        Route::Api { action, write } => {
            let action_is_frame = action == ARTIFACT_FRAME;
            let input = if write {
                let mut bytes = Vec::new();
                let read = request
                    .as_reader()
                    .take(MAX_BODY_BYTES as u64 + 1)
                    .read_to_end(&mut bytes);
                if read.is_err() || bytes.len() > MAX_BODY_BYTES {
                    return respond_json(
                        request,
                        413,
                        json!({"ok": false, "error": "Request too large"}),
                    );
                }
                match serde_json::from_slice::<Value>(&bytes) {
                    Ok(value) if value.is_object() => value,
                    _ => {
                        return respond_json(
                            request,
                            400,
                            json!({"ok": false, "error": "Send a JSON object"}),
                        )
                    }
                }
            } else {
                query_object(request.url())
            };
            // Push subscriptions live in the app's data folder, not the window.
            let reply = if action == "upload" && hybrid_phone_active(app) {
                hybrid_upload(app, inner, input)
            } else {
                crate::web_push::handle_web_action(app, &action, &input)
                    .unwrap_or_else(|| relay(app, inner, action, input))
            };
            let ok = reply.get("ok").and_then(Value::as_bool) == Some(true);
            if action_is_frame {
                return respond_frame(request, ok, &reply);
            }
            respond_json(request, if ok { 200 } else { 422 }, reply);
        }
    }
}

/// An artifact's HTML as its own page, or a short note in its place.
fn respond_frame(request: tiny_http::Request, ok: bool, reply: &Value) {
    let page = reply.get("result").and_then(Value::as_str).filter(|_| ok);
    let (status, body) = match page {
        Some(html) => (200, html.to_string()),
        None => (
            422,
            format!(
                "<!doctype html><meta charset=utf-8><p style=\"font:15px system-ui;color:#888;padding:16px\">{}</p>",
                escape_html(
                    reply
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("This preview is not available.")
                )
            ),
        ),
    };
    respond_bytes(
        request,
        status,
        "text/html; charset=utf-8",
        body.into_bytes(),
        &[
            ("Content-Security-Policy", ARTIFACT_FRAME_CSP),
            ("X-Frame-Options", "SAMEORIGIN"),
        ],
    );
}

fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// Listens on `port` on every address and hands each request to `handle`
/// on its own thread, at most `MAX_IN_FLIGHT` calls and `MAX_STREAMS`
/// event streams at once. `handle` gets the stop flag, which a stream
/// checks to end once the server stops.
fn listen(
    port: u16,
    handle: impl Fn(tiny_http::Request, &AtomicBool) + Send + Sync + 'static,
) -> Result<Running, String> {
    let deadline = Instant::now() + LISTENER_WAIT;
    let server = loop {
        match tiny_http::Server::http(("0.0.0.0", port)) {
            Ok(server) => break server,
            // The previous server's accept thread may still be letting go.
            Err(_) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            Err(error) => return Err(format!("Port {port} is not free: {error}")),
        }
    };
    let stop = Arc::new(AtomicBool::new(false));
    let stopping = stop.clone();
    let (stopped_tx, stopped) = mpsc::channel::<()>();
    let in_flight = Arc::new(AtomicUsize::new(0));
    let streams = Arc::new(AtomicUsize::new(0));
    let open_streams = streams.clone();
    let turning_away = Arc::new(AtomicUsize::new(0));
    let handle = Arc::new(handle);
    let listener = std::thread::Builder::new()
        .name("web-access".into())
        .spawn(move || {
            while !stopping.load(Ordering::SeqCst) {
                let request = match server.recv_timeout(RECV_POLL) {
                    Ok(Some(request)) => request,
                    Ok(None) => continue,
                    Err(_) => {
                        std::thread::sleep(RECV_POLL);
                        continue;
                    }
                };
                // Relayed calls wait on the window; run them beside the listener.
                let slot = if is_event_stream(request.method().as_str(), request.url()) {
                    Slot::take(&open_streams, MAX_STREAMS)
                } else {
                    Slot::take(&in_flight, MAX_IN_FLIGHT)
                };
                let Some(slot) = slot else {
                    // Answering reads what is left of the request, which a
                    // client can stall, so it happens beside the listener too.
                    let busy = move |request| {
                        respond_json(
                            request,
                            503,
                            json!({"ok": false, "error": "Busy, try again"}),
                        )
                    };
                    match Slot::take(&turning_away, MAX_IN_FLIGHT) {
                        Some(slot) => {
                            std::thread::spawn(move || {
                                let _slot = slot;
                                busy(request);
                            });
                        }
                        None => busy(request),
                    }
                    continue;
                };
                let (handle, stopping) = (Arc::clone(&handle), Arc::clone(&stopping));
                std::thread::spawn(move || {
                    let _slot = slot;
                    handle(request, &stopping);
                });
            }
            drop(server);
            drop(stopped_tx);
        })
        .map_err(|error| error.to_string())?;
    Ok(Running {
        stop,
        stopped,
        listener: Some(listener),
        streams,
    })
}

fn start(app: &AppHandle, host: &WebAccess) -> Result<Running, String> {
    // Every address, so Tailscale devices can reach it; `allowed_peer` keeps
    // everyone else out before the token is even looked at.
    let (app, inner, events) = (app.clone(), host.inner.clone(), host.events.clone());
    listen(PORT, move |request, stop| {
        serve(request, &app, &inner, &events, stop)
    })
}

/// Starts or stops the server to match the saved setting, read under the
/// lifecycle lock so the last toggle saved is the one that wins.
fn apply(app: &AppHandle, host: &WebAccess) {
    host.transition(
        || {
            data_dir(app)
                .map(|dir| read_config(&dir).enabled)
                .unwrap_or(false)
        },
        || start(app, host),
    );
}

/// A probe result reused for `TAILSCALE_TTL`. Probes run outside any lock
/// the request path takes.
struct Cached<T> {
    value: Mutex<Option<(Instant, T)>>,
}

impl<T: Clone> Cached<T> {
    const fn new() -> Self {
        Self {
            value: Mutex::new(None),
        }
    }

    fn get(&self, probe: impl FnOnce() -> T) -> T {
        if let Some((at, value)) = &*self.value.lock().unwrap_or_else(|e| e.into_inner()) {
            if at.elapsed() < TAILSCALE_TTL {
                return value.clone();
            }
        }
        let value = probe();
        *self.value.lock().unwrap_or_else(|e| e.into_inner()) =
            Some((Instant::now(), value.clone()));
        value
    }
}

static TAILSCALE_IP: Cached<Option<String>> = Cached::new();
static TAILSCALE_HTTPS: Cached<Option<String>> = Cached::new();

/// This Mac's Tailscale IPv4 address, read from the interface list.
fn tailscale_ip() -> Option<String> {
    TAILSCALE_IP.get(crate::sys_info::tailscale_ip)
}

/// Tailscale CLIs to try: a GUI app's PATH misses Homebrew and /usr/local.
const TAILSCALE_CLIS: [&str; 4] = [
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    "/opt/homebrew/bin/tailscale",
    "/usr/local/bin/tailscale",
    "tailscale",
];

/// The `https://…ts.net/` address when Tailscale Serve forwards to this
/// page. Phones need it: browsers offer Web Push only on a secure page.
fn tailscale_https_url() -> Option<String> {
    TAILSCALE_HTTPS.get(|| {
        TAILSCALE_CLIS.iter().find_map(|cli| {
            let output = std::process::Command::new(cli)
                .args(["serve", "status", "--json"])
                .output()
                .ok()?;
            serve_url_in(&String::from_utf8_lossy(&output.stdout))
        })
    })
}

fn serve_url_in(status_json: &str) -> Option<String> {
    let status: Value = serde_json::from_str(status_json).ok()?;
    let port = format!(":{PORT}");
    status
        .get("Web")?
        .as_object()?
        .iter()
        .find_map(|(host, web)| {
            let proxies_here = web.get("Handlers")?.as_object()?.values().any(|handler| {
                handler
                    .get("Proxy")
                    .and_then(Value::as_str)
                    .is_some_and(|proxy| proxy.trim_end_matches('/').ends_with(&port))
            });
            let host = host.strip_suffix(":443").unwrap_or(host);
            proxies_here.then(|| format!("https://{host}/"))
        })
}

fn status(app: &AppHandle, host: &WebAccess) -> Result<WebAccessStatus, String> {
    let dir = data_dir(app)?;
    let enabled = read_config(&dir).enabled;
    // Probed before the state lock, so a slow Tailscale CLI never holds up
    // requests that need it.
    let tailscale = tailscale_ip();
    let mut urls = Vec::new();
    if let Some(url) = tailscale.as_ref().and_then(|_| tailscale_https_url()) {
        urls.push(url);
    }
    if let Some(ip) = &tailscale {
        urls.push(format!("http://{ip}:{PORT}/"));
    }
    urls.push(format!("http://127.0.0.1:{PORT}/"));
    let state = host
        .inner
        .lock()
        .map_err(|_| "Browser access unavailable")?;
    Ok(WebAccessStatus {
        enabled,
        running: state.running.is_some(),
        port: PORT,
        token: state.token.clone(),
        error: state.error.clone(),
        urls,
        tailscale: tailscale.is_some(),
    })
}

pub fn init(app: &AppHandle) -> Result<(), String> {
    let dir = data_dir(app)?;
    let host = WebAccess::default();
    if let Ok(mut state) = host.inner.lock() {
        state.token = load_token(&dir)?;
    }
    if read_config(&dir).enabled {
        apply(app, &host);
    }
    app.manage(host);
    Ok(())
}

#[tauri::command(async)]
pub fn web_access_status(
    app: AppHandle,
    host: State<'_, WebAccess>,
) -> Result<WebAccessStatus, String> {
    status(&app, &host)
}

#[tauri::command(async)]
pub fn web_access_set_enabled(
    app: AppHandle,
    host: State<'_, WebAccess>,
    enabled: bool,
) -> Result<WebAccessStatus, String> {
    let dir = data_dir(&app)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    crate::state_file::write_json_atomic(&dir.join(CONFIG_FILE), &Config { enabled }, true)?;
    apply(&app, &host);
    status(&app, &host)
}

/// A new token signs every browser out.
#[tauri::command(async)]
pub fn web_access_rotate_token(
    app: AppHandle,
    host: State<'_, WebAccess>,
) -> Result<WebAccessStatus, String> {
    let dir = data_dir(&app)?;
    let token = new_token();
    crate::voice::store_secret(&dir.join(TOKEN_FILE), &token)?;
    if let Ok(mut state) = host.inner.lock() {
        state.token = token;
    }
    host.events.close_all();
    status(&app, &host)
}

#[tauri::command]
pub fn web_access_reply(
    window: WebviewWindow,
    host: State<'_, WebAccess>,
    id: String,
    response: Value,
) -> Result<(), String> {
    if window.label() != WINDOW {
        return Ok(());
    }
    let mut state = host
        .inner
        .lock()
        .map_err(|_| "Browser access unavailable")?;
    if let Some(reply) = state.pending.remove(&id) {
        let _ = reply.send(response);
    }
    Ok(())
}

/// Hands the main window's change notes to every open event stream; true
/// while one is open, so the caller knows someone is listening.
#[tauri::command]
pub fn web_access_emit(
    window: WebviewWindow,
    host: State<'_, WebAccess>,
    events: Vec<WebEvent>,
) -> bool {
    window.label() == WINDOW && broadcast(&host.events, &events)
}

fn broadcast(hub: &Events, events: &[WebEvent]) -> bool {
    let mut listening = hub.listening();
    for event in events.iter().filter(|event| event.valid()) {
        if !listening {
            break;
        }
        if let Ok(message) = serde_json::to_string(event) {
            listening = hub.broadcast(&message);
        }
    }
    listening
}

impl WebAccess {
    /// Whether it serves, its port and the open event streams, for Diagnostics.
    pub(crate) fn diagnostics(&self) -> (bool, u16, usize) {
        let running = self.inner.lock().is_ok_and(|state| state.running.is_some());
        (running, PORT, self.events.lock().len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "0123456789abcdef0123456789abcdef";
    fn ip(s: &str) -> Option<IpAddr> {
        Some(s.parse().unwrap())
    }

    #[test]
    fn only_loopback_and_tailscale_peers_get_in() {
        for ok in [
            "127.0.0.1",
            "::1",
            "100.64.0.1",
            "100.101.102.103",
            "100.127.255.255",
            "fd7a:115c:a1e0::1",
            "::ffff:100.100.1.1",
        ] {
            assert!(allowed_peer(ok.parse().unwrap(), true), "{ok}");
        }
        for no in [
            "192.168.1.10",
            "10.0.0.2",
            "100.63.255.255",
            "100.128.0.1",
            "8.8.8.8",
            "fe80::1",
            "fd7a:115c:a1e1::1",
        ] {
            assert!(!allowed_peer(no.parse().unwrap(), true), "{no}");
        }
    }

    #[test]
    fn tailnet_addresses_need_tailscale_on_this_mac() {
        for loopback in ["127.0.0.1", "::1", "::ffff:127.0.0.1"] {
            assert!(allowed_peer(loopback.parse().unwrap(), false), "{loopback}");
        }
        for cgnat in [
            "100.64.0.1",
            "100.101.102.103",
            "fd7a:115c:a1e0::1",
            "::ffff:100.100.1.1",
        ] {
            assert!(!allowed_peer(cgnat.parse().unwrap(), false), "{cgnat}");
        }
        // Carrier-grade NAT on Wi-Fi is not a tailnet.
        let isp = "lo0: flags\n\tinet 127.0.0.1 netmask 0xff000000\nen0: flags\n\tinet 100.72.1.9 netmask 0xffc00000\n";
        assert_eq!(crate::sys_info::tailscale_ip_in(isp), None);
    }

    #[test]
    fn a_panicking_request_gives_its_slot_back() {
        let in_flight = Arc::new(AtomicUsize::new(0));
        let slots: Vec<Slot> = (0..MAX_IN_FLIGHT)
            .map(|_| Slot::take(&in_flight, MAX_IN_FLIGHT).unwrap())
            .collect();
        assert!(Slot::take(&in_flight, MAX_IN_FLIGHT).is_none());
        drop(slots);
        let held = Slot::take(&in_flight, MAX_IN_FLIGHT).unwrap();
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            let _slot = held;
            panic!("serving failed");
        }));
        assert!(result.is_err());
        assert_eq!(in_flight.load(Ordering::SeqCst), 0);
    }

    /// Held by tests that listen: one test's client sockets take ephemeral
    /// ports, which could land on the port another test is re-binding.
    use crate::local_engine::surface_test_support::LISTENING;

    fn free_port() -> u16 {
        std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port()
    }

    fn get(port: u16) -> Option<u16> {
        ureq::get(&format!("http://127.0.0.1:{port}/"))
            .timeout(Duration::from_secs(2))
            .call()
            .ok()
            .map(|response| response.status())
    }

    #[test]
    fn turning_access_off_and_on_quickly_reuses_the_port() {
        let _listening = LISTENING.lock().unwrap_or_else(|e| e.into_inner());
        let host = WebAccess::default();
        let port = free_port();
        let start = || {
            listen(port, |request, _| {
                respond(request, 204, "text/plain", String::new())
            })
        };
        for _ in 0..10 {
            host.transition(|| true, start);
            assert_eq!(host.inner.lock().unwrap().error, None);
            assert_eq!(get(port), Some(204));
            host.transition(|| false, start);
            assert!(host.inner.lock().unwrap().running.is_none());
        }
        // A stop returns once the port is let go.
        assert!(std::net::TcpListener::bind(("0.0.0.0", port)).is_ok());
    }

    #[test]
    fn strangers_are_refused_before_the_token_is_checked() {
        assert_eq!(
            route("GET", "/", ip("192.168.1.5"), TOKEN, Some(TOKEN), false),
            Route::Reject(403, "Only this Mac and your Tailscale devices can connect.")
        );
        assert!(matches!(
            route("GET", "/", None, TOKEN, None, false),
            Route::Reject(403, _)
        ));
    }

    #[test]
    fn page_is_public_but_api_needs_the_token() {
        let peer = ip("100.80.1.2");
        assert_eq!(route("GET", "/", peer, TOKEN, None, false), Route::Page);
        assert!(matches!(
            route("GET", "/api/overview", peer, TOKEN, None, false),
            Route::Reject(401, _)
        ));
        assert!(matches!(
            route(
                "GET",
                "/api/overview",
                peer,
                TOKEN,
                Some("0123456789abcdef0123456789abcdee"),
                false
            ),
            Route::Reject(401, _)
        ));
        assert_eq!(
            route("GET", "/api/overview", peer, TOKEN, Some(TOKEN), false),
            Route::Api {
                action: "overview".into(),
                write: false
            }
        );
    }

    #[test]
    fn token_in_url_logs_in_only_when_right() {
        let peer = ip("127.0.0.1");
        assert_eq!(
            route("GET", &format!("/?token={TOKEN}"), peer, TOKEN, None, false),
            Route::Login
        );
        assert_eq!(
            route("GET", "/?token=nope", peer, TOKEN, None, false),
            Route::Page
        );
    }

    #[test]
    fn writes_need_post_and_the_header() {
        let peer = ip("127.0.0.1");
        assert!(matches!(
            route("GET", "/api/send", peer, TOKEN, Some(TOKEN), true),
            Route::Reject(405, _)
        ));
        assert!(matches!(
            route("POST", "/api/send", peer, TOKEN, Some(TOKEN), false),
            Route::Reject(403, _)
        ));
        assert_eq!(
            route("POST", "/api/approval", peer, TOKEN, Some(TOKEN), true),
            Route::Api {
                action: "approval".into(),
                write: true
            }
        );
        assert!(matches!(
            route("POST", "/api/overview", peer, TOKEN, Some(TOKEN), true),
            Route::Reject(405, _)
        ));
        assert!(matches!(
            route("POST", "/api/delete", peer, TOKEN, Some(TOKEN), true),
            Route::Reject(404, _)
        ));
    }

    #[test]
    fn mail_can_be_read_but_never_sent_or_deleted() {
        let peer = ip("127.0.0.1");
        for action in ["mail", "mailThread"] {
            assert_eq!(
                route(
                    "GET",
                    &format!("/api/{action}"),
                    peer,
                    TOKEN,
                    Some(TOKEN),
                    false
                ),
                Route::Api {
                    action: action.into(),
                    write: false
                }
            );
        }
        assert_eq!(
            route("POST", "/api/mailMarkRead", peer, TOKEN, Some(TOKEN), true),
            Route::Api {
                action: "mailMarkRead".into(),
                write: true
            }
        );
        for action in ["mailSend", "mailTrash", "mailDraft", "mailModify"] {
            assert!(matches!(
                route(
                    "POST",
                    &format!("/api/{action}"),
                    peer,
                    TOKEN,
                    Some(TOKEN),
                    true
                ),
                Route::Reject(404, _)
            ));
        }
    }

    #[test]
    fn search_inbox_and_usage_are_reads_and_starting_from_inbox_a_write() {
        let peer = ip("127.0.0.1");
        for action in ["search", "inbox", "inboxItem", "usage"] {
            assert_eq!(
                route(
                    "GET",
                    &format!("/api/{action}"),
                    peer,
                    TOKEN,
                    Some(TOKEN),
                    false
                ),
                Route::Api {
                    action: action.into(),
                    write: false
                }
            );
        }
        assert!(matches!(
            route("GET", "/api/inboxStart", peer, TOKEN, Some(TOKEN), true),
            Route::Reject(405, _)
        ));
        assert_eq!(
            route("POST", "/api/inboxStart", peer, TOKEN, Some(TOKEN), true),
            Route::Api {
                action: "inboxStart".into(),
                write: true
            }
        );
    }

    #[test]
    fn finds_the_tailscale_serve_address_for_this_page() {
        let status = r#"{"TCP":{"443":{"HTTPS":true}},"Web":{
            "mac48.sole-shiner.ts.net:8443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:8787"}}},
            "mac48.sole-shiner.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:47620"}}}}}"#;
        assert_eq!(
            serve_url_in(status).as_deref(),
            Some("https://mac48.sole-shiner.ts.net/")
        );
        assert_eq!(serve_url_in("{}"), None);
        assert_eq!(serve_url_in("not json"), None);
    }

    #[test]
    fn workspace_calls_are_routed_like_the_others() {
        let peer = ip("100.64.0.9");
        for action in WORKSPACE_READ_ACTIONS.iter().chain([&ARTIFACT_FRAME]) {
            assert_eq!(
                route(
                    "GET",
                    &format!("/api/{action}"),
                    peer,
                    TOKEN,
                    Some(TOKEN),
                    false
                ),
                Route::Api {
                    action: action.to_string(),
                    write: false
                }
            );
            assert_eq!(
                route("GET", &format!("/api/{action}"), peer, TOKEN, None, false),
                Route::Reject(401, "Sign in with the access token from Irgatos Settings.")
            );
        }
        for action in WORKSPACE_WRITE_ACTIONS {
            assert_eq!(
                route(
                    "POST",
                    &format!("/api/{action}"),
                    peer,
                    TOKEN,
                    Some(TOKEN),
                    true
                ),
                Route::Api {
                    action: action.to_string(),
                    write: true
                }
            );
            assert_eq!(
                route(
                    "POST",
                    &format!("/api/{action}"),
                    peer,
                    TOKEN,
                    Some(TOKEN),
                    false
                ),
                Route::Reject(403, "Missing X-Irgatos-Web header")
            );
        }
    }

    #[test]
    fn frame_errors_are_escaped() {
        assert_eq!(
            escape_html("<b>\"x\" & y</b>"),
            "&lt;b&gt;&quot;x&quot; &amp; y&lt;/b&gt;"
        );
    }

    #[test]
    fn push_calls_need_the_token() {
        let peer = ip("127.0.0.1");
        assert!(matches!(
            route("GET", "/api/pushKey", peer, TOKEN, None, false),
            Route::Reject(401, _)
        ));
        assert_eq!(
            route("GET", "/api/pushKey", peer, TOKEN, Some(TOKEN), false),
            Route::Api {
                action: "pushKey".into(),
                write: false
            }
        );
        assert!(matches!(
            route(
                "POST",
                "/api/pushSubscribe",
                peer,
                TOKEN,
                Some(TOKEN),
                false
            ),
            Route::Reject(403, _)
        ));
        assert_eq!(
            route("GET", "/sw.js", peer, TOKEN, None, false),
            Route::Static("/sw.js".into())
        );
    }

    #[test]
    fn serves_only_bundles_and_public_files_without_the_token() {
        let peer = ip("100.80.1.2");
        assert_eq!(
            route("GET", "/assets/web-Ab12_x.js", peer, TOKEN, None, false),
            Route::Static("/assets/web-Ab12_x.js".into())
        );
        assert_eq!(
            route("GET", "/web.webmanifest", peer, TOKEN, None, false),
            Route::Static("/web.webmanifest".into())
        );
        assert_eq!(
            route("GET", "/apple-touch-icon.png", peer, TOKEN, None, false),
            Route::Static("/apple-touch-icon.png".into())
        );
        for path in [
            "/assets/../index.html",
            "/assets/.env",
            "/assets/",
            "/index.html",
            "/assets/a/b.js",
        ] {
            assert!(
                matches!(
                    route("GET", path, peer, TOKEN, None, false),
                    Route::Reject(404, _)
                ),
                "{path}"
            );
        }
        assert!(matches!(
            route(
                "GET",
                "/assets/web.js",
                ip("192.168.1.2"),
                TOKEN,
                None,
                false
            ),
            Route::Reject(403, _)
        ));
    }

    #[test]
    fn reads_the_cookie_and_query() {
        assert_eq!(cookie_token("a=1; irgatos_web=abc; b=2"), Some("abc"));
        assert_eq!(cookie_token("other=1"), None);
        assert_eq!(
            query_object("/api/session?id=s1&token=x"),
            json!({"id": "s1"})
        );
    }

    #[test]
    fn the_event_stream_needs_the_token_and_get() {
        let peer = ip("100.80.1.2");
        assert_eq!(
            route("GET", "/api/events", peer, TOKEN, Some(TOKEN), false),
            Route::Events
        );
        assert!(matches!(
            route("GET", "/api/events", peer, TOKEN, None, false),
            Route::Reject(401, _)
        ));
        assert!(matches!(
            route("POST", "/api/events", peer, TOKEN, Some(TOKEN), true),
            Route::Reject(405, _)
        ));
        assert!(matches!(
            route(
                "GET",
                "/api/events",
                ip("192.168.1.5"),
                TOKEN,
                Some(TOKEN),
                false
            ),
            Route::Reject(403, _)
        ));
        assert!(is_event_stream("GET", "/api/events"));
        assert!(is_event_stream("get", "/api/events?x=1"));
        assert!(!is_event_stream("POST", "/api/events"));
        assert!(!is_event_stream("GET", "/api/eventsx"));
        assert!(!is_event_stream("GET", "/api/overview"));
    }

    #[test]
    fn change_notes_reach_open_streams_only() {
        let hub = Events::default();
        let session = WebEvent {
            kind: WebEventKind::Session,
            session_id: Some("s1".into()),
        };
        assert!(!broadcast(&hub, std::slice::from_ref(&session)));
        let subscription = hub.subscribe();
        let bad = WebEvent {
            kind: WebEventKind::Session,
            session_id: None,
        };
        let overview = WebEvent {
            kind: WebEventKind::Overview,
            session_id: None,
        };
        assert!(broadcast(&hub, &[bad, session, overview]));
        let got: Vec<String> = subscription.rx.try_iter().map(|m| m.to_string()).collect();
        assert_eq!(
            got,
            [
                r#"{"type":"session","sessionId":"s1"}"#,
                r#"{"type":"overview"}"#
            ]
        );
        drop(subscription);
        assert!(!hub.listening());
        let parsed: WebEvent =
            serde_json::from_str(r#"{"type":"session","sessionId":"s2"}"#).unwrap();
        assert!(parsed.valid());
        assert!(serde_json::from_str::<WebEvent>(r#"{"type":"other"}"#).is_err());
    }

    #[test]
    fn a_stream_sends_keepalives_and_ends_when_its_client_goes() {
        struct Gone(usize);
        impl Write for Gone {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                self.0 += 1;
                if self.0 > 1 {
                    return Err(std::io::ErrorKind::BrokenPipe.into());
                }
                Ok(buf.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let (_tx, rx) = mpsc::channel();
        let stop = AtomicBool::new(false);
        let mut out = Vec::new();
        let (tx2, rx2) = mpsc::channel::<Arc<str>>();
        tx2.send("hi".into()).unwrap();
        drop(tx2);
        assert!(pump(&mut out, &rx2, &stop, Duration::from_secs(60)));
        assert_eq!(String::from_utf8(out).unwrap(), "a\r\ndata: hi\n\n\r\n");
        let started = Instant::now();
        let mut gone = Gone(0);
        assert!(!pump(&mut gone, &rx, &stop, Duration::ZERO));
        assert_eq!(gone.0, 2, "one keepalive written, the next one failed");
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    fn open_stream(port: u16) -> std::net::TcpStream {
        use std::io::BufRead;
        let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        stream
            .write_all(b"GET /api/events HTTP/1.1\r\nHost: x\r\nAccept: text/event-stream\r\n\r\n")
            .unwrap();
        let mut reader = std::io::BufReader::new(stream.try_clone().unwrap());
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        assert!(line.starts_with("HTTP/1.1 200"), "{line}");
        stream
    }

    fn read_until(stream: &mut std::net::TcpStream, needle: &str) -> String {
        let mut seen = String::new();
        let mut buf = [0u8; 1024];
        while !seen.contains(needle) {
            let n = stream.read(&mut buf).unwrap();
            assert!(n > 0, "closed before {needle:?}: {seen}");
            seen.push_str(&String::from_utf8_lossy(&buf[..n]));
        }
        seen
    }

    #[test]
    fn streams_have_their_own_slots_get_notes_and_close_on_stop() {
        let _listening = LISTENING.lock().unwrap_or_else(|e| e.into_inner());
        let port = free_port();
        let hub = Arc::new(Events::default());
        let events = hub.clone();
        let running = listen(port, move |request, stop| {
            if request.url() == "/api/events" {
                stream_events(request, &events, stop, || true)
            } else if request.url() == "/api/events?revoked" {
                stream_events(request, &events, stop, || false)
            } else {
                respond(request, 204, "text/plain", String::new())
            }
        })
        .unwrap();
        // A stream that subscribes just after a token rotation is turned away.
        let revoked = ureq::get(&format!("http://127.0.0.1:{port}/api/events?revoked"))
            .timeout(Duration::from_secs(2))
            .call();
        assert!(matches!(revoked, Err(ureq::Error::Status(401, _))));
        assert!(!hub.listening());
        let mut streams: Vec<_> = (0..MAX_STREAMS).map(|_| open_stream(port)).collect();
        let deadline = Instant::now() + Duration::from_secs(5);
        while hub.lock().len() < MAX_STREAMS && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(running.streams.load(Ordering::SeqCst), MAX_STREAMS);
        // Every stream slot is taken, yet ordinary calls still get through.
        assert_eq!(get(port), Some(204));
        let refused = ureq::get(&format!("http://127.0.0.1:{port}/api/events"))
            .timeout(Duration::from_secs(2))
            .call();
        assert!(matches!(refused, Err(ureq::Error::Status(503, _))));

        let session = WebEvent {
            kind: WebEventKind::Session,
            session_id: Some("s1".into()),
        };
        assert!(broadcast(&hub, &[session]));
        for stream in &mut streams {
            read_until(stream, r#"data: {"type":"session","sessionId":"s1"}"#);
        }

        // A client that leaves gives its slot back.
        drop(streams.pop());
        let deadline = Instant::now() + Duration::from_secs(5);
        while running.streams.load(Ordering::SeqCst) == MAX_STREAMS && Instant::now() < deadline {
            // The first write to a closed socket may still succeed.
            broadcast(
                &hub,
                &[WebEvent {
                    kind: WebEventKind::Overview,
                    session_id: None,
                }],
            );
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(running.streams.load(Ordering::SeqCst), MAX_STREAMS - 1);

        let counter = running.streams.clone();
        let started = Instant::now();
        running.stop();
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "{:?}",
            started.elapsed()
        );
        assert_eq!(counter.load(Ordering::SeqCst), 0);
        assert!(!hub.listening());
        // Each stream ends with its last chunk rather than hanging.
        for stream in &mut streams {
            read_until(stream, "\r\n0\r\n\r\n");
        }
    }

    struct FakeEngine {
        snapshot: Value,
        calls: Vec<(String, Value)>,
        chunked: bool,
        chunks: Vec<String>,
    }

    impl FakeEngine {
        fn new() -> Self {
            Self {
                snapshot: json!({
                    "projectId":"p1","revision":4,"runId":"run-1","status":"running","updatedAt":50,
                    "session":{
                        "id":"s1","cwd":"/repo","harness":"claude","model":"claude:test","modelSettings":{"effort":"low"},
                        "runtimeMode":"supervised","title":"Fix the bug","busy":true,
                        "blocks":[
                            {"id":"u1","role":"user","text":"Fix it","startedAt":10},
                            {"id":"a1","role":"tool","text":"Run tests","startedAt":11,"tool":{"title":"Run tests","kind":"shell","status":"pending","detail":"npm test"},"approval":{"requestId":7,"askedAt":12}},
                        ],
                        "pendingQuestion":{"requestId":8,"questions":[{"id":"q","prompt":"Continue?","multiSelect":false,"options":[{"id":"yes","label":"Yes"}]}]},
                    },
                }),
                calls: Vec::new(),
                chunked: false,
                chunks: Vec::new(),
            }
        }
    }

    impl EngineRpc for FakeEngine {
        fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
            self.calls.push((method.to_string(), params.clone()));
            match method {
                "projects.list" => Ok(json!([{"id":"p1","cwd":"/repo","name":"Repo"}])),
                "sessions.list" => Ok(json!([{"id":"s1"}])),
                "sessions.sync" if self.chunked => {
                    let raw = json!({"kind":"snapshot","value":self.snapshot}).to_string();
                    let midpoint = raw.encode_utf16().count() / 2;
                    let split = raw
                        .char_indices()
                        .map(|(index, _)| index)
                        .chain(std::iter::once(raw.len()))
                        .rfind(|index| raw[..*index].encode_utf16().count() <= midpoint)
                        .unwrap();
                    self.chunks = vec![raw[..split].to_string(), raw[split..].to_string()];
                    Ok(
                        json!({"kind":"chunked","transfer":"t1","length":raw.encode_utf16().count()}),
                    )
                }
                "sessions.syncChunk" => {
                    let index = if params["offset"] == 0 { 0 } else { 1 };
                    Ok(json!({"data":self.chunks[index]}))
                }
                "sessions.sync" => Ok(json!({"kind":"snapshot","value":self.snapshot})),
                "models.list" => Ok(json!({"models":{
                    "claude":[{"id":"claude:test","name":"Test Claude","settings":[{"id":"effort","kind":"select","value":"low","options":[{"value":"low"},{"value":"high"}]}]}],
                    "antigravity":[{"id":"antigravity:test","name":"Test Antigravity"}],
                    "vibe":[{"id":"vibe:test","name":"Test Vibe"}],
                    "codex":[{"id":"codex:out-of-scope","name":"Out of scope"}],
                },"errors":{}})),
                "commands.dispatch" => Ok(
                    json!({"commandId":params["commandId"],"sessionId":params.get("sessionId").cloned().unwrap_or(json!("created-1")),"revision":5}),
                ),
                "git.branches" => Ok(json!({"current":"main","branches":[{"name":"main"}]})),
                "git.worktreeCreate" => {
                    Ok(json!({"path":"/repo-worktree","branch":params["branch"],"isMain":false}))
                }
                "git.worktrees" => {
                    Ok(json!([{"path":"/repo-copy","branch":"feature","isMain":false}]))
                }
                "git.worktreeRemove" | "sessions.update" | "sessions.delete" => Ok(json!({})),
                _ => Err(format!("unexpected {method}")),
            }
        }

        fn free_chat_dir(&mut self) -> Result<String, String> {
            Ok("/repo".into())
        }

        fn attachments(&mut self, input: &Value) -> Result<Vec<Value>, String> {
            if input
                .get("files")
                .and_then(Value::as_array)
                .is_none_or(Vec::is_empty)
            {
                return Ok(Vec::new());
            }
            Ok(vec![
                json!({"id":"file-1","name":"notes.txt","mimeType":"text/plain","kind":"file","size":4}),
            ])
        }
    }

    #[test]
    fn headless_web_actions_use_host_rpc_without_a_main_window() {
        let app = tauri::test::mock_app();
        assert!(app.handle().get_webview_window(WINDOW).is_none());
        assert!(use_local_engine(app.handle(), "overview", true));
        assert!(!use_local_engine(app.handle(), "overview", false));
        assert!(!use_local_engine(app.handle(), "mail", true));
        let mut engine = FakeEngine::new();
        let overview = engine_action(&mut engine, "overview", json!({})).unwrap();
        assert_eq!(overview["needsYou"][0]["sessionId"], "s1");
        assert_eq!(
            overview["needsYou"][0]["requests"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        let session = engine_action(&mut engine, "session", json!({"sessionId":"s1"})).unwrap();
        assert_eq!(session["busy"], true);
        assert_eq!(session["requests"][0]["requestId"], 7);
        let limited =
            engine_action(&mut engine, "session", json!({"id":"s1","limit":"1"})).unwrap();
        assert_eq!(limited["omitted"], 1);
        assert_eq!(limited["blocks"].as_array().unwrap().len(), 1);
        let models = engine_action(&mut engine, "models", json!({})).unwrap();
        assert_eq!(models["harnesses"].as_array().unwrap().len(), 3);
        assert!(models["harnesses"]
            .as_array()
            .unwrap()
            .iter()
            .all(|h| h["harness"] != "codex"));
        let projects = engine_action(&mut engine, "projects", json!({})).unwrap();
        assert_eq!(projects["projects"][1]["path"], "/repo");

        engine_action(
            &mut engine,
            "send",
            json!({"sessionId":"s1","text":"Continue"}),
        )
        .unwrap();
        engine_action(
            &mut engine,
            "approval",
            json!({"id":"s1","requestId":7,"decision":"allow"}),
        )
        .unwrap();
        engine_action(
            &mut engine,
            "answer",
            json!({"sessionId":"s1","requestId":8,"answers":{"q":["yes"]}}),
        )
        .unwrap();
        engine_action(&mut engine, "stop", json!({"id":"s1"})).unwrap();
        engine_action(
            &mut engine,
            "send",
            json!({"id":"s1","text":"Plan next","plan":true}),
        )
        .unwrap();
        engine_action(
            &mut engine,
            "send",
            json!({"id":"s1","text":"With file","files":["file-1"]}),
        )
        .unwrap();
        let created = engine_action(
            &mut engine,
            "newChat",
            json!({"cwd":"/repo","harness":"vibe","model":"vibe:test","text":"New work"}),
        )
        .unwrap();
        assert_eq!(created["sessionId"], "created-1");
        let isolated = engine_action(
            &mut engine,
            "newChat",
            json!({"cwd":"/repo","harness":"claude","model":"claude:test","effort":"high","worktree":"auto","text":"Isolated work"}),
        )
        .unwrap();
        assert!(isolated["commandId"].is_string());
        for (action, input) in [
            (
                "setModel",
                json!({"sessionId":"s1","harness":"claude","model":"claude:test","effort":"high"}),
            ),
            ("setEffort", json!({"sessionId":"s1","value":"high"})),
            ("setMode", json!({"sessionId":"s1","mode":"full-access"})),
            ("renameChat", json!({"id":"s1","title":"Renamed"})),
            ("forkChat", json!({"id":"s1","blockId":"u1"})),
            ("deleteChat", json!({"sessionId":"s1"})),
            ("worktrees", json!({"cwd":"/repo"})),
            (
                "removeWorktree",
                json!({"cwd":"/repo","path":"/repo-copy","force":true}),
            ),
        ] {
            engine_action(&mut engine, action, input)
                .unwrap_or_else(|error| panic!("{action}: {error}"));
        }
        let commands: Vec<&Value> = engine
            .calls
            .iter()
            .filter(|(method, _)| method == "commands.dispatch")
            .map(|(_, params)| params)
            .collect();
        assert!(commands
            .iter()
            .any(|command| command["type"] == "steer" && command["runId"] == "run-1"));
        assert!(commands
            .iter()
            .any(|command| command["type"] == "approve" && command["requestId"] == 7));
        assert!(commands
            .iter()
            .any(|command| command["type"] == "answer" && command["requestId"] == 8));
        assert!(commands.iter().any(|command| command["type"] == "cancel"));
        assert!(commands
            .iter()
            .any(|command| { command["type"] == "fork" && command["throughBlockId"] == "u1" }));
        assert!(commands.iter().any(|command| {
            command["text"] == "With file" && command["attachments"][0]["id"] == "file-1"
        }));
        assert!(commands
            .iter()
            .any(|command| command["type"] == "create" && command["harness"] == "vibe"));
        assert!(commands.iter().any(|command| {
            command["type"] == "queue"
                && command["intent"] == "plan"
                && command["text"] == "Plan next"
        }));
        assert!(commands.iter().any(|command| {
            command["type"] == "create"
                && command["worktreeCwd"] == "/repo-worktree"
                && command["modelSettings"]["effort"] == "high"
                && command["autoWorktreeBranch"].is_string()
        }));
        assert!(
            commands
                .iter()
                .filter(|command| command["type"] == "configure")
                .count()
                >= 3
        );
    }

    #[cfg(unix)]
    #[test]
    fn mainless_web_adapter_handles_http_rpc_and_host_sse_push() {
        let _listening = LISTENING.lock().unwrap_or_else(|e| e.into_inner());
        let app = tauri::test::mock_app();
        let app = app.handle();
        assert!(app.get_webview_window(WINDOW).is_none());
        let fake = crate::local_engine::surface_test_support::FakeSurfaceHost::start();
        app.manage(WebAccess::default());
        let host = app.state::<WebAccess>();
        let subscription = host.events.subscribe();
        let mut engine = |method: &str, params: Value| fake.call(method, params);
        let overview = engine_action(&mut engine, "overview", json!({})).unwrap();
        assert_eq!(overview["needsYou"][0]["sessionId"], "s1");
        for (action, input) in [
            ("send", json!({"sessionId":"s1","text":"Continue"})),
            (
                "approval",
                json!({"id":"s1","requestId":7,"decision":"allow"}),
            ),
            (
                "answer",
                json!({"sessionId":"s1","requestId":8,"answers":{"q":["yes"]}}),
            ),
            ("stop", json!({"sessionId":"s1"})),
        ] {
            engine_action(&mut engine, action, input)
                .unwrap_or_else(|error| panic!("{action}: {error}"));
        }
        let session = engine_action(&mut engine, "session", json!({"sessionId":"s1"})).unwrap();
        assert_eq!(session["busy"], false);
        assert!(session["requests"].as_array().unwrap().is_empty());

        let url = crate::remote::events_url(
            &format!("http://127.0.0.1:{}", fake.port),
            "env-test",
            None,
            None,
        )
        .unwrap();
        let reader = crate::remote::open_events(&url, "test-token")
            .unwrap()
            .into_reader();
        let stop = Arc::new(AtomicBool::new(false));
        let pumping = stop.clone();
        let target = app.clone();
        let thread = std::thread::spawn(move || {
            let _ = crate::remote::pump_events(
                reader,
                &pumping,
                crate::remote::EVENTS_IDLE_LIMIT,
                |_, data| {
                    let value: Value = serde_json::from_str(data).unwrap();
                    local_engine_event(&target, value["sessionId"].as_str());
                },
            );
        });
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut notes = Vec::new();
        while notes.len() < 2 && Instant::now() < deadline {
            if let Ok(note) = subscription.rx.recv_timeout(Duration::from_millis(100)) {
                notes.push(note.to_string());
            }
        }
        stop.store(true, Ordering::SeqCst);
        thread.join().unwrap();
        assert!(
            notes
                .iter()
                .any(|note| note.contains(r#""type":"session""#)),
            "{notes:?}"
        );
        assert!(
            notes
                .iter()
                .any(|note| note.contains(r#""type":"overview""#)),
            "{notes:?}"
        );
    }

    #[test]
    fn reopened_window_overview_merges_desktop_and_native_sessions() {
        let window = json!({"ok":true,"result":{
            "needsYou":[],"running":[{"sessionId":"desktop"},{"sessionId":"native","title":"stale"}],
            "review":[],"interrupted":[],"idle":[],"appearance":{"preference":"system"},"owner":"Mac","at":1,
        }});
        let native = json!({"ok":true,"result":{
            "needsYou":[{"sessionId":"native","title":"live"}],"running":[{"sessionId":"host-copy","title":"duplicate"}],"review":[],"interrupted":[],"idle":[],"at":2,
        }});
        let merged = merge_overviews(
            window,
            native,
            &std::collections::HashSet::from(["native".to_string()]),
        );
        assert_eq!(merged["result"]["needsYou"][0]["title"], "live");
        assert_eq!(merged["result"]["running"].as_array().unwrap().len(), 1);
        assert_eq!(merged["result"]["running"][0]["sessionId"], "desktop");
        assert_eq!(merged["result"]["owner"], "Mac");
    }

    #[test]
    fn headless_session_reads_reassemble_utf16_chunks() {
        let mut engine = FakeEngine::new();
        engine.chunked = true;
        engine.snapshot["session"]["title"] = json!("Başlık 😀");
        let session = engine_action(&mut engine, "session", json!({"sessionId":"s1"})).unwrap();
        assert_eq!(session["title"], "Başlık 😀");
        let offsets: Vec<u64> = engine
            .calls
            .iter()
            .filter(|(method, _)| method == "sessions.syncChunk")
            .map(|(_, params)| params["offset"].as_u64().unwrap())
            .collect();
        assert_eq!(offsets.len(), 2);
        assert!(offsets[1] > 0);
    }

    #[test]
    fn tokens_compare_exactly() {
        assert!(same_token(TOKEN, TOKEN));
        assert!(!same_token(&TOKEN[1..], TOKEN));
        assert!(valid_token(&new_token()));
    }
}
