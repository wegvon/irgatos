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

mod actions;
mod engine;
mod http;
mod tailscale;
#[cfg(test)]
mod tests;

pub(crate) use actions::*;
pub(crate) use engine::*;
use http::*;
use tailscale::*;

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
const READ_ACTIONS: [&str; 29] = [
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
    // Irgat group chat rooms and their transcripts.
    "irgatGroups",
    "irgatGroup",
    // Add a project from the phone: folders on this Mac or a connected machine.
    "projectBrowse",
];
const WRITE_ACTIONS: [&str; 50] = [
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
    // A remote agent's Mac deploy request: deploy or deny.
    "deploy",
    // A Live voice call the phone runs with a one-use Gemini token.
    "live",
    "goalDone",
    "goalResume",
    "reviewMark",
    "setAutoReview",
    "irgatGroupCreate",
    "irgatGroupSend",
    "irgatGroupStop",
    "irgatGroupDelete",
    "projectAdd",
    "projectRemove",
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
