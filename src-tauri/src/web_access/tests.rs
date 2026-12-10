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
    let parsed: WebEvent = serde_json::from_str(r#"{"type":"session","sessionId":"s2"}"#).unwrap();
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
                Ok(json!({"kind":"chunked","transfer":"t1","length":raw.encode_utf16().count()}))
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
            "git.worktrees" => Ok(json!([{"path":"/repo-copy","branch":"feature","isMain":false}])),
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
    let limited = engine_action(&mut engine, "session", json!({"id":"s1","limit":"1"})).unwrap();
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
        command["type"] == "queue" && command["intent"] == "plan" && command["text"] == "Plan next"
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
