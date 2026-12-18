use std::sync::Mutex;

use serde_json::{json, Value};

use super::api::{self, ApiRequest, ApiResponse, Bridge, Route};
use super::portal::{self, Portal, Refusal, FAILURE_WINDOW_MS, MAX_FAILURES};
use super::store::{self, MemberInput};
use super::*;

const DAY_MS: u64 = 86_400_000;
/// 2026-12-18 12:00 UTC.
pub(super) const NOON: u64 = 1_797_595_200_000;

/// Records every relay; answers with `reply`.
type Reply = Box<dyn Fn(&str) -> Result<Value, Refusal> + Send + Sync>;

pub(super) struct FakeBridge {
    calls: Mutex<Vec<(String, Value)>>,
    reply: Reply,
}

impl FakeBridge {
    pub(super) fn ok() -> Self {
        Self::with(|action| match action {
            "team.createChat" => Ok(json!({"sessionId": "chat-new"})),
            "team.me" => Ok(json!({"irgats": [{"id": "support"}]})),
            _ => Ok(json!({"done": true})),
        })
    }

    fn failing() -> Self {
        Self::with(|_| Err(Refusal::new(503, "window closed")))
    }

    fn with(reply: impl Fn(&str) -> Result<Value, Refusal> + Send + Sync + 'static) -> Self {
        Self {
            calls: Mutex::default(),
            reply: Box::new(reply),
        }
    }

    pub(super) fn actions(&self) -> Vec<String> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .map(|(a, _)| a.clone())
            .collect()
    }
}

impl Bridge for FakeBridge {
    fn relay(&self, action: &str, input: Value) -> Result<Value, Refusal> {
        self.calls.lock().unwrap().push((action.into(), input));
        (self.reply)(action)
    }
}

pub(super) fn input(name: &str, irgats: &[&str], limit: u32) -> MemberInput {
    serde_json::from_value(json!({
        "name": name,
        "allowedIrgatIds": irgats,
        "accessLevel": "standard",
        "approvalPolicy": "ask_boss",
        "dailyMessageLimit": limit,
    }))
    .unwrap()
}

pub(super) fn portal() -> (tempfile::TempDir, Portal) {
    let dir = tempfile::tempdir().unwrap();
    let portal = Portal::open(dir.path().to_path_buf());
    portal.set_clock(NOON);
    (dir, portal)
}

pub(super) fn request(method: &str, path: &str, session: Option<&str>, body: Value) -> ApiRequest {
    ApiRequest {
        method: method.into(),
        path: path.into(),
        session: session.map(str::to_string),
        client: "203.0.113.7".into(),
        same_origin: true,
        body: if body.is_null() {
            Vec::new()
        } else {
            body.to_string().into_bytes()
        },
        ..ApiRequest::default()
    }
}

pub(super) fn login(portal: &Portal, code: &str) -> ApiResponse {
    let bridge = FakeBridge::ok();
    api::handle(
        portal,
        &bridge,
        request("POST", "/api/login", None, json!({"code": code})),
    )
}

pub(super) fn cookie_token(response: &ApiResponse) -> String {
    let cookie = response.set_cookie.as_deref().unwrap();
    api::cookie_value(cookie.split(';').next().unwrap())
        .unwrap()
        .to_string()
}

#[test]
fn codes_are_salted_hashes_verified_in_any_typed_form() {
    let code = store::new_code().unwrap();
    assert!(code.starts_with("IRG-") && code.len() == 18, "{code}");
    let first = store::hash_code(&code).unwrap();
    let second = store::hash_code(&code).unwrap();
    assert_ne!(first, second, "each hash gets its own salt");
    assert!(first.starts_with("v2:1000:") && !first.contains(&code[4..8]));
    // Hashes written before the KDF still verify.
    assert!(store::verify_code(&code, &store::hash_code_v1(&code)));
    assert!(
        !store::verify_code(&code, "v2:99999999:00:00"),
        "rounds are bounded"
    );
    assert!(store::verify_code(&code, &first));
    assert!(store::verify_code(
        &code.to_lowercase().replace('-', " "),
        &first
    ));
    assert!(store::verify_code(&code[4..], &first));
    assert!(!store::verify_code("IRG-0000-0000-0000", &first));
    assert!(!store::verify_code(&code, "v1:zz:00"));
    assert!(!store::verify_code(&code, "plain"));
    assert_eq!(
        store::canonical_code("irg-o1l1-AAAA-BBBB").as_deref(),
        Some("0111AAAABBBB")
    );
    assert!(store::same_bytes(b"abc", b"abc") && !store::same_bytes(b"abc", b"abd"));
    assert_eq!(store::code_hint("IRG-A7K2-XXXX-YYYY"), "IRG-A7K2…");
}

#[test]
fn rotating_a_code_ends_the_old_code_and_its_cookies() {
    let (_dir, portal) = portal();
    let (member, old_code) = portal
        .create(input("Ahmet (Destek)", &["support"], 50))
        .unwrap();
    let signed_in = login(&portal, &old_code);
    assert_eq!(signed_in.status, 200);
    let cookie = signed_in.set_cookie.clone().unwrap();
    assert!(
        cookie.contains("HttpOnly")
            && cookie.contains("SameSite=Lax")
            && !cookie.contains("Secure")
    );
    let token = cookie_token(&signed_in);
    assert!(portal.authenticate(Some(&token)).is_ok());

    let (_, new_code) = portal.rotate(&member.id).unwrap();
    assert_eq!(portal.authenticate(Some(&token)).unwrap_err().status, 401);
    assert_eq!(login(&portal, &old_code).status, 401);
    assert_eq!(login(&portal, &new_code).status, 200);
}

#[test]
fn secure_cookie_behind_https_and_logout_clears_it() {
    let (_dir, portal) = portal();
    let (_, code) = portal.create(input("A", &[], 0)).unwrap();
    let bridge = FakeBridge::ok();
    let mut req = request("POST", "/api/login", None, json!({"code": code}));
    req.https = true;
    let response = api::handle(&portal, &bridge, req);
    assert!(response
        .set_cookie
        .as_deref()
        .unwrap()
        .ends_with("; Secure"));
    let token = cookie_token(&response);
    let out = api::handle(
        &portal,
        &bridge,
        request("POST", "/api/logout", Some(&token), Value::Null),
    );
    assert!(out.set_cookie.unwrap().contains("Max-Age=0"));
    assert_eq!(portal.authenticate(Some(&token)).unwrap_err().status, 401);
}

#[test]
fn login_is_rate_limited_after_five_failures() {
    let (_dir, portal) = portal();
    let (_, code) = portal.create(input("A", &[], 0)).unwrap();
    for _ in 0..MAX_FAILURES {
        assert_eq!(login(&portal, "IRG-0000-0000-0000").status, 401);
    }
    let blocked = login(&portal, &code);
    assert_eq!(blocked.status, 429, "even the right code waits");
    assert!(blocked.retry_after.is_some_and(|s| (1..=60).contains(&s)));
    // Another visitor is not held up.
    let bridge = FakeBridge::ok();
    let mut other = request("POST", "/api/login", None, json!({"code": code}));
    other.client = "198.51.100.1".into();
    assert_eq!(api::handle(&portal, &bridge, other).status, 200);
    portal.set_clock(NOON + FAILURE_WINDOW_MS);
    assert_eq!(login(&portal, &code).status, 200);
}

#[test]
fn client_key_prefers_cloudflare_and_origin_must_match() {
    let loopback = Some("127.0.0.1".parse().unwrap());
    assert_eq!(
        http::client_key(Some(" 203.0.113.9 "), loopback),
        "203.0.113.9"
    );
    assert_eq!(http::client_key(Some("not-an-ip"), loopback), "127.0.0.1");
    assert!(http::same_origin(None, Some("ekip.turel.se")));
    assert!(http::same_origin(
        Some("https://ekip.turel.se"),
        Some("ekip.turel.se")
    ));
    assert!(!http::same_origin(
        Some("https://evil.example"),
        Some("ekip.turel.se")
    ));
    let (_dir, portal) = portal();
    let mut forged = request("POST", "/api/login", None, json!({"code": "x"}));
    forged.same_origin = false;
    assert_eq!(api::handle(&portal, &FakeBridge::ok(), forged).status, 403);
}

#[test]
fn revoked_and_expired_members_are_refused_at_login_and_with_cookies() {
    let (_dir, portal) = portal();
    let (revoked, revoked_code) = portal.create(input("R", &[], 0)).unwrap();
    let token = cookie_token(&login(&portal, &revoked_code));
    portal.revoke(&revoked.id).unwrap();
    assert_eq!(portal.authenticate(Some(&token)).unwrap_err().status, 401);
    assert_eq!(login(&portal, &revoked_code).status, 401);

    let mut expiring = input("E", &[], 0);
    expiring.expires_at = Some(NOON + 1000);
    let (_, code) = portal.create(expiring).unwrap();
    let token = cookie_token(&login(&portal, &code));
    let bridge = FakeBridge::ok();
    portal.set_clock(NOON + 1000);
    let me = api::handle(
        &portal,
        &bridge,
        request("GET", "/api/me", Some(&token), Value::Null),
    );
    assert_eq!(me.status, 403);
    assert_eq!(login(&portal, &code).status, 401);
    assert!(bridge.actions().is_empty());
}

#[test]
fn foreign_chats_and_irgats_are_refused_before_the_bridge() {
    let (_dir, portal) = portal();
    let (ahmet, code) = portal.create(input("Ahmet", &["support"], 10)).unwrap();
    let (other, _) = portal.create(input("Other", &["sales"], 10)).unwrap();
    portal.add_session(&other.id, "chat-of-other").unwrap();
    let token = cookie_token(&login(&portal, &code));
    let bridge = FakeBridge::ok();
    let call = |method: &str, path: &str, body: Value| {
        api::handle(&portal, &bridge, request(method, path, Some(&token), body)).status
    };
    assert_eq!(call("GET", "/api/chats/chat-of-other", Value::Null), 403);
    assert_eq!(
        call(
            "POST",
            "/api/chats/chat-of-other/send",
            json!({"text": "hi"})
        ),
        403
    );
    assert_eq!(
        call(
            "POST",
            "/api/chats",
            json!({"irgatId": "sales", "text": "hi"})
        ),
        403
    );
    assert!(bridge.actions().is_empty());
    assert_eq!(portal.member(&ahmet.id).unwrap().messages_today, 0);

    assert_eq!(
        call(
            "POST",
            "/api/chats",
            json!({"irgatId": "support", "text": "hi"})
        ),
        200
    );
    assert_eq!(portal.member(&ahmet.id).unwrap().session_ids, ["chat-new"]);
    assert_eq!(call("GET", "/api/chats/chat-new", Value::Null), 200);
    assert_eq!(
        call("POST", "/api/chats/chat-new/send", json!({"text": "again"})),
        200
    );
    assert_eq!(
        bridge.actions(),
        ["team.createChat", "team.chat", "team.send"]
    );
    let (_, sent) = bridge.calls.lock().unwrap()[2].clone();
    assert_eq!(sent["memberName"], "Ahmet");
    assert_eq!(sent["allowedIrgatIds"], json!(["support"]));
}

#[test]
fn unknown_routes_are_not_found_and_api_needs_a_session() {
    let (_dir, portal) = portal();
    let bridge = FakeBridge::ok();
    for (method, path) in [
        ("GET", "/api/overview"),
        ("POST", "/api/me"),
        ("GET", "/api/chats/a/b"),
        ("GET", "/api/chats/../x"),
        ("DELETE", "/api/chats"),
    ] {
        let reply = api::handle(&portal, &bridge, request(method, path, None, Value::Null));
        assert_eq!(reply.status, 404, "{method} {path}");
    }
    for (method, path) in [
        ("GET", "/api/me"),
        ("GET", "/api/chats"),
        ("POST", "/api/upload"),
    ] {
        let reply = api::handle(
            &portal,
            &bridge,
            request(method, path, Some("forged"), Value::Null),
        );
        assert_eq!(reply.status, 401, "{method} {path}");
    }
    assert_eq!(api::route("GET", "/api/events"), Some(Route::Events));
    assert_eq!(http::static_path("/"), Some("/team.html".into()));
    assert_eq!(
        http::static_path("/assets/team-abc.js"),
        Some("/assets/team-abc.js".into())
    );
    assert_eq!(http::static_path("/index.html"), None);
    assert_eq!(http::static_path("/assets/../secrets"), None);
    assert!(bridge.actions().is_empty());
}

#[test]
fn me_merges_rust_quota_over_the_bridge_answer() {
    let (_dir, portal) = portal();
    let (_, code) = portal.create(input("Ahmet", &["support"], 7)).unwrap();
    let token = cookie_token(&login(&portal, &code));
    let bridge =
        FakeBridge::with(|_| Ok(json!({"irgats": [], "member": {"dailyMessageLimit": 999}})));
    let me = api::handle(
        &portal,
        &bridge,
        request("GET", "/api/me", Some(&token), Value::Null),
    );
    assert_eq!(me.body["result"]["member"]["dailyMessageLimit"], 7);
    assert_eq!(me.body["result"]["member"]["accessLevel"], "standard");
    assert!(me.body["result"]["member"].get("codeHash").is_none());
}

#[test]
fn daily_quota_is_enforced_rolled_back_and_reset_each_day() {
    let (_dir, portal) = portal();
    let (member, code) = portal.create(input("Q", &["support"], 2)).unwrap();
    portal.add_session(&member.id, "chat-1").unwrap();
    let token = cookie_token(&login(&portal, &code));
    let send = |bridge: &FakeBridge| {
        api::handle(
            &portal,
            bridge,
            request(
                "POST",
                "/api/chats/chat-1/send",
                Some(&token),
                json!({"text": "hi"}),
            ),
        )
        .status
    };
    let create = |bridge: &FakeBridge| {
        let body = json!({"irgatId": "support", "text": "hi"});
        api::handle(
            &portal,
            bridge,
            request("POST", "/api/chats", Some(&token), body),
        )
        .status
    };
    let used = || portal.member(&member.id).unwrap().messages_today;

    assert_eq!(send(&FakeBridge::failing()), 503);
    assert_eq!(create(&FakeBridge::failing()), 503);
    let no_id = FakeBridge::with(|_| Ok(json!({})));
    assert_eq!(create(&no_id), 502);
    assert_eq!(used(), 0, "failed sends give their reservation back");
    assert_eq!(portal.member(&member.id).unwrap().session_ids, ["chat-1"]);

    let ok = FakeBridge::ok();
    assert_eq!(send(&ok), 200);
    assert_eq!(send(&ok), 200);
    assert_eq!(send(&ok), 429);
    assert_eq!(create(&ok), 429);
    assert_eq!(ok.actions().len(), 2);
    assert_eq!(used(), 2);

    // Kept in use overnight, so the session outlives its idle limit.
    for hours in [11, 22] {
        portal.set_clock(NOON + hours * DAY_MS / 24);
        assert!(portal.authenticate(Some(&token)).is_ok());
    }
    portal.set_clock(NOON + DAY_MS);
    assert_eq!(send(&ok), 200);
    let member = portal.member(&member.id).unwrap();
    assert_eq!(
        (member.messages_today, member.messages_today_date.as_str()),
        (1, "2026-12-19")
    );
}

#[test]
fn sessions_end_when_idle_or_old_and_are_capped_per_member() {
    use super::portal::{MAX_MEMBER_SESSIONS, SESSION_IDLE_MS, SESSION_MAX_MS};
    let (_dir, portal) = portal();
    let (_, code) = portal.create(input("S", &[], 0)).unwrap();
    let idle = cookie_token(&login(&portal, &code));
    portal.set_clock(NOON + SESSION_IDLE_MS);
    assert_eq!(portal.authenticate(Some(&idle)).unwrap_err().status, 401);

    let busy = cookie_token(&login(&portal, &code));
    let start = NOON + SESSION_IDLE_MS;
    let mut at = start;
    while at + SESSION_IDLE_MS / 2 < start + SESSION_MAX_MS {
        at += SESSION_IDLE_MS / 2;
        portal.set_clock(at);
        assert!(
            portal.authenticate(Some(&busy)).is_ok(),
            "use keeps it alive"
        );
    }
    portal.set_clock(start + SESSION_MAX_MS);
    assert_eq!(portal.authenticate(Some(&busy)).unwrap_err().status, 401);

    let (_, other_code) = portal.create(input("Other", &[], 0)).unwrap();
    let other = cookie_token(&login(&portal, &other_code));
    let first = cookie_token(&login(&portal, &code));
    for step in 1..=MAX_MEMBER_SESSIONS as u64 {
        portal.set_clock(start + SESSION_MAX_MS + step);
        login(&portal, &code);
    }
    assert!(
        portal.authenticate(Some(&first)).is_err(),
        "oldest own session ends"
    );
    assert!(
        portal.authenticate(Some(&other)).is_ok(),
        "other members keep theirs"
    );
}

#[test]
fn a_rotating_guesser_is_held_by_subnet_without_locking_everyone_out() {
    use super::portal::MAX_SUBNET_FAILURES;
    let (_dir, portal) = portal();
    let (_, code) = portal.create(input("A", &[], 0)).unwrap();
    let bridge = FakeBridge::ok();
    let attempt = |client: String, code: &str| {
        let mut req = request("POST", "/api/login", None, json!({"code": code}));
        req.client = client;
        api::handle(&portal, &bridge, req).status
    };
    for i in 0..MAX_SUBNET_FAILURES {
        assert_eq!(
            attempt(format!("203.0.113.{}", i + 1), "IRG-0000-0000-0000"),
            401
        );
    }
    assert_eq!(attempt("203.0.113.250".into(), &code), 429);
    assert_eq!(attempt("198.51.100.9".into(), &code), 200);
    assert_eq!(portal::subnet("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2::/64");
}
