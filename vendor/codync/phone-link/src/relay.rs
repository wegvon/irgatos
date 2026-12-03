//! This computer on a relay (spec §7), so phones reach it away from Wi-Fi and Tailscale.
//! Modeled on Codync's `host/src/remote/relay.rs`, for a relay without accounts (Codync's
//! private relay, or the Irgatos Cloudflare relay in `vendor/codync/relay-worker`):
//!
//! register (with the relay token, once per relay) → connect with `Codync-Sig` → publish the
//! signed ACL → `acl.ok` → `ready`. Then each phone's link runs `channel::run` (the relay sees
//! only ciphertext), queued mailbox sends are delivered and acknowledged, and every change to
//! the phones or pairing codes republishes the ACL. A reconnect drops every link.

use crate::Link;
use crate::channel::{self, Opened, Out, Transport};
use crate::crypto::{self, b64};
use crate::devices::Device;
use crate::files::write_private_atomic;
use crate::pairing::now_ms;
use anyhow::{Context, Result, anyhow, bail};
use futures::{SinkExt as _, StreamExt as _};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, watch};
use tokio::time::{Instant, sleep, timeout};
use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest as _};

const PATH: &str = "/v1/relay/host?v=1";
/// Exactly this string: the relay answers it without waking up.
const PING: &str = r#"{"t":"ping"}"#;
const PING_EVERY: Duration = Duration::from_secs(30);
const SILENT: Duration = Duration::from_secs(90);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const STABLE: Duration = Duration::from_secs(60);
const REPLACED_WAIT: Duration = Duration::from_secs(5 * 60);
const LINK_BUFFER: usize = 256;
const REPLACED: u16 = 4009;
const STATE_FILE: &str = "relay.json";
/// A mailbox send older than this is refused (TTL 24 h + clock slack).
const MAILBOX_MAX_AGE_MS: i64 = 25 * 60 * 60 * 1000;

/// Where the relay is, and the token that enrolls this computer on it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RelayConfig {
    /// `https://relay.example.com` (no path).
    pub url: String,
    pub token: String,
    /// What the relay lists this computer as.
    pub platform: String,
    pub version: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayStatus {
    pub registered: bool,
    /// Connected and `ready`: phones can reach this computer through the relay.
    pub connected: bool,
    pub last_error: Option<String>,
}

/// What survives a restart: the last ACL version and which relay this computer enrolled on.
#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct State {
    acl_ver: i64,
    registered_at: Option<String>,
}

fn load_state(dir: &Path) -> State {
    std::fs::read_to_string(dir.join(STATE_FILE)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn save_state(dir: &Path, state: &State) -> Result<()> {
    write_private_atomic(&dir.join(STATE_FILE), serde_json::to_string(state)?.as_bytes())
}

/// The host and non-default port a request signs for: `https://Relay.example.com:443` →
/// `relay.example.com`.
pub fn authority(url: &str) -> Result<String> {
    let (scheme, rest) = url.split_once("://").ok_or_else(|| anyhow!("the relay address needs https://"))?;
    let host = rest.split('/').next().unwrap_or_default().to_ascii_lowercase();
    if host.is_empty() {
        bail!("the relay address has no host");
    }
    let default = match scheme {
        "https" => ":443",
        "http" => ":80",
        _ => bail!("the relay address must be http(s)"),
    };
    Ok(host.strip_suffix(default).map_or(host.clone(), str::to_owned))
}

fn socket_url(base: &str) -> Result<String> {
    let base = base.trim_end_matches('/');
    let rest = base
        .strip_prefix("https://")
        .map(|r| format!("wss://{r}"))
        .or_else(|| base.strip_prefix("http://").map(|r| format!("ws://{r}")))
        .ok_or_else(|| anyhow!("the relay address must be http(s)"))?;
    Ok(format!("{rest}{PATH}"))
}

/// Exponential backoff with full jitter.
struct Backoff {
    next: Duration,
    max: Duration,
}

impl Backoff {
    fn new(max: Duration) -> Self {
        Self { next: Duration::from_secs(1), max }
    }

    fn wait(&mut self) -> Duration {
        let cap = self.next;
        self.next = (self.next * 2).min(self.max);
        let r = u64::from_le_bytes(crypto::random());
        let cap_ms = u64::try_from(cap.as_millis()).unwrap_or(u64::MAX);
        Duration::from_millis(r % (cap_ms + 1)).max(Duration::from_millis(250))
    }

    fn reset(&mut self) {
        self.next = Duration::from_secs(1);
    }
}

/// Keeps this computer on the relay until the task is dropped.
pub async fn run(link: Arc<Link>, config: RelayConfig, dir: PathBuf, status: watch::Sender<RelayStatus>) {
    let mut wait = Backoff::new(Duration::from_secs(60));
    let mut register_wait = Backoff::new(Duration::from_secs(30 * 60));
    loop {
        let registered = load_state(&dir).registered_at.as_deref() == Some(config.url.as_str());
        if !registered {
            match register(&link, &config).await {
                Ok(()) => {
                    let mut state = load_state(&dir);
                    state.registered_at = Some(config.url.clone());
                    let _ = save_state(&dir, &state);
                    register_wait.reset();
                }
                Err(e) => {
                    status.send_modify(|s| {
                        s.registered = false;
                        s.last_error = Some(format!("{e:#}"));
                    });
                    sleep(register_wait.wait()).await;
                    continue;
                }
            }
        }
        status.send_modify(|s| s.registered = true);
        let started = Instant::now();
        let outcome = session(&link, &config, &dir, &status).await;
        status.send_modify(|s| s.connected = false);
        match outcome {
            Ok(Some(REPLACED)) => {
                status.send_modify(|s| s.last_error = Some("Another computer is using this identity.".into()));
                sleep(REPLACED_WAIT).await;
                continue;
            }
            Ok(_) => {}
            Err(e) => {
                if let Some(tokio_tungstenite::tungstenite::Error::Http(res)) = e.downcast_ref() {
                    // Unknown to the relay (its storage was reset): enroll again.
                    if res.status().as_u16() == 404 || res.status().as_u16() == 403 {
                        let mut state = load_state(&dir);
                        state.registered_at = None;
                        let _ = save_state(&dir, &state);
                    }
                }
                status.send_modify(|s| s.last_error = Some(format!("{e:#}")));
            }
        }
        if started.elapsed() >= STABLE {
            wait.reset();
        }
        sleep(wait.wait()).await;
    }
}

/// `POST /v1/host/register`, signed, with the relay token.
async fn register(link: &Arc<Link>, config: &RelayConfig) -> Result<()> {
    let path = "/v1/host/register";
    let body = json!({
        "boxKey": link.identity.box_pub_b64(),
        "name": link.name(),
        "platform": config.platform,
        "device": Value::Null,
        "version": config.version,
    })
    .to_string();
    let sig = link.identity.sign_request("POST", &authority(&config.url)?, path, body.as_bytes());
    let url = format!("{}{path}", config.url.trim_end_matches('/'));
    let token = config.token.clone();
    tokio::task::spawn_blocking(move || {
        let answer = ureq::post(&url)
            .timeout(CONNECT_TIMEOUT)
            .set("content-type", "application/json")
            .set("Codync-Sig", &sig)
            .set("Codync-Relay-Token", &token)
            .send_string(&body);
        match answer {
            Ok(_) => Ok(()),
            Err(ureq::Error::Status(403, _)) => bail!("The relay refused this computer: check the relay token."),
            Err(ureq::Error::Status(code, res)) => {
                bail!("The relay answered {code}: {}", res.into_string().unwrap_or_default())
            }
            Err(e) => Err(anyhow!(e.to_string())).context("couldn't reach the relay"),
        }
    })
    .await?
}

type Sink = futures::stream::SplitSink<
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    Message,
>;

struct Session<'a> {
    link: &'a Arc<Link>,
    dir: &'a Path,
    status: &'a watch::Sender<RelayStatus>,
    sink: Sink,
    links: HashMap<String, mpsc::Sender<Value>>,
    /// Every link's output, polled before anything else so a reply leaves before what follows it.
    outs: futures::stream::SelectAll<futures::stream::BoxStream<'static, (String, Out)>>,
    ready: bool,
    retried: bool,
}

async fn session(
    link: &Arc<Link>,
    config: &RelayConfig,
    dir: &Path,
    status: &watch::Sender<RelayStatus>,
) -> Result<Option<u16>> {
    let mut req = socket_url(&config.url)?.into_client_request()?;
    let sig = link.identity.sign_request("GET", &authority(&config.url)?, PATH, b"");
    req.headers_mut().insert("Codync-Sig", sig.parse()?);
    let (ws, _) = timeout(CONNECT_TIMEOUT, tokio_tungstenite::connect_async(req))
        .await
        .map_err(|_| anyhow!("timed out connecting to the relay"))??;
    let (sink, mut stream) = ws.split();
    let mut s = Session {
        link,
        dir,
        status,
        sink,
        links: HashMap::new(),
        outs: futures::stream::SelectAll::new(),
        ready: false,
        retried: false,
    };
    let mut acl = link.acl.subscribe();
    acl.mark_unchanged();
    let mut closing = link.closing.subscribe();
    s.publish_acl().await?;
    let mut ping = tokio::time::interval(PING_EVERY);
    ping.reset();
    let mut heard = Instant::now();
    loop {
        tokio::select! {
            biased;
            Some((link_id, out)) = s.outs.next(), if !s.outs.is_empty() => s.link_out(link_id, out).await?,
            msg = stream.next() => {
                heard = Instant::now();
                match msg {
                    None => return Ok(None),
                    Some(Err(e)) => return Err(e).context("relay socket"),
                    Some(Ok(Message::Text(t))) => s.on_message(t.as_str()).await?,
                    Some(Ok(Message::Close(frame))) => return Ok(frame.map(|f| u16::from(f.code))),
                    Some(Ok(_)) => {}
                }
            }
            changed = acl.changed() => {
                if changed.is_err() {
                    return Ok(None);
                }
                s.publish_acl().await?;
            }
            () = stopped(&mut closing) => return Ok(None),
            _ = ping.tick() => {
                if heard.elapsed() > SILENT {
                    bail!("the relay stopped answering");
                }
                s.sink.send(Message::Text(PING.into())).await?;
            }
        }
    }
}

impl Session<'_> {
    async fn send(&mut self, v: &Value) -> Result<()> {
        self.sink.send(Message::Text(v.to_string().into())).await.context("relay socket")
    }

    /// The next ACL (version bumped), signed: `{"t":"acl","d","sig"}`.
    async fn publish_acl(&mut self) -> Result<()> {
        let mut state = load_state(self.dir);
        state.acl_ver += 1;
        save_state(self.dir, &state)?;
        let devices: Vec<Value> =
            self.link.devices.list().into_iter().map(|d| json!({"dk": d.key, "grant": null})).collect();
        let offers: Vec<Value> =
            self.link.codes().offers().into_iter().map(|(id, exp)| json!({"id": id, "exp": exp})).collect();
        let acl = json!({
            "v": 1,
            "computerId": self.link.identity.computer_id(),
            "ver": state.acl_ver,
            "devices": devices,
            "offers": offers,
        })
        .to_string();
        let msg = json!({"t": "acl", "d": b64(acl.as_bytes()), "sig": b64(&self.link.identity.sign(acl.as_bytes()))});
        self.send(&msg).await
    }

    async fn link_out(&mut self, link_id: String, out: Out) -> Result<()> {
        let msg = match out {
            Out::Msg(m) => json!({"t": "data", "link": link_id, "m": m}),
            Out::Close(code, reason) => {
                self.links.remove(&link_id);
                json!({"t": "close", "link": link_id, "code": code, "reason": reason})
            }
        };
        self.send(&msg).await
    }

    async fn on_message(&mut self, text: &str) -> Result<()> {
        let v: Value = serde_json::from_str(text).unwrap_or_default();
        match v["t"].as_str().unwrap_or_default() {
            "open" => {
                let (Some(link_id), Some(dk)) = (v["link"].as_str(), v["dk"].as_str()) else { return Ok(()) };
                let (in_tx, incoming) = mpsc::channel(LINK_BUFFER);
                let (outgoing, out_rx) = mpsc::channel::<Out>(64);
                self.links.insert(link_id.to_owned(), in_tx);
                let id = link_id.to_owned();
                self.outs.push(
                    futures::stream::unfold(out_rx, |mut rx| async move { rx.recv().await.map(|out| (out, rx)) })
                        .map(move |out| (id.clone(), out))
                        .boxed(),
                );
                let opened = Opened { dk: dk.to_owned(), pair: v["pair"].as_bool().unwrap_or(false) };
                let source = format!("link:{link_id}");
                tokio::spawn(channel::run(self.link.clone(), Transport { incoming, outgoing }, source, Some(opened)));
            }
            "data" => {
                let link_id = v["link"].as_str().unwrap_or_default();
                let Some(tx) = self.links.get(link_id) else { return Ok(()) };
                let m = if v["m"].is_object() { v["m"].clone() } else { Value::Null };
                if tx.try_send(m).is_err() {
                    // A full or finished link: the phone reconnects.
                    self.links.remove(link_id);
                    let msg = json!({"t": "close", "link": link_id, "code": 4008, "reason": "rateLimited"});
                    self.send(&msg).await?;
                }
            }
            "close" => {
                if let Some(link_id) = v["link"].as_str() {
                    self.links.remove(link_id);
                }
            }
            "mbox.item" => {
                let ack = mailbox_item(self.link, &v).await;
                self.send(&ack).await?;
            }
            "acl.ok" => {
                if !self.ready {
                    self.ready = true;
                    self.send(&json!({"t": "ready"})).await?;
                    self.status.send_modify(|s| {
                        s.connected = true;
                        s.last_error = None;
                    });
                }
            }
            "error" => {
                let code = v["code"].as_str().unwrap_or_default();
                if !matches!(code, "staleVersion" | "badAcl") {
                    return Ok(());
                }
                if self.retried {
                    bail!("the relay refused this computer's ACL ({code})");
                }
                // The relay has a newer version than this computer (its state was reset): jump past it.
                self.retried = true;
                let mut state = load_state(self.dir);
                state.acl_ver = state.acl_ver.max(v["ver"].as_i64().unwrap_or(0));
                save_state(self.dir, &state)?;
                self.publish_acl().await?;
            }
            _ => {}
        }
        Ok(())
    }
}

/// Resolves once the link stops.
async fn stopped(closing: &mut watch::Receiver<bool>) {
    let _ = closing.wait_for(|stopped| *stopped).await;
}

/// One queued send (§6.4, §7.7): checked, opened and handed to the backend as `send`.
async fn mailbox_item(link: &Arc<Link>, item: &Value) -> Value {
    let seq = item["seq"].clone();
    match deliver(link, item).await {
        Ok(()) => json!({"t": "mbox.ack", "seq": seq, "ok": true}),
        Err(code) => json!({"t": "mbox.ack", "seq": seq, "ok": false, "code": code}),
    }
}

async fn deliver(link: &Arc<Link>, item: &Value) -> Result<(), &'static str> {
    let from = item["from"].as_str().unwrap_or_default();
    let nonce = item["nonce"].as_str().unwrap_or_default();
    let device: Device = link.devices.get(from).ok_or("unauthorized")?;
    let dk = crypto::unb64_n::<32>(from).map_err(|_| "invalid")?;
    let blob = item["d"].as_str().and_then(|d| crypto::unb64(d).ok()).ok_or("invalid")?;
    let inner = crypto::open_mailbox(link.identity.box_secret(), &link.identity.cid_raw(), &dk, nonce, &blob)
        .map_err(|_| "invalid")?;
    let v: Value = serde_json::from_slice(&inner).map_err(|_| "invalid")?;
    if v["m"] != "send" || v["b"]["clientNonce"] != nonce {
        return Err("invalid");
    }
    let ts = v["ts"].as_i64().unwrap_or(0);
    if now_ms() - ts > MAILBOX_MAX_AGE_MS {
        return Err("invalid");
    }
    match link.backend.call(&device, "send", v["b"].clone()).await {
        Ok(_) => Ok(()),
        Err(e) if e.status == 404 => Err("unknownBot"),
        Err(_) => Err("invalid"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signs_for_the_public_host() {
        assert_eq!(authority("https://Relay.Example.com").unwrap(), "relay.example.com");
        assert_eq!(authority("https://relay.example.com:443/").unwrap(), "relay.example.com");
        assert_eq!(authority("http://127.0.0.1:8787").unwrap(), "127.0.0.1:8787");
        assert!(authority("ftp://x").is_err());
        assert_eq!(socket_url("https://r.example.com/").unwrap(), "wss://r.example.com/v1/relay/host?v=1");
        assert_eq!(socket_url("http://127.0.0.1:8787").unwrap(), "ws://127.0.0.1:8787/v1/relay/host?v=1");
    }
}
