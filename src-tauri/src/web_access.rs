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

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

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
const READ_ACTIONS: [&str; 25] = [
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
];
const WRITE_ACTIONS: [&str; 41] = [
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
struct Inner {
    token: String,
    running: Option<Running>,
    error: Option<String>,
    pending: HashMap<String, mpsc::Sender<Value>>,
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

fn tailnet_address(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v4) => {
            let [a, b, ..] = v4.octets();
            a == 100 && (b & 0xC0) == 64
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            s[0] == 0xfd7a && s[1] == 0x115c && s[2] == 0xa1e0
        }
    }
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

/// Hands one API call to the main window and waits for its answer.
fn relay(app: &AppHandle, inner: &Arc<Mutex<Inner>>, action: String, input: Value) -> Value {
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
            let reply = crate::web_push::handle_web_action(app, &action, &input)
                .unwrap_or_else(|| relay(app, inner, action, input));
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
                        respond_json(request, 503, json!({"ok": false, "error": "Busy, try again"}))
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
        || data_dir(app).map(|dir| read_config(&dir).enabled).unwrap_or(false),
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
        *self.value.lock().unwrap_or_else(|e| e.into_inner()) = Some((Instant::now(), value.clone()));
        value
    }
}

static TAILSCALE_IP: Cached<Option<String>> = Cached::new();
static TAILSCALE_HTTPS: Cached<Option<String>> = Cached::new();

/// This Mac's Tailscale IPv4 address, read from the interface list.
fn tailscale_ip() -> Option<String> {
    TAILSCALE_IP.get(|| {
        let output = std::process::Command::new("/sbin/ifconfig").output().ok()?;
        tailscale_ip_in(&String::from_utf8_lossy(&output.stdout))
    })
}

/// A tailnet address on one of Tailscale's `utun` interfaces. The same range
/// on another interface is an ISP's carrier-grade NAT, not a tailnet.
fn tailscale_ip_in(ifconfig: &str) -> Option<String> {
    let mut on_utun = false;
    ifconfig.lines().find_map(|line| {
        if !line.starts_with(char::is_whitespace) {
            on_utun = line.starts_with("utun");
            return None;
        }
        let address = line
            .trim()
            .strip_prefix("inet ")?
            .split_whitespace()
            .next()?;
        let ip: IpAddr = address.parse().ok()?;
        (on_utun && tailnet_address(ip)).then(|| address.to_string())
    })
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
        for cgnat in ["100.64.0.1", "100.101.102.103", "fd7a:115c:a1e0::1", "::ffff:100.100.1.1"] {
            assert!(!allowed_peer(cgnat.parse().unwrap(), false), "{cgnat}");
        }
        // Carrier-grade NAT on Wi-Fi is not a tailnet.
        let isp = "lo0: flags\n\tinet 127.0.0.1 netmask 0xff000000\nen0: flags\n\tinet 100.72.1.9 netmask 0xffc00000\n";
        assert_eq!(tailscale_ip_in(isp), None);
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
    static LISTENING: Mutex<()> = Mutex::new(());

    fn free_port() -> u16 {
        std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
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
                route("GET", &format!("/api/{action}"), peer, TOKEN, Some(TOKEN), false),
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
                route("POST", &format!("/api/{action}"), peer, TOKEN, Some(TOKEN), true),
                Route::Api {
                    action: action.to_string(),
                    write: true
                }
            );
            assert_eq!(
                route("POST", &format!("/api/{action}"), peer, TOKEN, Some(TOKEN), false),
                Route::Reject(403, "Missing X-Irgatos-Web header")
            );
        }
    }

    #[test]
    fn frame_errors_are_escaped() {
        assert_eq!(escape_html("<b>\"x\" & y</b>"), "&lt;b&gt;&quot;x&quot; &amp; y&lt;/b&gt;");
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
    fn finds_the_tailscale_address() {
        let ifconfig = "lo0: flags\n\tinet 127.0.0.1 netmask 0xff000000\nen0: flags\n\tinet 192.168.1.20 netmask\nutun4: flags\n\tinet 100.88.7.6 --> 100.88.7.6 netmask 0xffffffff\n";
        assert_eq!(tailscale_ip_in(ifconfig), Some("100.88.7.6".into()));
        assert_eq!(tailscale_ip_in("en0:\n\tinet 10.0.0.1 netmask\n"), None);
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

    #[test]
    fn tokens_compare_exactly() {
        assert!(same_token(TOKEN, TOKEN));
        assert!(!same_token(&TOKEN[1..], TOKEN));
        assert!(valid_token(&new_token()));
    }
}
