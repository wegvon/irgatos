//! One end-to-end channel with a phone (spec §6): the signed-ephemeral handshake, sealed
//! frames, then either one `pair` (pairing channel) or inner RPC and subscriptions handed
//! to the [`Backend`]. Modeled on Codync's `host/src/remote/channel.rs` and
//! `channel/pairing.rs`, without accounts, leases or the cloud: every phone pairs in person
//! and the computer's user lets it in.

use crate::crypto::{self, FrameError, Opener, Sealer};
use crate::devices::Device;
use crate::pairing::now_ms;
use crate::{Link, PairQuestion};
use futures::StreamExt as _;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::task::AbortHandle;
use tokio::time::{Instant, sleep_until, timeout};
use x25519_dalek::StaticSecret;

/// Largest WebSocket message accepted (and the Cloudflare limit); 256 KiB chunks fit.
pub const MAX_WS_MESSAGE: usize = 1 << 20;
/// Largest reassembled device → host message (a 5 MiB image as base64 in JSON).
const MAX_INBOUND: usize = 8 << 20;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// Channel keys are replaced (close `4011`) after this long.
const MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);
/// A pairing channel lives long enough to send its `pair`.
const PAIRING_MAX_AGE: Duration = Duration::from_secs(2 * 60);
/// How long the computer's user has to answer a pairing phone.
const ASK_TIMEOUT: Duration = Duration::from_secs(2 * 60);
const MAX_REQUESTS: usize = 32;
const MAX_SUBS: usize = 4;

/// WebSocket close codes (§7.6).
pub mod close {
    pub const NORMAL: u16 = 1000;
    pub const GOING_AWAY: u16 = 1001;
    pub const TIMEOUT: u16 = 1011;
    pub const UNAUTHORIZED: u16 = 4001;
    pub const PROTOCOL: u16 = 4002;
    pub const REVOKED: u16 = 4003;
    pub const RATE_LIMITED: u16 = 4008;
    pub const REKEY: u16 = 4011;
    pub const TOO_LARGE: u16 = 4013;
    pub const PAIRED: u16 = 4100;
    pub const UNSUPPORTED: u16 = 4400;
    pub const PAIRING_EXPIRED: u16 = 4410;
}

const EXPIRED: &str = "This pairing code expired. Show a new one on the computer.";
const DECLINED: &str = "The computer didn't let this phone in.";

/// Why a channel is refused before or after the handshake (spec §6.1 `reject`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Reject {
    Unauthorized,
    Revoked,
    BadSignature,
    UnsupportedVersion,
    PairingClosed,
    RateLimited,
}

impl Reject {
    fn code(self) -> &'static str {
        match self {
            Self::Unauthorized => "unauthorized",
            Self::Revoked => "revoked",
            Self::BadSignature => "badSignature",
            Self::UnsupportedVersion => "unsupportedVersion",
            Self::PairingClosed => "pairingClosed",
            Self::RateLimited => "rateLimited",
        }
    }

    fn close_code(self) -> u16 {
        match self {
            Self::Revoked => close::REVOKED,
            Self::RateLimited => close::RATE_LIMITED,
            Self::UnsupportedVersion => close::UNSUPPORTED,
            Self::PairingClosed => close::PAIRING_EXPIRED,
            Self::Unauthorized | Self::BadSignature => close::UNAUTHORIZED,
        }
    }

    fn message(self) -> &'static str {
        match self {
            Self::Unauthorized => "This device isn't allowed on this computer. Pair it again.",
            Self::Revoked => "This device's access was removed on the computer.",
            Self::BadSignature => "The device's signature didn't check out.",
            Self::UnsupportedVersion => "Update the app to connect to this computer.",
            Self::PairingClosed => "Pairing isn't open. Show a new code on the computer.",
            Self::RateLimited => "Too many pairing attempts. Wait a minute and try again.",
        }
    }

    fn message_json(self) -> Value {
        json!({"t": "reject", "code": self.code(), "message": self.message()})
    }
}

/// Something to put on the wire.
#[derive(Debug)]
pub enum Out {
    /// A plaintext channel message (`welcome`, `reject`, `f`).
    Msg(Value),
    /// Close with this code and reason; nothing follows.
    Close(u16, &'static str),
}

/// One channel's wire, whatever carries it. `incoming` yields the device's channel messages
/// (`Value::Null` for anything that isn't JSON text) and ends when the device is gone.
pub struct Transport {
    pub incoming: mpsc::Receiver<Value>,
    pub outgoing: mpsc::Sender<Out>,
}

type CloseWith = (u16, &'static str);
const PROTOCOL: CloseWith = (close::PROTOCOL, "protocolError");

/// What the encrypted part of the channel sends: inner messages get sealed, the rest passes.
enum ToDevice {
    Inner(Value),
    Plain(Value),
    Close(u16, &'static str),
}

/// Owns the host → device counter: seals inner messages in order, stops at the first close.
async fn write_frames(mut sealer: Sealer, mut rx: mpsc::Receiver<ToDevice>, out: mpsc::Sender<Out>) {
    while let Some(msg) = rx.recv().await {
        let sent = match msg {
            ToDevice::Plain(v) => out.send(Out::Msg(v)).await.is_ok(),
            ToDevice::Close(code, reason) => {
                let _ = out.send(Out::Close(code, reason)).await;
                return;
            }
            ToDevice::Inner(v) => {
                let Some(frames) = sealer.seal(v.to_string().as_bytes()) else {
                    let _ = out.send(Out::Close(close::REKEY, "rekey")).await;
                    return;
                };
                let mut ok = true;
                for f in frames {
                    ok = ok && out.send(Out::Msg(f)).await.is_ok();
                }
                ok
            }
        };
        if !sent {
            return;
        }
    }
}

/// What a relay said about a link when it opened it: the device key and whether it pairs.
/// The device's `hello` must say the same.
#[derive(Clone, Debug)]
pub struct Opened {
    pub dk: String,
    pub pair: bool,
}

/// Runs one channel to its end. `source` counts pairing attempts (the peer's IP, or the
/// relay link); `opened` is set for a relay link.
pub async fn run(link: Arc<Link>, t: Transport, source: String, opened: Option<Opened>) {
    let mut closing = link.closing.subscribe();
    if *closing.borrow_and_update() {
        return;
    }
    let Transport { mut incoming, outgoing } = t;
    let Some(hs) = handshake(&link, &mut incoming, &outgoing, opened.as_ref()).await else {
        return;
    };
    let (tx, rx) = mpsc::channel(256);
    let mut writer = tokio::spawn(write_frames(Sealer::new(hs.keys.h2d), rx, outgoing));
    let mut ch = Channel { link, tx, jobs: Arc::default(), key: hs.key, device: None };
    let work = async {
        match hs.device {
            Some(d) => {
                ch.device = Some(Arc::new(d));
                ch.serve(&mut incoming, Opener::new(hs.keys.d2h, MAX_INBOUND), &mut writer).await
            }
            None => ch.pair(&mut incoming, Opener::new(hs.keys.d2h, 1 << 20), &source).await,
        }
    };
    // The link stopping (turned off on the computer) closes every channel.
    let (code, reason) = tokio::select! {
        closed = work => closed,
        _ = closing.wait_for(|stopped| *stopped) => (close::GOING_AWAY, "stopped"),
    };
    for (_, job) in ch.jobs.lock().unwrap_or_else(std::sync::PoisonError::into_inner).drain() {
        if let Job::Sub(h) = job {
            h.abort();
        }
    }
    let _ = ch.tx.send(ToDevice::Close(code, reason)).await;
    let link = ch.link.clone();
    drop(ch);
    if !writer.is_finished() {
        let _ = writer.await;
    }
    // Only now, with the answer and the `4100` handed over: a relay publishes the new ACL
    // (the offer gone) behind them, so the pairing link isn't cut first.
    if code == close::PAIRED {
        link.acl_changed();
    }
}

struct Handshake {
    key: String,
    keys: crypto::Keys,
    /// `None` for a pairing channel.
    device: Option<Device>,
}

async fn send_reject(out: &mpsc::Sender<Out>, r: Reject) {
    let _ = out.send(Out::Msg(r.message_json())).await;
    let _ = out.send(Out::Close(r.close_code(), "rejected")).await;
}

async fn handshake(
    link: &Link,
    incoming: &mut mpsc::Receiver<Value>,
    out: &mpsc::Sender<Out>,
    opened: Option<&Opened>,
) -> Option<Handshake> {
    let hello = match timeout(HANDSHAKE_TIMEOUT, incoming.recv()).await {
        Ok(Some(v)) => v,
        Ok(None) => return None,
        Err(_) => {
            let _ = out.send(Out::Close(close::TIMEOUT, "no hello")).await;
            return None;
        }
    };
    let protocol_error = || async {
        let _ = out.send(Out::Close(close::PROTOCOL, "protocolError")).await;
    };
    let dk = hello["dk"].as_str().unwrap_or_default().to_owned();
    let Ok(dk_raw) = crypto::unb64_n::<32>(&dk) else {
        protocol_error().await;
        return None;
    };
    if hello["t"] != "hello" {
        protocol_error().await;
        return None;
    }
    if hello["v"] != 1 {
        send_reject(out, Reject::UnsupportedVersion).await;
        return None;
    }
    let pair = hello["pair"].as_bool().unwrap_or(false);
    if let Some(opened) = opened {
        if opened.dk != dk || opened.pair != pair {
            protocol_error().await;
            return None;
        }
    }
    // Authorization before any cryptography.
    let device = if pair {
        if !link.codes().open() {
            send_reject(out, Reject::PairingClosed).await;
            return None;
        }
        None
    } else {
        match link.devices.get(&dk) {
            Some(d) => Some(d),
            None => {
                send_reject(out, Reject::Unauthorized).await;
                return None;
            }
        }
    };
    let field = |k: &str| hello[k].as_str().unwrap_or_default();
    let (Ok(ek_d), Ok(n), Ok(sig)) =
        (crypto::unb64_n::<32>(field("ek")), crypto::unb64_n::<32>(field("n")), crypto::unb64_n::<64>(field("sig")))
    else {
        protocol_error().await;
        return None;
    };
    let cid = link.identity.cid_raw();
    if crypto::verify(&dk_raw, &crypto::hs1_input(&cid, &dk_raw, &ek_d, &n), &sig).is_err() {
        send_reject(out, Reject::BadSignature).await;
        return None;
    }
    let ek_h = StaticSecret::from(crypto::random::<32>());
    let ek_h_pub = crypto::x25519_pub(&ek_h);
    let Ok(shared) = crypto::x25519(&ek_h, &ek_d) else {
        protocol_error().await;
        return None;
    };
    let th = crypto::transcript_hash(&cid, &dk_raw, &ek_d, &n, &ek_h_pub);
    let welcome =
        json!({"t": "welcome", "v": 1, "ek": crypto::b64(&ek_h_pub), "sig": crypto::b64(&link.identity.sign(&th))});
    if out.send(Out::Msg(welcome)).await.is_err() {
        return None;
    }
    Some(Handshake { key: dk, keys: crypto::channel_keys(&shared, &th), device })
}

enum Job {
    Request,
    Sub(AbortHandle),
}

struct Channel {
    link: Arc<Link>,
    tx: mpsc::Sender<ToDevice>,
    jobs: Arc<Mutex<HashMap<u64, Job>>>,
    key: String,
    device: Option<Arc<Device>>,
}

fn frame_close(e: &FrameError) -> CloseWith {
    match e {
        FrameError::Protocol => PROTOCOL,
        FrameError::TooLarge => (close::TOO_LARGE, "tooLarge"),
        FrameError::Rekey => (close::REKEY, "rekey"),
    }
}

fn err(id: u64, status: u16, message: &str) -> Value {
    json!({"id": id, "err": {"status": status, "message": message}})
}

impl Channel {
    fn jobs(&self) -> std::sync::MutexGuard<'_, HashMap<u64, Job>> {
        self.jobs.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    async fn send(&self, v: Value) {
        let _ = self.tx.send(ToDevice::Inner(v)).await;
    }

    async fn reject(&self, r: Reject) -> CloseWith {
        let _ = self.tx.send(ToDevice::Plain(r.message_json())).await;
        (r.close_code(), "rejected")
    }

    /// The device is still allowed; otherwise how to close.
    async fn recheck(&self) -> Result<(), CloseWith> {
        if self.link.devices.get(&self.key).is_some() { Ok(()) } else { Err(self.reject(Reject::Revoked).await) }
    }

    async fn serve(
        &mut self,
        incoming: &mut mpsc::Receiver<Value>,
        mut opener: Opener,
        writer: &mut tokio::task::JoinHandle<()>,
    ) -> CloseWith {
        let mut removed = self.link.devices.subscribe();
        let rekey_at = Instant::now() + MAX_AGE;
        let mut seen = false;
        loop {
            tokio::select! {
                msg = incoming.recv() => {
                    let Some(msg) = msg else { return (close::NORMAL, "") };
                    let message = match opener.open(&msg) {
                        Ok(m) => m,
                        Err(e) => return frame_close(&e),
                    };
                    // Seen only after a frame decrypts: a replayed hello can't look online.
                    if !seen {
                        seen = true;
                        self.link.devices.touch(&self.key, now_ms());
                    }
                    if let Some(bytes) = message {
                        if let Err(close) = self.handle(&bytes).await {
                            return close;
                        }
                    }
                }
                changed = removed.changed() => {
                    if changed.is_err() {
                        return (close::NORMAL, "");
                    }
                    if let Err(close) = self.recheck().await {
                        return close;
                    }
                }
                () = sleep_until(rekey_at) => return (close::REKEY, "rekey"),
                _ = &mut *writer => return (close::NORMAL, ""),
            }
        }
    }

    /// One inner message from a paired device.
    async fn handle(&mut self, bytes: &[u8]) -> Result<(), CloseWith> {
        let v: Value = serde_json::from_slice(bytes).map_err(|_| PROTOCOL)?;
        let id = v["id"].as_u64().filter(|id| u32::try_from(*id).is_ok()).ok_or(PROTOCOL)?;
        if v["cancel"] == true {
            self.cancel(id).await;
            return Ok(());
        }
        if self.jobs().contains_key(&id) {
            self.send(err(id, 400, "that id is already in use")).await;
            return Ok(());
        }
        self.recheck().await?;
        if let Some(kind) = v["sub"].as_str() {
            self.subscribe(id, kind, &v["b"]).await;
        } else if let Some(method) = v["m"].as_str() {
            self.request(id, method.to_owned(), v["b"].clone()).await;
        } else {
            return Err(PROTOCOL);
        }
        Ok(())
    }

    fn count(&self, subs: bool) -> usize {
        self.jobs().values().filter(|j| matches!(j, Job::Sub(_)) == subs).count()
    }

    async fn request(&self, id: u64, method: String, b: Value) {
        if self.count(false) >= MAX_REQUESTS {
            self.send(err(id, 429, "too many requests in flight")).await;
            return;
        }
        if method == "pair" {
            self.send(err(id, 403, "already paired")).await;
            return;
        }
        let device = self.device.clone().expect("a serving channel has its device");
        self.jobs().insert(id, Job::Request);
        let call = self.link.backend.call(&device, &method, b);
        let (jobs, tx) = (self.jobs.clone(), self.tx.clone());
        tokio::spawn(async move {
            let reply = match call.await {
                Ok(ok) => json!({"id": id, "ok": ok}),
                Err(e) => err(id, e.status, &e.message),
            };
            // Cancelled: the work is done (never aborted midway), the answer is dropped.
            let still_wanted = jobs.lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(&id).is_some();
            if still_wanted {
                let _ = tx.send(ToDevice::Inner(reply)).await;
            }
        });
    }

    async fn subscribe(&self, id: u64, kind: &str, b: &Value) {
        if self.count(true) >= MAX_SUBS {
            self.send(err(id, 429, "too many subscriptions")).await;
            return;
        }
        let device = self.device.clone().expect("a serving channel has its device");
        let mut stream = match self.link.backend.subscribe(&device, kind, b) {
            Ok(s) => s,
            Err(e) => {
                self.send(err(id, e.status, &e.message)).await;
                return;
            }
        };
        let (jobs, tx) = (self.jobs.clone(), self.tx.clone());
        // Registered before the task runs, so a fast end can't race the insert.
        let mut guard = self.jobs();
        let task = tokio::spawn(async move {
            while let Some(ev) = stream.next().await {
                if tx.send(ToDevice::Inner(json!({"id": id, "ev": ev}))).await.is_err() {
                    return;
                }
            }
            let ended = jobs.lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(&id).is_some();
            if ended {
                let _ = tx.send(ToDevice::Inner(json!({"id": id, "end": true}))).await;
            }
        });
        guard.insert(id, Job::Sub(task.abort_handle()));
    }

    async fn cancel(&self, id: u64) {
        let job = self.jobs().remove(&id);
        if let Some(Job::Sub(h)) = job {
            h.abort();
            self.send(json!({"id": id, "end": true})).await;
        }
    }

    // MARK: pairing (§4.1)

    /// One `pair`, answered, then `4100`. The computer's user lets the phone in or not.
    async fn pair(&mut self, incoming: &mut mpsc::Receiver<Value>, opener: Opener, source: &str) -> CloseWith {
        let (id, b) = match read_pair(incoming, opener).await {
            Ok(request) => request,
            Err(close) => return close,
        };
        let Some((name, platform)) = read_identity(&b) else {
            self.send(err(id, 400, "`name` and `platform` (ios, macos or android) are required")).await;
            return PROTOCOL;
        };
        let code = b["code"].as_str().unwrap_or_default();
        if !self.link.codes().attempt(source) {
            return self.reject(Reject::RateLimited).await;
        }
        if !self.link.codes().valid(code) {
            return self.refuse(id, EXPIRED, "unauthorized").await;
        }
        // A phone signed in to a Codync account sends a certificate; this computer has no
        // accounts, so it pairs as a signed-out phone would.
        let Ok(dk) = crypto::unb64_n::<32>(&self.key) else {
            return PROTOCOL;
        };
        let question = PairQuestion {
            device_key: self.key.clone(),
            name: name.to_owned(),
            platform: platform.to_owned(),
            check_code: crypto::pair_check_code(&dk, &self.link.identity.sign_pub()),
        };
        let ask = timeout(ASK_TIMEOUT, self.link.backend.ask_pairing(question));
        let allowed = tokio::select! {
            answer = ask => answer.unwrap_or(false),
            // Nothing else comes on a pairing channel: its end means the phone gave up.
            () = async { while incoming.recv().await.is_some() {} } => return (close::NORMAL, ""),
        };
        if !allowed {
            return self.refuse(id, DECLINED, "declined").await;
        }
        if !self.link.codes().redeem(code) {
            return self.refuse(id, EXPIRED, "unauthorized").await;
        }
        let device = Device {
            key: self.key.clone(),
            name: name.to_owned(),
            platform: platform.to_owned(),
            created_at: now_ms(),
            last_seen_at: None,
        };
        if self.link.devices.put(device).is_err() {
            self.send(err(id, 500, "couldn't save this device")).await;
            return (close::NORMAL, "");
        }
        self.send(json!({"id": id, "ok": {"computerId": self.link.identity.computer_id(), "name": self.link.name()}}))
            .await;
        (close::PAIRED, "paired")
    }

    async fn refuse(&self, id: u64, message: &str, reason: &'static str) -> CloseWith {
        self.send(err(id, 403, message)).await;
        (close::UNAUTHORIZED, reason)
    }
}

/// The phone's name and platform, when usable.
fn read_identity(b: &Value) -> Option<(&str, &str)> {
    let name = b["name"].as_str().map(str::trim).filter(|n| !n.is_empty() && n.chars().count() <= 100)?;
    let platform = b["platform"].as_str().filter(|p| matches!(*p, "ios" | "macos" | "android"))?;
    Some((name, platform))
}

/// Waits for the phone's one `pair`: its id and body. Anything else first is a protocol error.
async fn read_pair(incoming: &mut mpsc::Receiver<Value>, mut opener: Opener) -> Result<(u64, Value), CloseWith> {
    let deadline = Instant::now() + PAIRING_MAX_AGE;
    let bytes = loop {
        let msg = tokio::select! {
            msg = incoming.recv() => msg,
            () = sleep_until(deadline) => return Err((close::PAIRING_EXPIRED, "pairingExpired")),
        };
        let Some(msg) = msg else {
            return Err((close::NORMAL, ""));
        };
        match opener.open(&msg) {
            Ok(Some(bytes)) => break bytes,
            Ok(None) => {}
            Err(e) => return Err(frame_close(&e)),
        }
    };
    let Ok(mut v) = serde_json::from_slice::<Value>(&bytes) else {
        return Err(PROTOCOL);
    };
    match v["id"].as_u64() {
        Some(id) if v["m"] == "pair" => Ok((id, v["b"].take())),
        _ => Err(PROTOCOL),
    }
}
