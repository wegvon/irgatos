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

mod actions;
mod backend;
mod config;
mod projection;
#[cfg(test)]
mod tests;

use self::actions::*;
use self::backend::*;
use self::config::*;
use self::projection::*;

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
