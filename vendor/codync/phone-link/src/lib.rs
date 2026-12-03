//! Irgatos phone link: speaks Codync's phone-host protocol so the iPhone app built from
//! the Codync fork can talk to Irgatos.
//!
//! Files under `vendor/codync/host` and `vendor/codync/docs` are copied from upstream
//! unchanged (commit in `vendor/codync/UPSTREAM`, list in `vendor/codync/FILES`);
//! `vendor/codync/sync.sh` refreshes them. Irgatos' own code lives in this crate's `src/`.
//!
//! What this crate owns: the computer's identity, paired phones, pairing codes and the
//! QR link, the end-to-end channel and the direct WebSocket route. What it asks of
//! Irgatos ([`Backend`]): answer inner RPC methods, stream subscriptions (`events`), and
//! ask the user whether a pairing phone may come in.

// Upstream file: never reformatted here (`sync.sh` keeps it byte-identical).
#[rustfmt::skip]
#[path = "../../host/src/remote/crypto.rs"]
pub mod crypto;

pub mod channel;
pub mod devices;
mod files;
pub mod identity;
pub mod pairing;
pub mod relay;
pub mod server;

use anyhow::{Context, Result};
use devices::{Device, Devices};
use futures::future::BoxFuture;
use futures::stream::BoxStream;
use identity::Identity;
use pairing::{Codes, Issued};
use serde_json::{Value, json};
use std::net::SocketAddr;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

/// An inner RPC failure: an HTTP status (400, 403, 404, 429, 500) and a message the app shows.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApiError {
    pub status: u16,
    pub message: String,
}

impl ApiError {
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        Self { status, message: message.into() }
    }

    pub fn not_found(what: &str) -> Self {
        Self::new(404, format!("{what} isn't available on this computer"))
    }
}

/// A phone asking to pair. The computer shows `check_code`; the phone shows the same six digits.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PairQuestion {
    pub device_key: String,
    pub name: String,
    pub platform: String,
    pub check_code: String,
}

/// What Irgatos does for the phone link.
pub trait Backend: Send + Sync + 'static {
    /// One inner RPC method (`hello`, `send`, `history`, …) from a paired phone. The
    /// result is the JSON the app expects as `ok`.
    fn call(&self, device: &Device, method: &str, body: Value) -> BoxFuture<'static, Result<Value, ApiError>>;

    /// A subscription (`events`, `term`, `screenCandidates`): each item goes out as `ev`;
    /// the stream's end sends `end`.
    fn subscribe(&self, device: &Device, kind: &str, body: &Value) -> Result<BoxStream<'static, Value>, ApiError>;

    /// Asks the computer's user whether this phone may pair. `false` (or no answer within
    /// two minutes) turns it away.
    fn ask_pairing(&self, question: PairQuestion) -> BoxFuture<'static, bool>;
}

/// State shared by every channel.
pub struct Link {
    identity: Identity,
    devices: Devices,
    codes: Mutex<Codes>,
    name: Mutex<String>,
    backend: Arc<dyn Backend>,
    /// Set when the link stops: open channels close.
    closing: tokio::sync::watch::Sender<bool>,
    /// Bumped when the phones or pairing codes change: the relay republishes its ACL.
    acl: tokio::sync::watch::Sender<u64>,
    /// The relay phones may use, when one is set: it goes in the QR and in `hello`.
    relay_url: Mutex<Option<String>>,
}

impl Link {
    fn codes(&self) -> MutexGuard<'_, Codes> {
        self.codes.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn name(&self) -> String {
        self.name.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    fn acl_changed(&self) {
        self.acl.send_modify(|n| *n += 1);
    }

    fn relay_url(&self) -> Option<String> {
        self.relay_url.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }
}

/// The phone link of this computer.
pub struct PhoneLink {
    link: Arc<Link>,
    server: Option<JoinHandle<()>>,
    relay: Option<(JoinHandle<()>, tokio::sync::watch::Receiver<relay::RelayStatus>)>,
    dir: std::path::PathBuf,
}

impl PhoneLink {
    /// Opens (or creates) the identity and device list in `dir`.
    pub fn open(dir: &Path, name: &str, backend: Arc<dyn Backend>) -> Result<Self> {
        let identity = Identity::load_or_create(dir)?;
        let devices = Devices::open(dir)?;
        let link = Link {
            identity,
            devices,
            codes: Mutex::default(),
            name: Mutex::new(name.to_owned()),
            backend,
            closing: tokio::sync::watch::channel(false).0,
            acl: tokio::sync::watch::channel(0).0,
            relay_url: Mutex::new(None),
        };
        Ok(Self { link: Arc::new(link), server: None, relay: None, dir: dir.to_owned() })
    }

    /// Starts the direct route on `addr` (port 0 picks one); returns the bound address.
    pub async fn listen(&mut self, addr: SocketAddr) -> Result<SocketAddr> {
        let listener = TcpListener::bind(addr).await.with_context(|| format!("listening on {addr}"))?;
        let bound = listener.local_addr()?;
        if let Some(old) = self.server.replace(tokio::spawn(server::serve(self.link.clone(), listener))) {
            old.abort();
        }
        self.link.closing.send_replace(false);
        Ok(bound)
    }

    /// Stops taking phones and closes the channels that are open.
    pub fn stop(&mut self) {
        if let Some(server) = self.server.take() {
            server.abort();
        }
        self.set_relay(None);
        self.link.closing.send_replace(true);
    }

    /// Keeps this computer on a relay (Codync's protocol, e.g. the Irgatos Cloudflare relay),
    /// or leaves it. Phones away from Wi-Fi and Tailscale go through it.
    pub fn set_relay(&mut self, config: Option<relay::RelayConfig>) {
        if let Some((task, _)) = self.relay.take() {
            task.abort();
        }
        *self.link.relay_url.lock().unwrap_or_else(PoisonError::into_inner) = config.as_ref().map(|c| c.url.clone());
        if let Some(config) = config {
            let (tx, rx) = tokio::sync::watch::channel(relay::RelayStatus::default());
            let task = tokio::spawn(relay::run(self.link.clone(), config, self.dir.clone(), tx));
            self.relay = Some((task, rx));
        }
    }

    /// How the relay connection is doing; `None` without one.
    pub fn relay_status(&self) -> Option<relay::RelayStatus> {
        self.relay.as_ref().map(|(_, rx)| rx.borrow().clone())
    }

    /// A new one-time code and the QR link for it. `scheme` is the iPhone app's URL scheme;
    /// `urls` are the direct addresses, best first (Tailscale, then the LAN).
    pub fn pairing_link(&self, scheme: &str, urls: &[String]) -> (String, Issued) {
        let issued = self.link.codes().issue();
        self.link.acl_changed();
        let relay = self.link.relay_url();
        let link = pairing::link(scheme, &self.link.identity, &self.link.name(), &issued.code, urls, relay.as_deref());
        (link, issued)
    }

    pub fn set_name(&self, name: &str) {
        *self.link.name.lock().unwrap_or_else(PoisonError::into_inner) = name.to_owned();
    }

    pub fn devices(&self) -> Vec<Device> {
        self.link.devices.list()
    }

    /// Removes a phone; its open channels close at once.
    pub fn remove_device(&self, key: &str) -> Result<bool> {
        let removed = self.link.devices.remove(key)?;
        self.link.acl_changed();
        Ok(removed)
    }

    pub fn computer_id(&self) -> String {
        self.link.identity.computer_id()
    }

    /// The identity fields the inner `hello` answer carries.
    pub fn hello_fields(&self) -> Value {
        json!({
            "computerId": self.link.identity.computer_id(),
            "signKey": self.link.identity.sign_pub_b64(),
            "boxKey": self.link.identity.box_pub_b64(),
            "name": self.link.name(),
            // Where phones may reach this computer when Wi-Fi and Tailscale don't.
            "cloud": self.link.relay_url(),
        })
    }
}

impl Drop for PhoneLink {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests;
