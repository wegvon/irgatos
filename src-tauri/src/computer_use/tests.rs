use super::*;

fn text_edit(window_id: u64) -> AppWindow {
    AppWindow {
        pid: 42,
        window_id,
        app_name: "TextEdit".into(),
        title: "Scratch".into(),
    }
}

fn grant(allow_control: bool) -> WindowGrant {
    WindowGrant::new(text_edit(19), allow_control).unwrap()
}

#[test]
fn picker_keeps_document_titles_and_omits_helper_surfaces() {
    let entry = |id, app, title, width, height, visible| {
        json!({"pid":42,"window_id":id,"app_name":app,"title":title,
            "bounds":{"width":width,"height":height},"layer":0,"is_on_screen":visible})
    };
    let windows = parse_windows(json!({"windows":[
        entry(1, "Google Chrome", "Window", 66, 20, true),
        entry(2, "Google Chrome", "", 5120, 30, false),
        entry(3, "Google Chrome", "Irgatos computer-use test", 1900, 1296, true),
        entry(4, "Google Chrome", "", 1540, 498, false),
        entry(5, "TextEdit", "", 600, 400, true),
        entry(6, "TextEdit", "Document", 600, 400, false)
    ]}))
    .unwrap();
    assert_eq!(
        windows.iter().map(|w| w.window_id).collect::<Vec<_>>(),
        [3, 5, 6]
    );
    assert_eq!(windows[0].title, "Irgatos computer-use test");
}

#[test]
#[ignore = "Open tests/browser/computer-control.html in Chrome first; reads the real desktop window list"]
fn live_window_picker_omits_browser_helper_windows() {
    let windows = windows().unwrap();
    assert!(windows
        .iter()
        .any(|w| w.title == "Irgatos computer-use test"));
    for window in windows.iter().filter(|w| w.app_name == "Google Chrome") {
        assert!(
            !window.title.is_empty() && window.title != "Window",
            "Browser helper window should not be selectable: {window:?}"
        );
    }
}

#[test]
#[ignore = "Open tests/browser/computer-control.html in Chrome first; uses the real desktop driver"]
fn live_shared_window_can_read_type_click_and_revoke() {
    tauri::async_runtime::block_on(async {
        let window = windows()
            .unwrap()
            .into_iter()
            .find(|w| w.title == "Irgatos computer-use test")
            .expect("Open the isolated computer-control test page in Chrome");
        let session = "computer-use-smoke".to_owned();
        computer_use_select(session.clone(), window.clone(), false)
            .await
            .unwrap();
        let state = computer_use_call(session.clone(), "get_window_state".into(), json!({}))
            .await
            .unwrap();
        let screenshot = state["screenshot_file_path"]
            .as_str()
            .expect("window screenshot");
        assert!(Path::new(screenshot).is_file());
        assert!(state["tree_markdown"]
            .as_str()
            .unwrap()
            .contains("Test message"));
        assert!(computer_use_call(
            session.clone(),
            "type_text".into(),
            json!({"text":"blocked"})
        )
        .await
        .is_err());
        computer_use_select(session.clone(), window, true)
            .await
            .unwrap();
        let state = computer_use_call(
            session.clone(),
            "get_window_state".into(),
            json!({"tree_format":"both"}),
        )
        .await
        .unwrap();
        let input = state["elements"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| {
                e["label"].as_str() == Some("Test message")
                    && e["role"].as_str().is_some_and(|r| r.contains("TextField"))
            })
            .expect("test text field");
        let token = input["element_token"].clone();
        computer_use_call(
            session.clone(),
            "type_text".into(),
            json!({"text":"Irgatos verified", "element_token":token, "delivery_mode":"foreground"}),
        )
        .await
        .unwrap();
        let state = computer_use_call(
            session.clone(),
            "get_window_state".into(),
            json!({"tree_format":"both"}),
        )
        .await
        .unwrap();
        let button = state["elements"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| {
                e["label"].as_str() == Some("Verify message")
                    && e["role"].as_str().is_some_and(|r| r.contains("Button"))
            })
            .expect("test button");
        computer_use_call(
            session.clone(),
            "click".into(),
            json!({"element_token":button["element_token"], "delivery_mode":"foreground"}),
        )
        .await
        .unwrap();
        let state = computer_use_call(session.clone(), "get_window_state".into(), json!({}))
            .await
            .unwrap();
        assert!(state["tree_markdown"]
            .as_str()
            .unwrap()
            .contains("Irgatos verified"));
        computer_use_call(
            session.clone(),
            "scroll".into(),
            json!({"direction":"down","amount":2}),
        )
        .await
        .unwrap();
        revoke_selection(&session).unwrap();
        assert!(
            computer_use_call(session, "get_window_state".into(), json!({}))
                .await
                .is_err()
        );
    });
}

#[test]
fn shared_window_actions_cannot_override_the_target_or_write_arbitrary_files() {
    for (key, value) in [
        ("pid", json!(99)),
        ("window_id", json!(99)),
        ("session", json!("other-agent")),
        ("target", json!({"kind":"desktop"})),
        ("scope", json!("desktop")),
        ("screenshot_out_file", json!("/tmp/other")),
        ("debug_image_out", json!("/tmp/other")),
    ] {
        assert!(
            scoped_args(&grant(true), "click", json!({key:value})).is_err(),
            "{key}"
        );
    }
    assert!(scoped_args(&grant(true), "kill_app", json!({})).is_err());
    let shared = grant(true);
    assert_eq!(
        scoped_args(&shared, "click", json!({"x":10,"y":20})).unwrap(),
        json!({"x":10,"y":20,"pid":42,"window_id":19,"session":shared.driver_session})
    );
}

#[test]
fn reads_and_actions_share_one_driver_session() {
    let shared = grant(true);
    assert!(shared.driver_session.starts_with("irgatos-"));
    for (tool, args) in [
        ("get_window_state", json!({})),
        ("click", json!({"element_token":"s0000000b:11"})),
        (
            "type_text",
            json!({"text":"hi","element_token":"s0000000b:3"}),
        ),
        (
            "set_value",
            json!({"element_token":"s0000000b:4","value":"Two"}),
        ),
    ] {
        let scoped = scoped_args(&shared, tool, args).unwrap();
        assert_eq!(scoped["session"], json!(shared.driver_session), "{tool}");
        assert_eq!(scoped["window_id"], 19, "{tool}");
        assert_eq!(scoped["pid"], 42, "{tool}");
    }
    assert_ne!(grant(true).driver_session, shared.driver_session);
}

#[test]
fn driver_0_73_options_are_accepted_and_timeouts_clamped() {
    let shared = grant(true);
    let read = scoped_args(
        &shared,
        "get_window_state",
        json!({"query":"Save","since":"latest","tree_format":"both",
            "include_screenshot":false,"timeout_ms":999_999}),
    )
    .unwrap();
    assert_eq!(read["timeout_ms"], 15_000);
    assert_eq!(
        scoped_args(&shared, "get_window_state", json!({"timeout_ms":1})).unwrap()["timeout_ms"],
        100
    );
    assert!(scoped_args(&shared, "get_window_state", json!({"timeout_ms":"soon"})).is_err());
    assert!(scoped_args(
        &shared,
        "click",
        json!({"x":1,"y":2,"capture_id":"c1","ui_tree_revision":3,"post_action_wait":"none"})
    )
    .is_ok());
    // Gone from Cua Driver 0.73, whose schemas refuse unknown fields.
    for key in ["element_index", "snapshot_id"] {
        assert!(
            scoped_args(&shared, "click", json!({key:1})).is_err(),
            "{key}"
        );
    }
}

#[test]
fn toggling_control_keeps_the_grant_and_another_window_replaces_it() {
    let session = "toggle-test";
    let first = reserve_grant(session, text_edit(19), false).unwrap();
    first.ready.store(true, Ordering::SeqCst);
    let screenshots = first.images.path().to_path_buf();
    let toggled = reserve_grant(session, text_edit(19), true).unwrap();
    assert!(Arc::ptr_eq(&toggled, &first));
    assert!(toggled.selection().allow_control);
    assert!(first.allow_control.load(Ordering::SeqCst));
    assert!(!first.revoked.load(Ordering::SeqCst));
    assert!(screenshots.is_dir());
    assert!(scoped_args(
        &first,
        "set_value",
        json!({"element_token":"s0000000b:4","value":"x"})
    )
    .is_ok());
    reserve_grant(session, text_edit(19), false).unwrap();
    assert!(scoped_args(&first, "set_value", json!({"value":"x"}))
        .unwrap_err()
        .contains("read only"));
    let second = reserve_grant(session, text_edit(20), false).unwrap();
    assert!(!Arc::ptr_eq(&second, &first));
    assert!(first.revoked.load(Ordering::SeqCst));
    assert_ne!(second.driver_session, first.driver_session);
    revoke_selection(session).unwrap();
}

#[test]
fn screenshots_get_a_new_name_per_read_and_old_ones_are_pruned() {
    let shared = grant(false);
    let mut last = PathBuf::new();
    for _ in 0..6 {
        last = shared.next_screenshot();
        std::fs::write(&last, b"png").unwrap();
    }
    assert!(last.ends_with("window-6.png"));
    let kept = std::fs::read_dir(shared.images.path()).unwrap().count();
    assert_eq!(kept, KEPT_SCREENSHOTS as usize);
}

#[test]
fn markdown_reads_are_counted_without_an_elements_array() {
    let markdown = "- [0] AXWindow \"Recents\"\n  - [1] AXToolbar\n- AXScrollArea (desktop)\n    - [13] AXImage \"do\"";
    assert_eq!(markdown_rows(markdown), 3);
    assert_eq!(element_count(&json!({"tree_markdown": markdown})), 3);
    assert_eq!(
        element_count(&json!({"returned_element_count":17,"tree_markdown":"- [0] x"})),
        17
    );
    assert_eq!(
        element_count(&json!({"structuredContent":{"element_count":40}})),
        40
    );
    let reads = std::sync::atomic::AtomicUsize::new(0);
    let result = read_window(json!({}), Duration::from_secs(5), |_| {
        reads.fetch_add(1, Ordering::SeqCst);
        Ok(json!({"element_count":17,"tree_format":"markdown","tree_markdown":"- [0] AXWindow"}))
    })
    .unwrap();
    assert_eq!(reads.load(Ordering::SeqCst), 1);
    assert!(result.get("irgatos").is_none());
    read_window(json!({"since":"latest"}), Duration::ZERO, |_| {
        reads.fetch_add(1, Ordering::SeqCst);
        Ok(json!({"element_count":1}))
    })
    .unwrap();
    assert_eq!(reads.load(Ordering::SeqCst), 2);
}

#[test]
fn undelivered_input_is_repeated_once_in_the_foreground() {
    let calls = Mutex::new(Vec::new());
    let result = act_with_fallback(
        json!({"text":"hi","x":5,"y":6}),
        |args| {
            calls.lock().unwrap().push(args.clone());
            if args.get("delivery_mode").is_none() {
                Err(json!({"isError":true,"error":{"code":"delivery_failed"},
                    "escalation":{"recommended":"foreground"},"route":"synthetic_events"})
                .to_string())
            } else {
                Ok(json!({"effect":"confirmed"}))
            }
        },
        || true,
    )
    .unwrap();
    let calls = calls.into_inner().unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[1]["delivery_mode"], "foreground");
    assert_eq!(result["irgatos"]["retried_in_foreground"], true);
}

#[test]
fn unconfirmed_or_chosen_mode_actions_are_not_repeated() {
    let count = std::sync::atomic::AtomicUsize::new(0);
    let unverifiable = |_: Value| {
        count.fetch_add(1, Ordering::SeqCst);
        Ok(
            json!({"structuredContent":{"effect":"unverifiable","route":"accessibility",
            "escalation":{"recommended":"foreground","reason":"Electron"}}}),
        )
    };
    let result = act_with_fallback(json!({"x":1,"y":2}), unverifiable, || true).unwrap();
    assert_eq!(count.load(Ordering::SeqCst), 1);
    assert!(result["irgatos"]["note"]
        .as_str()
        .unwrap()
        .contains("never repeat"));

    let refused = |_: Value| -> Result<Value, String> {
        count.fetch_add(1, Ordering::SeqCst);
        Err(json!({"effect":"refused","escalation":{"recommended":"foreground"}}).to_string())
    };
    assert!(act_with_fallback(json!({"delivery_mode":"background"}), refused, || true).is_err());
    assert!(act_with_fallback(json!({}), refused, || false).is_err());
    assert_eq!(count.load(Ordering::SeqCst), 3);

    let stale = |_: Value| -> Result<Value, String> {
        count.fetch_add(1, Ordering::SeqCst);
        Err(json!({"effect":"refused","code":"stale_element_token"}).to_string())
    };
    assert!(act_with_fallback(json!({}), stale, || true).is_err());
    assert_eq!(count.load(Ordering::SeqCst), 4);
}

#[test]
fn verdicts_are_found_inside_mcp_text_content() {
    let text =
        json!({"effect":"refused","error":"delivery_failed","escalation":{"target":"foreground"}})
            .to_string();
    assert_eq!(
        delivery_of(&json!({"content":[{"type":"text","text":text}]})),
        Delivery::NotDelivered { foreground: true }
    );
    assert_eq!(delivery_of(&json!({"effect":"confirmed"})), Delivery::Other);
    assert_eq!(
        with_note(json!({"effect":"confirmed"}), false),
        json!({"effect":"confirmed"})
    );
}

#[test]
fn sparse_trees_are_read_again_but_filtered_reads_are_not() {
    let tree = |n: usize| json!({"elements": vec![json!({}); n]});
    let reads = std::sync::atomic::AtomicUsize::new(0);
    let grows = |_: Value| {
        let read = reads.fetch_add(1, Ordering::SeqCst);
        Ok(tree(if read == 0 { 2 } else { 40 }))
    };
    let result = read_window(json!({}), Duration::ZERO, grows).unwrap();
    assert_eq!(element_count(&result), 40);
    assert!(result.get("irgatos").is_none());
    assert_eq!(reads.load(Ordering::SeqCst), 2);

    let empty = read_window(json!({}), Duration::ZERO, |_| Ok(tree(1))).unwrap();
    assert!(empty["irgatos"]["note"]
        .as_str()
        .unwrap()
        .contains("screenshot"));

    reads.store(0, Ordering::SeqCst);
    let counted = |_: Value| {
        reads.fetch_add(1, Ordering::SeqCst);
        Ok(tree(1))
    };
    read_window(json!({"query":"Reply"}), Duration::ZERO, counted).unwrap();
    assert_eq!(reads.load(Ordering::SeqCst), 1);
}

#[test]
fn daemon_start_targets_the_driver_app_bundle() {
    assert_eq!(
        app_bundle_of(Path::new(
            "/Applications/CuaDriver.app/Contents/MacOS/cua-driver"
        )),
        Some(PathBuf::from("/Applications/CuaDriver.app"))
    );
    assert_eq!(
        app_bundle_of(Path::new("/opt/homebrew/bin/cua-driver")),
        None
    );
    assert!(daemon_not_running(
        "Cua Driver daemon is not running on /Users/me/Library/Caches/cua-driver/cua-driver.sock."
    ));
    assert!(!daemon_not_running(
        "Cua Driver returned an unreadable response"
    ));
}

#[test]
fn calls_that_reach_the_daemon_are_not_retried() {
    let calls = std::sync::atomic::AtomicUsize::new(0);
    let result = call_starting_daemon(Path::new("/opt/homebrew/bin/cua-driver"), || {
        calls.fetch_add(1, Ordering::SeqCst);
        Err("window not found".into())
    });
    assert_eq!(result.unwrap_err(), "window not found");
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[test]
fn read_only_windows_reject_every_input_action() {
    for tool in [
        "click",
        "type_text",
        "scroll",
        "press_key",
        "hotkey",
        "set_value",
    ] {
        assert!(scoped_args(&grant(false), tool, json!({}))
            .unwrap_err()
            .contains("read only"));
    }
    assert!(scoped_args(&grant(false), "get_window_state", json!({"query":"text"})).is_ok());
    assert!(scoped_args(&grant(true), "click", json!([])).is_err());
}

#[test]
fn stopping_revokes_pending_and_existing_session_grants() {
    let grant = Arc::new(grant(true));
    selections()
        .lock()
        .unwrap()
        .insert("pending-test".into(), grant.clone());
    assert!(computer_use_selected("pending-test".into())
        .unwrap()
        .is_none());
    revoke_selection("pending-test").unwrap();
    assert!(grant.revoked.load(Ordering::SeqCst));
    assert!(computer_use_selected("pending-test".into())
        .unwrap()
        .is_none());
    tauri::async_runtime::block_on(async {
        assert!(
            computer_use_call("pending-test".into(), "click".into(), json!({}))
                .await
                .is_err()
        );
    });
}

#[test]
fn prefers_the_app_bundle_over_path_installs() {
    let home = Path::new("/Users/me");
    let paths = candidates(Some(home), Some(PathBuf::from("/custom/bin/cua-driver")));
    let shell = paths
        .iter()
        .position(|path| path == Path::new("/custom/bin/cua-driver"))
        .unwrap();
    if cfg!(target_os = "macos") {
        assert_eq!(
            paths[0],
            Path::new("/Applications/CuaDriver.app/Contents/MacOS/cua-driver")
        );
        assert_eq!(
            paths[1],
            Path::new("/Users/me/Applications/CuaDriver.app/Contents/MacOS/cua-driver")
        );
        assert_eq!(shell, 2);
    } else {
        assert_eq!(shell, 0);
    }
    assert!(paths.contains(&home.join(".local/bin/cua-driver")));
}

#[test]
fn detects_binaries_inside_the_app_bundle() {
    assert!(inside_app_bundle(Path::new(
        "/Applications/CuaDriver.app/Contents/MacOS/cua-driver"
    )));
    assert!(!inside_app_bundle(Path::new(
        "/opt/homebrew/bin/cua-driver"
    )));
}

#[test]
fn parses_update_checks() {
    assert_eq!(
        parse_update_check(
            r#"{"update_available":true,"current_version":"0.23.2","latest_version":"v0.27.1","channel":"stable"}"#
        ),
        Some((true, Some("0.27.1".into())))
    );
    assert_eq!(
        parse_update_check(r#"{"update_available":false}"#),
        Some((false, None))
    );
    assert_eq!(parse_update_check("Up to date"), None);
}

#[test]
fn parses_version_output() {
    assert_eq!(
        parse_version("cua-driver 0.35.0\n").as_deref(),
        Some("0.35.0")
    );
    assert_eq!(parse_version("0.35.0").as_deref(), Some("0.35.0"));
    assert_eq!(parse_version(""), None);
}

#[test]
fn parses_telemetry_status() {
    assert_eq!(
        parse_telemetry(r#"{"enabled": false, "source": "persisted"}"#),
        (Some(false), Some("persisted".into()))
    );
    assert_eq!(parse_telemetry("Telemetry: enabled"), (None, None));
}

#[test]
fn parses_granted_and_unknown_permissions() {
    assert_eq!(
        parse_permissions(r#"{"accessibility": true, "screen_recording": false}"#),
        ComputerUsePermissions {
            accessibility: Some(true),
            screen_recording: Some(false),
            detail: None,
        }
    );
    assert_eq!(
        parse_permissions(
            r#"{"daemon_running": false, "status": "unknown", "reason": "No daemon"}"#
        ),
        ComputerUsePermissions {
            accessibility: None,
            screen_recording: None,
            detail: Some("No daemon".into()),
        }
    );
}
