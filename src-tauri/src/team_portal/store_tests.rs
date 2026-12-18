//! Persistence, settings, uploads, events and the tunnel.

use serde_json::{json, Value};

use super::api;
use super::portal::Portal;
use super::store::{self, TeamAccessLevel, TeamApprovalPolicy};
use super::tests::{cookie_token, input, login, portal, request, FakeBridge};
use super::*;

#[test]
fn a_members_chat_list_keeps_the_newest_within_its_cap() {
    let (_dir, portal) = portal();
    let (member, _) = portal.create(input("C", &[], 0)).unwrap();
    let cap = super::portal::MAX_MEMBER_CHATS;
    for n in 0..cap + 3 {
        portal
            .add_session(&member.id, &format!("chat-{n}"))
            .unwrap();
    }
    let ids = &portal.list()[0].session_ids;
    assert_eq!(ids.len(), cap);
    assert_eq!(ids[0], "chat-3");
    assert_eq!(ids[cap - 1], format!("chat-{}", cap + 2));
}

#[test]
fn unlimited_quota_never_blocks() {
    let (_dir, portal) = portal();
    let (member, _) = portal.create(input("U", &[], 0)).unwrap();
    for _ in 0..200 {
        assert!(portal.reserve(&member.id).is_ok());
    }
}

#[test]
fn members_and_config_round_trip_and_the_token_never_leaks() {
    let dir = tempfile::tempdir().unwrap();
    let portal = Portal::open(dir.path().to_path_buf());
    let (created, code) = portal
        .create(input("  Ahmet (Destek)  ", &["a", "a", "b"], 5))
        .unwrap();
    assert_eq!(created.name, "Ahmet (Destek)");
    assert_eq!(created.allowed_irgat_ids, ["a", "b"]);
    let raw = std::fs::read_to_string(dir.path().join(store::MEMBERS_FILE)).unwrap();
    assert!(raw.contains("codeHash") && !raw.contains(&code));
    let listed = serde_json::to_string(&portal.list()).unwrap();
    assert!(!listed.contains("codeHash") && !listed.contains(&code));

    let reopened = Portal::open(dir.path().to_path_buf());
    let member = reopened.member(&created.id).unwrap();
    assert_eq!(member.access_level, TeamAccessLevel::Standard);
    assert_eq!(member.approval_policy, TeamApprovalPolicy::AskBoss);
    assert!(store::verify_code(&code, &member.code_hash));

    // Older files without the newer fields still load.
    std::fs::write(
        dir.path().join(store::MEMBERS_FILE),
        r#"{"members":[{"id":"x","name":"Old"}]}"#,
    )
    .unwrap();
    let old = Portal::open(dir.path().to_path_buf()).member("x").unwrap();
    assert_eq!(old.daily_message_limit, store::DEFAULT_DAILY_LIMIT);
    assert!(!old.revoked && old.session_ids.is_empty());

    let secret = &"fake-tunnel-token".repeat(3);
    let saved = save_config(
        dir.path(),
        ConfigInput {
            enabled: Some(true),
            public_url: Some("https://ekip.turel.se/".into()),
            tunnel_token: Some(secret.into()),
            ..ConfigInput::default()
        },
    )
    .unwrap();
    assert_eq!(saved.public_url, "https://ekip.turel.se");
    assert_eq!(store::read_config(dir.path()), saved);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(store::token_path(dir.path()))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    let host = TeamPortal {
        portal: Arc::new(Portal::open(dir.path().to_path_buf())),
        server: Mutex::default(),
        error: Mutex::default(),
        lifecycle: Mutex::default(),
        tunnel: tunnel::Tunnel::default(),
        pending: Pending::default(),
    };
    let views = [
        serde_json::to_string(&config_view(dir.path())).unwrap(),
        serde_json::to_string(&host.status()).unwrap(),
    ];
    for view in views {
        assert!(
            view.contains("\"hasTunnelToken\":true") && !view.contains(secret),
            "{view}"
        );
    }
    save_config(
        dir.path(),
        ConfigInput {
            clear_tunnel_token: true,
            ..ConfigInput::default()
        },
    )
    .unwrap();
    assert!(!store::has_tunnel_token(dir.path()));
}

#[test]
fn config_refuses_the_web_access_port_and_bad_urls() {
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(store::read_config(dir.path()).port, store::DEFAULT_PORT);
    let port = |port| ConfigInput {
        port: Some(port),
        ..ConfigInput::default()
    };
    assert!(save_config(dir.path(), port(crate::web_access::PORT)).is_err());
    assert!(
        save_config(dir.path(), port(47621)).is_err(),
        "the MCP server's port"
    );
    assert!(save_config(dir.path(), port(80)).is_err());
    let url = ConfigInput {
        public_url: Some("javascript:alert(1)".into()),
        ..ConfigInput::default()
    };
    assert!(save_config(dir.path(), url).is_err());
    assert!(!dir.path().join(store::CONFIG_FILE).exists());
}

#[test]
fn member_input_is_validated() {
    assert!(input("", &[], 0).validated().is_err());
    assert!(input(&"x".repeat(81), &[], 0).validated().is_err());
    assert!(input(&"ş".repeat(80), &[], 0).validated().is_ok());
    assert!(input("ok", &[""], 0).validated().is_err());
}

#[test]
fn uploads_are_bounded_sanitized_and_kept_per_member() {
    let (_dir, portal) = portal();
    let (ahmet, code) = portal.create(input("A", &["support"], 0)).unwrap();
    let (other, _) = portal.create(input("B", &[], 0)).unwrap();
    let token = cookie_token(&login(&portal, &code));
    let bridge = FakeBridge::ok();
    let mut upload = request("POST", "/api/upload", Some(&token), Value::Null);
    upload.body = b"hello".to_vec();
    upload.file_name = Some("../../etc/.passwd".into());
    upload.content_type = Some("text/plain; charset=utf-8".into());
    let reply = api::handle(&portal, &bridge, upload);
    assert_eq!(reply.status, 200, "{:?}", reply.body);
    let result = &reply.body["result"];
    assert_eq!(
        (result["name"].as_str(), result["mime"].as_str()),
        (Some("passwd"), Some("text/plain"))
    );
    let id = result["uploadId"].as_str().unwrap();
    let path = api::find_upload(&portal.uploads, &ahmet.id, id).unwrap();
    assert!(path.starts_with(portal.uploads.join(&ahmet.id)));
    assert_eq!(std::fs::read(path).unwrap(), b"hello");
    assert!(api::find_upload(&portal.uploads, &other.id, id).is_none());
    assert!(api::find_upload(&portal.uploads, &ahmet.id, "../x").is_none());

    let mut big = request("POST", "/api/upload", Some(&token), Value::Null);
    big.body = vec![0; api::MAX_UPLOAD_BYTES + 1];
    assert_eq!(api::handle(&portal, &bridge, big).status, 413);

    portal.add_session(&ahmet.id, "chat-1").unwrap();
    let send = |files: Value| {
        let body = json!({"text": "see file", "files": files});
        api::handle(
            &portal,
            &bridge,
            request("POST", "/api/chats/chat-1/send", Some(&token), body),
        )
        .status
    };
    assert_eq!(send(json!(["0123456789abcdef0123456789abcdef"])), 400);
    assert_eq!(send(json!([id])), 200);
    assert_eq!(api::safe_file_name("..."), "file");
}

#[test]
fn notify_reaches_only_the_named_members_and_sign_out_closes_streams() {
    let (_dir, portal) = portal();
    let a = portal.events.subscribe("a");
    let b = portal.events.subscribe("b");
    assert_eq!(
        portal.events.notify(&["a".into()], r#"{"type":"chats"}"#),
        1
    );
    assert_eq!(&*a.rx.try_recv().unwrap(), r#"{"type":"chats"}"#);
    assert!(b.rx.try_recv().is_err());
    portal.sign_out_member("a");
    assert!(matches!(
        a.rx.try_recv(),
        Err(std::sync::mpsc::TryRecvError::Disconnected)
    ));
    assert!(valid_kind("chat.updated") && !valid_kind("a b") && !valid_kind(""));
}

#[test]
fn tunnel_logs_are_redacted_and_classified() {
    let token = &"fake-token".repeat(3);
    let line =
        format!("2026 ERR failed token={token} key=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOP");
    let shown = tunnel::redact(&line, token);
    assert!(
        !shown.contains(token) && !shown.contains("abcdefghijklmnop"),
        "{shown}"
    );
    assert_eq!(
        tunnel::classify("INF Registered tunnel connection connIndex=0"),
        Some(tunnel::TunnelState::Running)
    );
    assert_eq!(
        tunnel::classify("2026 ERR Unable to reach the origin"),
        Some(tunnel::TunnelState::Error)
    );
    assert_eq!(tunnel::classify("INF Starting tunnel"), None);
}

#[cfg(unix)]
#[test]
fn tunnel_gets_the_token_by_environment_only_and_stops_cleanly() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let args_file = dir.path().join("args");
    let script = dir.path().join("cloudflared");
    std::fs::write(
        &script,
        format!(
            "#!/bin/sh\necho \"$*\" > '{}'\necho \"INF Registered tunnel connection\" >&2\n\
             echo \"x ERR bad token=$TUNNEL_TOKEN\" >&2\nexec sleep 30\n",
            args_file.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let token = "SECRET-TOKEN-123";
    let tunnel = tunnel::Tunnel::default();
    tunnel.start_with(&script, token).unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while tunnel.status().error.is_none() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    let status = tunnel.status();
    assert_eq!(status.state, tunnel::TunnelState::Running);
    let error = status.error.unwrap();
    assert!(
        error.contains("[redacted]") && !error.contains(token),
        "{error}"
    );
    let args = std::fs::read_to_string(&args_file).unwrap();
    assert_eq!(args.trim(), "tunnel --no-autoupdate run");
    tunnel.stop();
    assert_eq!(tunnel.status().state, tunnel::TunnelState::Stopped);
}

#[test]
fn uploads_keep_within_the_member_budget_oldest_first() {
    let dir = tempfile::tempdir().unwrap();
    let now = store::now_ms();
    for name in ["a", "b", "c"] {
        std::fs::write(dir.path().join(name), vec![0u8; 10]).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(15));
    }
    // Room for one more file of the full budget means everything goes.
    api::make_room(dir.path(), now, api::MAX_MEMBER_UPLOAD_BYTES as usize - 15);
    let left: Vec<_> = std::fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    assert_eq!(left, ["c"], "the oldest went first");
}

#[test]
fn a_bad_tunnel_token_saves_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let bad = ConfigInput {
        enabled: Some(true),
        tunnel_token: Some("has a space".into()),
        ..ConfigInput::default()
    };
    assert!(save_config(dir.path(), bad).is_err());
    assert!(!dir.path().join(store::CONFIG_FILE).exists());
    assert!(!store::has_tunnel_token(dir.path()));
}

#[test]
fn deleting_a_member_removes_their_uploads_and_calls_are_capped_per_member() {
    use super::portal::MEMBER_CALLS;
    let (_dir, portal) = portal();
    let (member, _) = portal.create(input("D", &[], 0)).unwrap();
    let folder = portal.uploads.join(&member.id);
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("x"), b"1").unwrap();

    let held: Vec<_> = (0..MEMBER_CALLS)
        .map(|_| portal.member_slot(&member.id, false).unwrap())
        .collect();
    assert!(portal.member_slot(&member.id, false).is_none());
    assert!(
        portal.member_slot(&member.id, true).is_some(),
        "streams count apart"
    );
    assert!(portal.member_slot("someone-else", false).is_some());
    drop(held);
    assert!(portal.member_slot(&member.id, false).is_some());

    portal.delete(&member.id).unwrap();
    assert!(!folder.exists());
}

#[test]
fn logins_run_one_per_client_within_a_small_total() {
    use super::portal::LOGINS_AT_ONCE;
    let (_dir, portal) = portal();
    let first = portal.login_slot("203.0.113.1").unwrap();
    assert!(
        portal.login_slot("203.0.113.1").is_none(),
        "one at a time per client"
    );
    let others: Vec<_> = (2..=LOGINS_AT_ONCE)
        .map(|i| portal.login_slot(&format!("203.0.113.{i}")).unwrap())
        .collect();
    assert!(
        portal.login_slot("198.51.100.1").is_none(),
        "total is capped"
    );
    drop((first, others));
    assert!(portal.login_slot("203.0.113.1").is_some());
}

#[test]
fn a_stream_check_does_not_keep_an_idle_session_alive() {
    use super::portal::SESSION_IDLE_MS;
    let (_dir, portal) = portal();
    let (_, code) = portal.create(input("S", &[], 0)).unwrap();
    let token = cookie_token(&login(&portal, &code));
    let start = super::tests::NOON;
    portal.set_clock(start + SESSION_IDLE_MS / 2);
    assert!(portal.still_valid(&token));
    portal.set_clock(start + SESSION_IDLE_MS);
    assert!(
        !portal.still_valid(&token),
        "the check did not count as use"
    );
    assert!(!portal.still_valid("forged"));
}
