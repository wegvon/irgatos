use super::*;

#[test]
fn validates_the_endpoint() {
    for ok in [
        "http://127.0.0.1:8002",
        "http://localhost:8002/",
        "http://100.101.102.103:8002",
        "http://192.168.1.20:8002/v1",
        "http://10.0.0.5",
        "http://memory-vps:8002",
        "http://vps.tail1234.ts.net:8002",
        "http://[fd7a:115c:a1e0::1]:8002",
        "https://memory.turel.se",
        "https://memory.turel.se/bear/v1/",
    ] {
        assert!(base_url(ok).is_ok(), "{ok}");
    }
    assert_eq!(
        api(
            &base_url("https://memory.turel.se/bear/v1/").unwrap(),
            "memory/write"
        ),
        "https://memory.turel.se/bear/v1/memory/write"
    );
    assert_eq!(
        api(
            &base_url("http://127.0.0.1:8002").unwrap(),
            "end_user/create"
        ),
        "http://127.0.0.1:8002/v1/end_user/create"
    );
    for bad in [
        "memory.turel.se",
        "ftp://memory.turel.se",
        "http://memory.turel.se",
        "http://8.8.8.8:8002",
        "https://user:pass@memory.turel.se",
        "http://127.0.0.1:x@169.254.169.254/",
        "https://memory.turel.se/?key=1",
        "file:///etc/passwd",
    ] {
        assert!(base_url(bad).is_err(), "{bad}");
    }
    assert!(strategy_or(Some("DEEP"), "quick").is_ok());
    assert!(strategy_or(Some("fast"), "quick").is_err());
    assert!(irgat_other_id("../x").is_err());
}

#[test]
fn plain_http_names_must_resolve_privately() {
    let addr = |text: &str| text.parse::<SocketAddr>().unwrap();
    assert!(only_private(vec![addr("100.101.1.2:8002"), addr("127.0.0.1:8002")]).is_ok());
    assert!(only_private(vec![addr("[fd7a:115c:a1e0::1]:8002")]).is_ok());
    assert!(only_private(vec![addr("[::ffff:192.168.1.2]:80")]).is_ok());
    assert!(only_private(vec![addr("10.0.0.1:80"), addr("8.8.8.8:80")]).is_err());
    assert!(only_private(vec![addr("[2001:db8::1]:80")]).is_err());
    assert!(only_private(Vec::new()).is_err());
    // An http name goes through the checking resolver; localhost resolves privately.
    let server = bear(Duration::ZERO);
    let port = server.url.rsplit(':').next().unwrap();
    let result = recall_with(
        &config(&format!("http://localhost:{port}")),
        "k",
        "irgat-g",
        "G",
        "q",
        false,
        None,
        Some(5_000),
        &no_saved,
    );
    assert!(result.is_ok(), "{result:?}");
}

#[test]
fn does_not_follow_redirects() {
    let server = mock(Box::new(|_, _| (302, json!({}), Duration::ZERO)));
    let error = recall_with(
        &config(&server.url),
        "k",
        "x",
        "X",
        "q",
        false,
        None,
        None,
        &no_saved,
    )
    .unwrap_err();
    assert!(error.contains("302"), "{error}");
    assert_eq!(server.paths().len(), 1);
}

#[test]
fn config_defaults_recall_and_ingest_on() {
    let config: Config = serde_json::from_str(r#"{"enabled":true}"#).unwrap();
    assert!(config.auto_recall && config.auto_ingest);
    assert_eq!(config.recall_strategy, "quick");
    assert!(config.enable_rerank);
    let off: Config = serde_json::from_str(r#"{"enableRerank":false}"#).unwrap();
    assert!(!off.enable_rerank);
}

#[test]
fn a_flat_answer_is_only_ever_the_asked_users_own() {
    // A server that ignores ids and answers flat: the team's reply must
    // still land as team memory, never as "Your memory".
    let server = mock(Box::new(|path, body| match path {
        "/v1/end_user/create" => {
            let other = body["other_id"].as_str().unwrap_or_default();
            (
                200,
                json!({"code": 0, "data": {"end_user_id": format!("uuid-{other}")}}),
                Duration::ZERO,
            )
        }
        _ => {
            let id = body["end_user_id"].as_str().unwrap_or_default();
            let answer = if id.ends_with("team") {
                "ripefy BGP is on AS 1234"
            } else {
                "own disk is 80% full"
            };
            (
                200,
                json!({"code": 0, "data": {"answer": answer}}),
                Duration::ZERO,
            )
        }
    }));
    let result = recall_with(
        &config(&server.url),
        "k",
        "irgat-flat",
        "Flat",
        "disk",
        true,
        None,
        Some(5_000),
        &no_saved,
    )
    .unwrap();
    assert_eq!(result.answer.as_deref(), Some("own disk is 80% full"));
    assert_eq!(
        result.team_answer.as_deref(),
        Some("ripefy BGP is on AS 1234")
    );
}

#[test]
fn a_team_only_search_reads_just_the_team() {
    // The Irgat's own end user is broken; a team search must not care.
    let server = mock(Box::new(|path, body| match path {
        "/v1/end_user/create" if body["other_id"] == "irgat:team" => (
            200,
            json!({"code": 0, "data": {"end_user_id": "uuid-team-only"}}),
            Duration::ZERO,
        ),
        "/v1/end_user/create" => (500, json!({"msg": "own broken"}), Duration::ZERO),
        _ => (
            200,
            json!({"code": 0, "data": {"answer": "Answer in Turkish"}}),
            Duration::ZERO,
        ),
    }));
    let result = recall_scoped(
        &config(&server.url),
        "k",
        "irgat-team-only",
        "T",
        "language",
        Scope::Team,
        None,
        Some(5_000),
        &no_saved,
    )
    .unwrap();
    assert_eq!(result.answer, None);
    assert_eq!(result.team_answer.as_deref(), Some("Answer in Turkish"));
    let reads = server
        .paths()
        .iter()
        .filter(|path| *path == "/v1/memory/read/sync")
        .count();
    assert_eq!(reads, 1);
    assert_eq!(
        server.body("/v1/memory/read/sync")["end_user_id"],
        "uuid-team-only"
    );
}

#[test]
fn drops_non_answers_and_low_relevance_items() {
    for empty in [
        "",
        "No relevant memory found.",
        "I don’t have information about that.",
        "I do not have any information on IBASE06.",
        "There is no information about this in memory.",
        "没有相关记忆",
    ] {
        assert!(non_answer(empty), "{empty}");
    }
    assert!(!non_answer("IBASE06 has a 2 TB disk, 80% used."));
    let long = format!(
        "{} I don't have information about the backup, though.",
        "The disk on IBASE06 was replaced in March and runs ZFS. ".repeat(6)
    );
    assert!(!non_answer(&long));
    let data = json!({
        "answer": "No relevant memory found",
        "intermediate_outputs": [
            {"text": "keep", "score": 0.9},
            {"text": "drop", "score": 0.1},
            {"text": "drop rerank", "rerank_score": 0.2, "score": 0.9},
            {"text": "no score"},
            "plain string",
        ],
    });
    let (answer, items) = parse_part(&data, "uuid-1");
    assert_eq!(answer, None);
    let texts: Vec<String> = items
        .iter()
        .map(|item| {
            item.get("text")
                .and_then(Value::as_str)
                .map_or_else(|| item.to_string(), str::to_string)
        })
        .collect();
    assert_eq!(texts, vec!["keep", "no score", "\"plain string\""]);
    // A reply keyed by the asked id is unwrapped.
    let keyed = json!({"uuid-1": {"answer": "keyed answer"}});
    assert_eq!(
        parse_part(&keyed, "uuid-1").0.as_deref(),
        Some("keyed answer")
    );
}

#[test]
fn scrubs_prose_credentials_in_recalled_items() {
    let mut result = MemoryBearRecallResult {
        answer: Some("password: hunter2".into()),
        team_answer: Some("parola = gizli123".into()),
        items: vec![RecallItem {
            source: "irgat",
            value: json!({"text": "root şifre: s3cr3t!", "nested": ["api key: abcdef"]}),
        }],
        latency_ms: 0,
    };
    scrub_recall(&mut result, &no_saved);
    assert_eq!(result.answer.as_deref(), Some("password: [REDACTED]"));
    assert_eq!(result.team_answer.as_deref(), Some("parola = [REDACTED]"));
    let item = result.items[0].value.to_string();
    assert!(
        !item.contains("s3cr3t") && !item.contains("abcdef"),
        "{item}"
    );
    assert!(item.contains("[REDACTED]"), "{item}");
}

#[test]
fn the_end_user_cache_follows_the_key_and_heals_a_reset_server() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    let reset = Arc::new(AtomicBool::new(false));
    let created = Arc::new(AtomicUsize::new(0));
    let (seen_reset, counter) = (reset.clone(), created.clone());
    let server = mock(Box::new(move |path, body| match path {
        "/v1/end_user/create" => {
            let n = counter.fetch_add(1, Ordering::SeqCst) + 1;
            (
                200,
                json!({"code": 0, "data": {"end_user_id": format!("uuid-{n}")}}),
                Duration::ZERO,
            )
        }
        _ if seen_reset.load(Ordering::SeqCst) && body["end_user_id"] == "uuid-1" => {
            (404, json!({"msg": "end_user not found"}), Duration::ZERO)
        }
        _ => (
            200,
            json!({"code": 0, "data": {"answer": "ok"}}),
            Duration::ZERO,
        ),
    }));
    let recall = |key: &str| {
        recall_with(
            &config(&server.url),
            key,
            "irgat-cache",
            "C",
            "disk",
            false,
            None,
            Some(5_000),
            &no_saved,
        )
    };
    recall("key-a").unwrap();
    recall("key-a").unwrap();
    assert_eq!(created.load(Ordering::SeqCst), 1);
    // Another key is another workspace: its own end user.
    recall("key-b").unwrap();
    assert_eq!(created.load(Ordering::SeqCst), 2);
    // The server forgot uuid-1: dropped, created again, retried once.
    reset.store(true, Ordering::SeqCst);
    assert_eq!(recall("key-a").unwrap().answer.as_deref(), Some("ok"));
    assert_eq!(created.load(Ordering::SeqCst), 3);
    recall("key-a").unwrap();
    assert_eq!(created.load(Ordering::SeqCst), 3);
    // A deleted Irgat leaves the cache under every key.
    memory_bear_forget_irgat("irgat-cache".into()).unwrap();
    recall("key-a").unwrap();
    recall("key-b").unwrap();
    assert_eq!(created.load(Ordering::SeqCst), 5);
    assert!(memory_bear_forget_irgat("../x".into()).is_err());
    assert!(missing_end_user("MemoryBear answered 404"));
    assert!(missing_end_user(
        "MemoryBear refused the request (4004): End user does not exist"
    ));
    assert!(!missing_end_user("MemoryBear did not answer in time"));
}
