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
fn native_images_keep_their_mime_type() {
    assert_eq!(image_mime(b"\x89PNG\r\n\x1a\nrest"), Some("image/png"));
    assert_eq!(image_mime(&[0xff, 0xd8, 0xff, 0xdb]), Some("image/jpeg"));
    assert_eq!(image_mime(b"GIF89a-rest"), Some("image/gif"));
    assert_eq!(image_mime(b"RIFF1234WEBP-rest"), Some("image/webp"));
    assert_eq!(image_mime(b"plain text"), None);
}

#[test]
fn upload_size_excludes_base64_padding() {
    assert_eq!(encoded_size("TQ=="), 1);
    assert_eq!(encoded_size("TWE="), 2);
    assert_eq!(encoded_size("TWFU"), 3);
    assert_eq!(encoded_size(""), 0);
}

#[test]
fn unfinished_uploads_are_counted_and_expire() {
    let host = PhoneLinkHost::default();
    let mut actions = |_: &str, _: Value| unreachable!();
    for index in 0..50 {
        phone_upload(
            &host,
            &mut actions,
            json!({"uploadId":format!("upload-{index}"),"offset":0,"data":"","done":false}),
        )
        .unwrap();
    }
    assert_eq!(lock(&host.engine.state).uploads.len(), 50);
    assert_eq!(
        phone_upload(
            &host,
            &mut actions,
            json!({"uploadId":"overflow","offset":0,"data":"","done":false}),
        )
        .unwrap_err()
        .status,
        429
    );
    for upload in lock(&host.engine.state).uploads.values_mut() {
        upload.at = 0;
    }
    phone_upload(
        &host,
        &mut actions,
        json!({"uploadId":"fresh","offset":0,"data":"","done":false}),
    )
    .unwrap();
    assert_eq!(lock(&host.engine.state).uploads.len(), 1);
}

#[test]
fn relay_addresses_are_parsed_not_prefix_matched() {
    assert_eq!(
        relay_address(" https://relay.example.com/ ").unwrap(),
        "https://relay.example.com"
    );
    assert_eq!(relay_address("").unwrap(), "");
    assert!(relay_address("http://127.0.0.1:8787").is_ok());
    for same in ["http://[0:0:0:0:0:0:0:1]:8787/", "http://[::1]:8787"] {
        assert_eq!(relay_address(same).unwrap(), "http://[::1]:8787", "{same}");
    }
    for same in [
        "http://127.1:8787",
        "http://127.0.0.1:8787/",
        "HTTP://127.0.0.1:8787",
    ] {
        assert_eq!(
            relay_address(same).unwrap(),
            "http://127.0.0.1:8787",
            "{same}"
        );
    }
    assert_eq!(
        relay_address("https://Relay.Example.com:443/").unwrap(),
        "https://relay.example.com"
    );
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

#[cfg(unix)]
#[test]
fn mainless_backend_lists_acts_and_streams_codync_events() {
    let _listening = crate::local_engine::surface_test_support::LISTENING
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let app = tauri::test::mock_app();
    let app = app.handle();
    assert!(app.get_webview_window(WINDOW).is_none());
    assert!(use_local_engine(app, "call", true));
    assert!(use_local_engine(app, "catchUp", true));
    assert!(!use_local_engine(app, "pair", true));
    assert!(!use_local_engine(app, "call", false));
    let fake = crate::local_engine::surface_test_support::FakeSurfaceHost::start();
    app.manage(PhoneLinkHost::default());
    let host = app.state::<PhoneLinkHost>();
    let mut live = host.events.subscribe();
    let mut rpc = |method: &str, params: Value| fake.call(method, params);
    let mut actions =
        |action: &str, input: Value| crate::web_access::engine_action(&mut rpc, action, input);
    let request = |kind, method: Option<&str>, body| Request {
        id: String::new(),
        kind,
        method: method.map(str::to_string),
        body,
        device: None,
    };
    let caught_up = engine_request(
        &host,
        &mut actions,
        request("catchUp", None, json!({"since":0})),
    )
    .unwrap();
    let events = caught_up.as_array().unwrap();
    assert_eq!(events[0]["type"], "hello");
    assert!(!events[0]["hostId"].as_str().unwrap().is_empty());
    assert!(events
        .iter()
        .any(|event| event["type"] == "bot" && event["bot"]["id"] == "s-s1"));
    assert!(events
        .iter()
        .any(|event| event["type"] == "entry" && event["entry"]["kind"] == "permission"));
    assert!(events
        .iter()
        .any(|event| event["type"] == "entry" && event["entry"]["data"]["decision"] == true));

    let sent = engine_request(
        &host,
        &mut actions,
        request(
            "call",
            Some("send"),
            json!({"botId":"s-s1","text":"Continue","clientNonce":"phone-1"}),
        ),
    )
    .unwrap();
    assert_eq!(sent["entry"]["data"]["text"], "Continue");
    assert_eq!(sent["entry"]["data"]["clientNonce"], "phone-1");
    fake.queue_steer();
    let queued = engine_request(
        &host,
        &mut actions,
        request(
            "call",
            Some("send"),
            json!({"botId":"s-s1","text":"Queued follow-up","clientNonce":"phone-2"}),
        ),
    )
    .unwrap();
    assert_eq!(queued["entry"]["data"]["text"], "Queued follow-up");
    assert_eq!(queued["entry"]["data"]["queued"], true);
    assert_eq!(queued["entry"]["data"]["clientNonce"], "phone-2");
    for (method, body) in [
        (
            "respondPermission",
            json!({"entryId":"s-s1/a1","optionId":"allow"}),
        ),
        (
            "respondDecision",
            json!({"entryId":"s-s1/question-8","option":"Yes"}),
        ),
        ("stop", json!({"botId":"s-s1"})),
    ] {
        engine_request(&host, &mut actions, request("call", Some(method), body))
            .unwrap_or_else(|error| panic!("{method}: {error:?}"));
    }
    let saved = fake.session("s1");
    assert_eq!(saved["status"], "idle");
    assert!(saved["session"]["pendingQuestion"].is_null());
    assert!(saved["session"]["blocks"]
        .as_array()
        .unwrap()
        .iter()
        .any(|block| block["text"] == "Continue"));
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let mut pushed = Vec::new();
    while std::time::Instant::now() < deadline {
        match live.try_recv() {
            Ok(event) => pushed.push(event),
            Err(broadcast::error::TryRecvError::Empty)
                if pushed.iter().any(|event: &Value| {
                    event["type"] == "entry" && event["entry"]["data"]["text"] == "Continue"
                }) =>
            {
                break
            }
            Err(broadcast::error::TryRecvError::Empty) => {
                std::thread::sleep(Duration::from_millis(20))
            }
            Err(_) => break,
        }
    }
    assert!(
        pushed
            .iter()
            .any(|event| event["type"] == "entry" && event["entry"]["data"]["text"] == "Continue"),
        "{pushed:?}"
    );
}

#[test]
fn tailscale_first_then_the_lan_and_nothing_public() {
    let ifconfig = "lo0: flags=8049\n\tinet 127.0.0.1 netmask 0xff000000\n\
        en0: flags=8863\n\tinet 192.168.1.20 netmask 0xffffff00 broadcast 192.168.1.255\n\
        utun4: flags=8051\n\tinet 100.101.102.103 --> 100.101.102.103 netmask 0xffffffff\n\
        en5: flags=8863\n\tinet 8.8.8.8 netmask 0xffffff00\n";
    assert_eq!(
        ranked_urls(&crate::sys_info::inet_addresses_in(ifconfig)),
        vec![
            format!("http://100.101.102.103:{PORT}"),
            format!("http://192.168.1.20:{PORT}")
        ]
    );
    let ip = "2: eth0    inet 10.0.0.5/24 brd 10.0.0.255 scope global eth0\n";
    assert_eq!(
        ranked_urls(&crate::sys_info::inet_addresses_in(ip)),
        vec![format!("http://10.0.0.5:{PORT}")]
    );
}
