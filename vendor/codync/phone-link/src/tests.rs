//! End to end over a real WebSocket: a phone written from the spec pairs, reconnects,
//! calls and subscribes; refusals close with the codes the app expects.

use super::*;
use crate::channel::close;
use ed25519_dalek::SigningKey;
use futures::{SinkExt as _, StreamExt as _};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use x25519_dalek::StaticSecret;

struct TestBackend {
    allow: AtomicBool,
    asked: Mutex<Vec<PairQuestion>>,
    sent: Mutex<Vec<Value>>,
}

impl Backend for TestBackend {
    fn call(&self, device: &Device, method: &str, body: Value) -> BoxFuture<'static, Result<Value, ApiError>> {
        let reply = match method {
            "echo" => Ok(json!({"device": device.name, "body": body})),
            "send" => {
                self.sent.lock().unwrap().push(body);
                Ok(json!({}))
            }
            _ => Err(ApiError::not_found(method)),
        };
        Box::pin(async move { reply })
    }

    fn subscribe(&self, _: &Device, kind: &str, body: &Value) -> Result<BoxStream<'static, Value>, ApiError> {
        if kind != "events" {
            return Err(ApiError::not_found(kind));
        }
        let since = body["since"].as_i64().unwrap_or(0);
        let events: Vec<Value> = (1..=3).map(|i| json!({"type": "entry", "rev": since + i})).collect();
        Ok(futures::stream::iter(events).boxed())
    }

    fn ask_pairing(&self, question: PairQuestion) -> BoxFuture<'static, bool> {
        self.asked.lock().unwrap().push(question);
        let allow = self.allow.load(Ordering::SeqCst);
        Box::pin(async move { allow })
    }
}

async fn start(allow: bool) -> (PhoneLink, Arc<TestBackend>, SocketAddr) {
    let backend =
        Arc::new(TestBackend { allow: AtomicBool::new(allow), asked: Mutex::default(), sent: Mutex::default() });
    let mut link = PhoneLink::open(&files::temp_dir("e2e"), "Test Mac", backend.clone()).unwrap();
    let addr = link.listen("127.0.0.1:0".parse().unwrap()).await.unwrap();
    (link, backend, addr)
}

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// The device end, as the iPhone app does it (spec §6).
struct Phone {
    key: SigningKey,
    ws: Ws,
    sealer: Option<crypto::Sealer>,
    opener: Option<crypto::Opener>,
}

/// How a channel ended: the close code and the last plaintext message (`reject`) before it.
#[derive(Debug)]
struct Closed {
    code: u16,
    plain: Value,
}

impl Phone {
    async fn connect(addr: SocketAddr, key: SigningKey) -> Self {
        let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/channel?v=1")).await.unwrap();
        Self { key, ws, sealer: None, opener: None }
    }

    fn dk(&self) -> String {
        crypto::b64(self.key.verifying_key().as_bytes())
    }

    async fn raw(&mut self) -> Result<Value, Closed> {
        loop {
            let msg = tokio::time::timeout(Duration::from_secs(5), self.ws.next()).await.expect("host answers in time");
            match msg {
                Some(Ok(Message::Text(t))) => return Ok(serde_json::from_str(t.as_str()).unwrap()),
                Some(Ok(Message::Close(frame))) => {
                    return Err(Closed { code: frame.map_or(1005, |f| u16::from(f.code)), plain: Value::Null });
                }
                Some(Ok(_)) => {}
                other => panic!("socket ended without a close: {other:?}"),
            }
        }
    }

    /// Sends `hello` and, on `welcome`, sets up the keys. Err: the reject and close.
    async fn hello(&mut self, link: &PhoneLink, pair: bool, bad_sig: bool) -> Result<(), Closed> {
        let id = &link.link.identity;
        let ek = StaticSecret::from(crypto::random::<32>());
        let ek_pub = crypto::x25519_pub(&ek);
        let n = crypto::random::<32>();
        let dk = self.key.verifying_key().to_bytes();
        let cid = id.cid_raw();
        let mut sig = crypto::sign(&self.key, &crypto::hs1_input(&cid, &dk, &ek_pub, &n));
        if bad_sig {
            sig[0] ^= 1;
        }
        let hello = json!({"t": "hello", "v": 1, "dk": self.dk(), "ek": crypto::b64(&ek_pub),
            "n": crypto::b64(&n), "sig": crypto::b64(&sig), "pair": pair});
        self.ws.send(Message::Text(hello.to_string().into())).await.unwrap();
        let w = match self.raw().await {
            Ok(w) if w["t"] == "welcome" => w,
            Ok(reject) => {
                let closed = self.raw().await.expect_err("a reject is followed by a close");
                return Err(Closed { code: closed.code, plain: reject });
            }
            Err(closed) => return Err(closed),
        };
        let ek_h: [u8; 32] = crypto::unb64_n(w["ek"].as_str().unwrap()).unwrap();
        let th = crypto::transcript_hash(&cid, &dk, &ek_pub, &n, &ek_h);
        crypto::verify(&id.sign_pub(), &th, &crypto::unb64_n(w["sig"].as_str().unwrap()).unwrap())
            .expect("welcome is signed by the host");
        let keys = crypto::channel_keys(&crypto::x25519(&ek, &ek_h).unwrap(), &th);
        self.sealer = Some(crypto::Sealer::new(keys.d2h));
        self.opener = Some(crypto::Opener::new(keys.h2d, 16 << 20));
        Ok(())
    }

    async fn send(&mut self, v: Value) {
        for f in self.sealer.as_mut().unwrap().seal(v.to_string().as_bytes()).unwrap() {
            self.ws.send(Message::Text(f.to_string().into())).await.unwrap();
        }
    }

    /// The next inner message, or how the channel ended.
    async fn recv(&mut self) -> Result<Value, Closed> {
        let mut plain = Value::Null;
        loop {
            match self.raw().await {
                Ok(f) if f["t"] == "f" => {
                    if let Some(bytes) = self.opener.as_mut().unwrap().open(&f).unwrap() {
                        return Ok(serde_json::from_slice(&bytes).unwrap());
                    }
                }
                Ok(p) => plain = p,
                Err(c) => {
                    return Err(Closed { code: c.code, plain });
                }
            }
        }
    }

    async fn call(&mut self, id: u64, m: &str, b: Value) -> Value {
        self.send(json!({"id": id, "m": m, "b": b})).await;
        self.recv().await.expect("channel stays open")
    }
}

fn new_key() -> SigningKey {
    SigningKey::from_bytes(&crypto::random())
}

/// Pairs `key` with the code from a fresh QR link; returns the `pair` answer and the close.
async fn pair(link: &PhoneLink, addr: SocketAddr, key: SigningKey) -> (Value, Closed) {
    let (_, issued) = link.pairing_link("irgatos", &[format!("http://{addr}")]);
    let mut phone = Phone::connect(addr, key).await;
    phone.hello(link, true, false).await.unwrap();
    let answer = phone.call(1, "pair", json!({"code": issued.code, "name": "Turel's iPhone", "platform": "ios"})).await;
    (answer, phone.recv().await.expect_err("the pairing channel closes"))
}

#[tokio::test(flavor = "multi_thread")]
async fn a_phone_pairs_then_calls_and_subscribes() {
    let (link, backend, addr) = start(true).await;
    let key = new_key();
    let (answer, closed) = pair(&link, addr, key.clone()).await;
    assert_eq!(answer["ok"]["computerId"], link.computer_id());
    assert_eq!(answer["ok"]["name"], "Test Mac");
    assert_eq!(closed.code, close::PAIRED);
    let asked = backend.asked.lock().unwrap().clone();
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0].name, "Turel's iPhone");
    let dk = key.verifying_key().to_bytes();
    assert_eq!(asked[0].check_code, crypto::pair_check_code(&dk, &link.link.identity.sign_pub()));
    assert_eq!(link.devices().len(), 1);

    let mut phone = Phone::connect(addr, key).await;
    phone.hello(&link, false, false).await.unwrap();
    let echo = phone.call(7, "echo", json!({"x": 1})).await;
    assert_eq!(echo, json!({"id": 7, "ok": {"device": "Turel's iPhone", "body": {"x": 1}}}));
    let missing = phone.call(8, "nope", Value::Null).await;
    assert_eq!(missing["err"]["status"], 404);
    let again = phone.call(9, "pair", json!({})).await;
    assert_eq!(again["err"]["status"], 403, "pair only on a pairing channel");

    phone.send(json!({"id": 10, "sub": "events", "b": {"since": 40, "client": "ios"}})).await;
    let mut got = vec![];
    loop {
        let v = phone.recv().await.unwrap();
        assert_eq!(v["id"], 10);
        if v["end"] == true {
            break;
        }
        got.push(v["ev"]["rev"].as_i64().unwrap());
    }
    assert_eq!(got, vec![41, 42, 43]);
    assert!(link.devices()[0].last_seen_at.is_some());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unpaired_phone_is_turned_away() {
    let (link, _, addr) = start(true).await;
    let mut phone = Phone::connect(addr, new_key()).await;
    let closed = phone.hello(&link, false, false).await.unwrap_err();
    assert_eq!(closed.code, close::UNAUTHORIZED);
    assert_eq!(closed.plain["code"], "unauthorized");
}

#[tokio::test(flavor = "multi_thread")]
async fn pairing_needs_an_open_code() {
    let (link, _, addr) = start(true).await;
    let mut phone = Phone::connect(addr, new_key()).await;
    let closed = phone.hello(&link, true, false).await.unwrap_err();
    assert_eq!(closed.code, close::PAIRING_EXPIRED);
    assert_eq!(closed.plain["code"], "pairingClosed");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_declined_phone_leaves_the_code() {
    let (link, backend, addr) = start(false).await;
    let (_, issued) = link.pairing_link("irgatos", &[]);
    let mut phone = Phone::connect(addr, new_key()).await;
    phone.hello(&link, true, false).await.unwrap();
    let answer = phone.call(1, "pair", json!({"code": issued.code, "name": "Phone", "platform": "ios"})).await;
    assert_eq!(answer["err"]["status"], 403);
    assert_eq!(answer["err"]["message"], "The computer didn't let this phone in.");
    assert_eq!(phone.recv().await.unwrap_err().code, close::UNAUTHORIZED);
    assert!(link.devices().is_empty());
    assert!(link.link.codes().valid(&issued.code), "a phone turned away doesn't spend the code");
    assert_eq!(backend.asked.lock().unwrap().len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_wrong_code_is_refused_without_asking() {
    let (link, backend, addr) = start(true).await;
    link.pairing_link("irgatos", &[]);
    let mut phone = Phone::connect(addr, new_key()).await;
    phone.hello(&link, true, false).await.unwrap();
    let answer =
        phone.call(1, "pair", json!({"code": crypto::b64(&[0u8; 16]), "name": "Phone", "platform": "ios"})).await;
    assert_eq!(answer["err"]["message"], "This pairing code expired. Show a new one on the computer.");
    assert!(backend.asked.lock().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bad_signature_is_rejected() {
    let (link, _, addr) = start(true).await;
    let key = new_key();
    pair(&link, addr, key.clone()).await;
    let mut phone = Phone::connect(addr, key).await;
    let closed = phone.hello(&link, false, true).await.unwrap_err();
    assert_eq!(closed.code, close::UNAUTHORIZED);
    assert_eq!(closed.plain["code"], "badSignature");
}

#[tokio::test(flavor = "multi_thread")]
async fn removing_a_phone_closes_its_channel() {
    let (link, _, addr) = start(true).await;
    let key = new_key();
    pair(&link, addr, key.clone()).await;
    let mut phone = Phone::connect(addr, key.clone()).await;
    phone.hello(&link, false, false).await.unwrap();
    assert!(phone.call(1, "echo", Value::Null).await.get("ok").is_some());
    assert!(link.remove_device(&crypto::b64(key.verifying_key().as_bytes())).unwrap());
    let closed = phone.recv().await.unwrap_err();
    assert_eq!(closed.code, close::REVOKED);
    assert_eq!(closed.plain["code"], "revoked");
}

#[tokio::test(flavor = "multi_thread")]
async fn only_channel_v1_upgrades() {
    let (_link, _, addr) = start(true).await;
    assert!(tokio_tungstenite::connect_async(format!("ws://{addr}/channel")).await.is_err());
    assert!(tokio_tungstenite::connect_async(format!("ws://{addr}/other?v=1")).await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn stopping_the_link_closes_open_channels() {
    let (mut link, _, addr) = start(true).await;
    let key = new_key();
    pair(&link, addr, key.clone()).await;
    let mut phone = Phone::connect(addr, key).await;
    phone.hello(&link, false, false).await.unwrap();
    assert!(phone.call(1, "echo", Value::Null).await.get("ok").is_some());
    link.stop();
    assert_eq!(phone.recv().await.unwrap_err().code, close::GOING_AWAY);
    assert!(tokio_tungstenite::connect_async(format!("ws://{addr}/channel?v=1")).await.is_err());
}

// MARK: through a relay

/// A relay to test against: `PHONE_LINK_RELAY=http://127.0.0.1:8787` and its token in
/// `PHONE_LINK_RELAY_TOKEN` (`vendor/codync/relay-worker`: `npx wrangler dev --var RELAY_TOKEN:…`).
fn test_relay() -> Option<(String, String)> {
    Some((std::env::var("PHONE_LINK_RELAY").ok()?, std::env::var("PHONE_LINK_RELAY_TOKEN").ok()?))
}

impl Phone {
    /// The phone's socket on the relay; waits until the computer is there.
    async fn through_relay(relay: &str, link: &PhoneLink, key: SigningKey, pair: Option<&str>) -> Self {
        let path = format!(
            "/v1/relay/device/{}?v=1{}",
            link.computer_id(),
            pair.map(|offer| format!("&pair={offer}")).unwrap_or_default()
        );
        let ts = crate::pairing::now_ms();
        let nonce = crypto::b64(&crypto::random::<16>());
        let input = crypto::request_sig_input("GET", &relay::authority(relay).unwrap(), &path, ts, &nonce, b"");
        let sig = crypto::request_sig_header(&key, ts, &nonce, &input);
        let url = format!("{}{path}", relay.replacen("http", "ws", 1));
        let mut req = tokio_tungstenite::tungstenite::client::IntoClientRequest::into_client_request(url).unwrap();
        req.headers_mut().insert("Codync-Sig", sig.parse().unwrap());
        let (ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
        let mut phone = Self { key, ws, sealer: None, opener: None };
        loop {
            let v = phone.raw().await.unwrap();
            if v["t"] == "presence" && v["online"] == true {
                return phone;
            }
        }
    }

    /// A send queued for while the computer is away (§6.4), sealed as the app seals it.
    fn sealed_send(&self, link: &PhoneLink, nonce: &str, bot_id: &str, text: &str) -> String {
        use chacha20poly1305::aead::{Aead, KeyInit, Payload};
        let inner = json!({"m": "send", "b": {"botId": bot_id, "text": text, "clientNonce": nonce}, "ts": crate::pairing::now_ms()}).to_string();
        let eph = StaticSecret::from(crypto::random::<32>());
        let epk = crypto::x25519_pub(&eph);
        let cid = link.link.identity.cid_raw();
        let dk = self.key.verifying_key().to_bytes();
        let shared = crypto::x25519(&eph, &link.link.identity.box_pub()).unwrap();
        let salt = [b"codync/mbox/v1".as_slice(), &cid, &dk, &epk].concat();
        let mut key = [0u8; 32];
        hkdf::Hkdf::<sha2::Sha256>::new(Some(&salt), &shared).expand(b"codync/mbox-key/v1", &mut key).unwrap();
        let ct = chacha20poly1305::ChaCha20Poly1305::new((&key).into())
            .encrypt(
                &[0u8; 12].into(),
                Payload { msg: inner.as_bytes(), aad: &[dk.as_slice(), nonce.as_bytes()].concat() },
            )
            .unwrap();
        let sig = crypto::sign(&self.key, &[b"codync/mbox/v1".as_slice(), &cid, &epk, &ct].concat());
        crypto::b64(&[epk.as_slice(), &sig, &ct].concat())
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn through_a_relay_a_phone_pairs_calls_and_leaves_mail() {
    let Some((relay_url, token)) = test_relay() else {
        eprintln!("skipped: set PHONE_LINK_RELAY and PHONE_LINK_RELAY_TOKEN");
        return;
    };
    let backend =
        Arc::new(TestBackend { allow: AtomicBool::new(true), asked: Mutex::default(), sent: Mutex::default() });
    let mut link = PhoneLink::open(&files::temp_dir("relay"), "Relay Mac", backend.clone()).unwrap();
    let config =
        relay::RelayConfig { url: relay_url.clone(), token, platform: "macos".into(), version: "2.47.0".into() };
    link.set_relay(Some(config.clone()));
    let connected = async {
        while !link.relay_status().is_some_and(|s| s.connected) {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(15), connected).await.expect("the computer joins the relay");
    assert_eq!(link.hello_fields()["cloud"], relay_url.as_str());

    // Pairing over the relay: the QR's offer lets a new phone's pairing socket in.
    let (qr, issued) = link.pairing_link("irgatos", &[]);
    assert!(qr.contains("&cloud="));
    tokio::time::sleep(Duration::from_millis(500)).await;
    let offer = crypto::offer_id(&crypto::unb64_n::<16>(&issued.code).unwrap());
    let key = new_key();
    let mut phone = Phone::through_relay(&relay_url, &link, key.clone(), Some(&offer)).await;
    phone.hello(&link, true, false).await.unwrap();
    let answer = phone.call(1, "pair", json!({"code": issued.code, "name": "Away iPhone", "platform": "ios"})).await;
    assert_eq!(answer["ok"]["computerId"], link.computer_id());
    assert_eq!(phone.recv().await.unwrap_err().code, close::PAIRED);

    // Paired: the new ACL lets it in without an offer.
    tokio::time::sleep(Duration::from_millis(500)).await;
    let mut phone = Phone::through_relay(&relay_url, &link, key.clone(), None).await;
    phone.hello(&link, false, false).await.unwrap();
    assert_eq!(phone.call(2, "echo", json!({"via": "relay"})).await["ok"]["body"], json!({"via": "relay"}));

    // The computer goes away: the phone leaves a message in the mailbox, delivered on return.
    link.set_relay(None);
    tokio::time::sleep(Duration::from_millis(500)).await;
    let mailbox_phone = {
        let path = format!("/v1/relay/device/{}?v=1", link.computer_id());
        let ts = crate::pairing::now_ms();
        let nonce = crypto::b64(&crypto::random::<16>());
        let input = crypto::request_sig_input("GET", &relay::authority(&relay_url).unwrap(), &path, ts, &nonce, b"");
        let sig = crypto::request_sig_header(&key, ts, &nonce, &input);
        let mut req = tokio_tungstenite::tungstenite::client::IntoClientRequest::into_client_request(format!(
            "{}{path}",
            relay_url.replacen("http", "ws", 1)
        ))
        .unwrap();
        req.headers_mut().insert("Codync-Sig", sig.parse().unwrap());
        tokio_tungstenite::connect_async(req).await.unwrap().0
    };
    let mut away = Phone { key: key.clone(), ws: mailbox_phone, sealer: None, opener: None };
    assert_eq!(away.raw().await.unwrap()["online"], false);
    let blob = away.sealed_send(&link, "nonce-1", "i-ada", "while you were out");
    away.ws
        .send(Message::Text(json!({"t": "mbox.put", "nonce": "nonce-1", "d": blob}).to_string().into()))
        .await
        .unwrap();
    assert_eq!(away.raw().await.unwrap()["state"], "queued");
    link.set_relay(Some(config));
    let delivered = async {
        loop {
            let v = away.raw().await.unwrap();
            if v["t"] == "mbox.delivered" {
                return v;
            }
        }
    };
    let note = tokio::time::timeout(Duration::from_secs(15), delivered).await.expect("the mail is delivered");
    assert_eq!(note["nonce"], "nonce-1");
    assert_eq!(
        backend.sent.lock().unwrap()[0],
        json!({"botId": "i-ada", "text": "while you were out", "clientNonce": "nonce-1"})
    );
}
