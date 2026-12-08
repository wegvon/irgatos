//! iPhone app link: the phone app built from our Codync fork pairs with this Mac by QR and
//! talks to it over an end-to-end encrypted channel (`vendor/codync/phone-link`).
//!
//! Like browser access, the app answers from the live session state: every call and the
//! catch-up of the `events` stream are relayed to the main window
//! (`phone-link-request`), which answers with `phone_link_reply`; live events come back
//! with `phone_link_emit`. Pairing asks the user in the main window too.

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

impl WindowBackend {
    /// Hands a request to the main window; its answer, or an error the phone can show.
    fn ask(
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
}

impl Default for PhoneLinkHost {
    fn default() -> Self {
        Self {
            inner: Arc::default(),
            pending: Arc::default(),
            events: broadcast::channel(EVENT_BUFFER).0,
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
    #[cfg(target_os = "macos")]
    if let Ok(out) = std::process::Command::new("/usr/sbin/scutil")
        .args(["--get", "ComputerName"])
        .output()
    {
        let name = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        if !name.is_empty() {
            return name;
        }
    }
    std::env::var("HOSTNAME")
        .ok()
        .filter(|n| !n.is_empty())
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

/// IPv4 addresses from `ifconfig` (macOS) or `ip -o -4 addr` (Linux) output.
fn addresses_in(listing: &str) -> Vec<IpAddr> {
    listing
        .lines()
        .filter_map(|line| {
            let rest = line.trim().split_once("inet ")?.1;
            let address = rest.split_whitespace().next()?.split('/').next()?;
            address.parse().ok()
        })
        .collect()
}

/// Direct addresses for phones, best first.
fn direct_urls() -> Vec<String> {
    let listing = ["/sbin/ifconfig", "ifconfig"]
        .iter()
        .find_map(|cmd| {
            std::process::Command::new(cmd)
                .output()
                .ok()
                .filter(|o| o.status.success())
        })
        .or_else(|| {
            std::process::Command::new("ip")
                .args(["-o", "-4", "addr"])
                .output()
                .ok()
        })
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();
    ranked_urls(&addresses_in(&listing))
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
    fn relay_addresses_are_parsed_not_prefix_matched() {
        assert_eq!(relay_address(" https://relay.example.com/ ").unwrap(), "https://relay.example.com");
        assert_eq!(relay_address("").unwrap(), "");
        assert!(relay_address("http://127.0.0.1:8787").is_ok());
        for same in ["http://[0:0:0:0:0:0:0:1]:8787/", "http://[::1]:8787"] {
            assert_eq!(relay_address(same).unwrap(), "http://[::1]:8787", "{same}");
        }
        for same in ["http://127.1:8787", "http://127.0.0.1:8787/", "HTTP://127.0.0.1:8787"] {
            assert_eq!(relay_address(same).unwrap(), "http://127.0.0.1:8787", "{same}");
        }
        assert_eq!(relay_address("https://Relay.Example.com:443/").unwrap(), "https://relay.example.com");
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

    #[test]
    fn tailscale_first_then_the_lan_and_nothing_public() {
        let ifconfig = "lo0: flags=8049\n\tinet 127.0.0.1 netmask 0xff000000\n\
            en0: flags=8863\n\tinet 192.168.1.20 netmask 0xffffff00 broadcast 192.168.1.255\n\
            utun4: flags=8051\n\tinet 100.101.102.103 --> 100.101.102.103 netmask 0xffffffff\n\
            en5: flags=8863\n\tinet 8.8.8.8 netmask 0xffffff00\n";
        assert_eq!(
            ranked_urls(&addresses_in(ifconfig)),
            vec![
                format!("http://100.101.102.103:{PORT}"),
                format!("http://192.168.1.20:{PORT}")
            ]
        );
        let ip = "2: eth0    inet 10.0.0.5/24 brd 10.0.0.255 scope global eth0\n";
        assert_eq!(
            ranked_urls(&addresses_in(ip)),
            vec![format!("http://10.0.0.5:{PORT}")]
        );
    }
}
