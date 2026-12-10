use super::*;
use std::sync::Arc;

mod recall;

type Handler = dyn Fn(&str, &Value) -> (u16, Value, Duration) + Send + Sync;
/// (path, Authorization header, body) for each request.
type Requests = Arc<Mutex<Vec<(String, Option<String>, Value)>>>;
/// (path, X-Language-Type header) for each request.
type Languages = Arc<Mutex<Vec<(String, Option<String>)>>>;

struct Mock {
    url: String,
    requests: Requests,
    languages: Languages,
}

impl Mock {
    fn paths(&self) -> Vec<String> {
        self.requests
            .lock()
            .unwrap()
            .iter()
            .map(|(path, _, _)| path.clone())
            .collect()
    }
    fn body(&self, path: &str) -> Value {
        self.requests
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find(|(p, _, _)| p == path)
            .map(|(_, _, body)| body.clone())
            .unwrap()
    }
}

fn mock(handler: Box<Handler>) -> Mock {
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let url = format!("http://{}", server.server_addr().to_ip().unwrap());
    let requests = Arc::new(Mutex::new(Vec::new()));
    let seen = requests.clone();
    let languages = Arc::new(Mutex::new(Vec::new()));
    let seen_languages = languages.clone();
    std::thread::spawn(move || {
        for mut request in server.incoming_requests() {
            let mut raw = String::new();
            let _ = request.as_reader().read_to_string(&mut raw);
            let body: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
            let auth = request
                .headers()
                .iter()
                .find(|h| h.field.equiv("Authorization"))
                .map(|h| h.value.to_string());
            let path = request.url().to_string();
            let language = request
                .headers()
                .iter()
                .find(|h| h.field.equiv("X-Language-Type"))
                .map(|h| h.value.to_string());
            seen_languages
                .lock()
                .unwrap()
                .push((path.clone(), language));
            seen.lock()
                .unwrap()
                .push((path.clone(), auth, body.clone()));
            let (status, reply, delay) = handler(&path, &body);
            std::thread::sleep(delay);
            let _ = request.respond(
                tiny_http::Response::from_string(reply.to_string()).with_status_code(status),
            );
        }
    });
    Mock {
        url,
        requests,
        languages,
    }
}

/// MemoryBear as the docs describe it: one uuid per other_id.
fn bear(delay: Duration) -> Mock {
    mock(Box::new(move |path, body| {
        let ok = |data: Value| (200, json!({"code": 0, "data": data}), Duration::ZERO);
        match path {
            "/v1/end_user/create" => {
                let other = body["other_id"].as_str().unwrap_or_default();
                ok(json!({"end_user_id": format!("uuid-{other}")}))
            }
            "/v1/memory/read/sync" => {
                let id = body["end_user_id"].as_str().unwrap_or_default();
                let (status, reply, _) = ok(
                    json!({"answer": format!("answer for {id}"), "intermediate_outputs": [format!("item {id}")]}),
                );
                (status, reply, delay)
            }
            "/v1/memory/write" => ok(json!({"task_id": "t"})),
            _ => (404, json!({"msg": "no route"}), Duration::ZERO),
        }
    }))
}

fn config(url: &str) -> Config {
    Config {
        enabled: true,
        endpoint: url.to_string(),
        ..Config::default()
    }
}

fn no_saved(value: &mut Value) {
    crate::secrets::scrub_with(value, &[]);
}

#[test]
fn sends_the_bearer_key_and_creates_each_end_user_once() {
    let server = bear(Duration::ZERO);
    let config = config(&format!("{}/v1/", server.url));
    for _ in 0..3 {
        recall_with(
            &config, "key-1", "irgat-a", "Irgat A", "sunucu", true, None, None, &no_saved,
        )
        .unwrap();
    }
    let requests = server.requests.lock().unwrap().clone();
    assert!(requests
        .iter()
        .all(|(_, auth, _)| auth.as_deref() == Some("Bearer key-1")));
    let creates: Vec<_> = requests
        .iter()
        .filter(|(path, _, _)| path == "/v1/end_user/create")
        .map(|(_, _, body)| body["other_id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(creates, vec!["irgat:irgat-a", "irgat:team"]);
    assert_eq!(
        server.body("/v1/end_user/create"),
        json!({"other_id": "irgat:team", "other_name": "Team"})
    );
}

#[test]
fn asks_for_english_labels_on_reads_and_writes() {
    let server = bear(Duration::ZERO);
    let config = config(&server.url);
    recall_with(
        &config, "k", "irgat-l", "L", "q", false, None, None, &no_saved,
    )
    .unwrap();
    ingest_with(
        &config,
        "k",
        "irgat-l",
        "L",
        "chat-1",
        vec![IngestMessage {
            role: "user".into(),
            content: "hello".into(),
            dialog_at: None,
        }],
        false,
        &no_saved,
    )
    .unwrap();
    let languages = server.languages.lock().unwrap().clone();
    for route in ["/v1/memory/write", "/v1/memory/read/sync"] {
        let sent: Vec<_> = languages.iter().filter(|(path, _)| path == route).collect();
        assert!(!sent.is_empty(), "{route} was not called");
        assert!(
            sent.iter()
                .all(|(_, language)| language.as_deref() == Some("en")),
            "{route}: {sent:?}"
        );
    }
}

#[test]
fn recalls_personal_and_team_memory_together() {
    let server = bear(Duration::ZERO);
    let result = recall_with(
        &config(&server.url),
        "k",
        "irgat-b",
        "B",
        "kurulum",
        true,
        Some("deep"),
        Some(5_000),
        &no_saved,
    )
    .unwrap();
    assert_eq!(
        result.answer.as_deref(),
        Some("answer for uuid-irgat:irgat-b")
    );
    assert_eq!(
        result.team_answer.as_deref(),
        Some("answer for uuid-irgat:team")
    );
    assert_eq!(result.items.len(), 2);
    assert_eq!(result.items[0].source, "irgat");
    assert_eq!(result.items[0].value, "item uuid-irgat:irgat-b");
    assert_eq!(result.items[1].source, "team");
    assert_eq!(result.items[1].value, "item uuid-irgat:team");
    // Each memory is read on its own, never as one combined query.
    let reads: Vec<Value> = server
        .requests
        .lock()
        .unwrap()
        .iter()
        .filter(|(path, _, _)| path == "/v1/memory/read/sync")
        .map(|(_, _, body)| body.clone())
        .collect();
    assert_eq!(reads.len(), 2);
    assert!(reads.iter().all(|body| body.get("end_user_ids").is_none()));
    assert_eq!(reads[0]["end_user_id"], "uuid-irgat:irgat-b");
    assert_eq!(reads[1]["end_user_id"], "uuid-irgat:team");
    assert_eq!(reads[1]["search_switch"], "deep");
    assert_eq!(reads[1]["enable_rerank"], true);
}

#[test]
fn recalls_one_user_with_the_single_user_shape() {
    let server = bear(Duration::ZERO);
    let result = recall_with(
        &config(&server.url),
        "k",
        "irgat-c",
        "C",
        "deploy",
        false,
        None,
        None,
        &no_saved,
    )
    .unwrap();
    assert_eq!(
        result.answer.as_deref(),
        Some("answer for uuid-irgat:irgat-c")
    );
    assert_eq!(result.team_answer, None);
    let body = server.body("/v1/memory/read/sync");
    assert_eq!(body["end_user_id"], "uuid-irgat:irgat-c");
    assert_eq!(body["search_switch"], "quick");
    assert!(body.get("end_user_ids").is_none());
}

#[test]
fn a_slow_server_times_out_instead_of_holding_the_turn() {
    let server = bear(Duration::from_millis(1_500));
    let started = Instant::now();
    let result = recall_with(
        &config(&server.url),
        "k",
        "irgat-d",
        "D",
        "anything",
        false,
        None,
        Some(300),
        &no_saved,
    );
    assert_eq!(result, Err(TIMED_OUT.to_string()));
    assert!(started.elapsed() < Duration::from_millis(1_200));
}

#[test]
fn reports_a_rejected_key_and_a_refused_request() {
    let server = mock(Box::new(|path, _| match path {
        "/v1/end_user/create" => (401, json!({"msg": "bad key"}), Duration::ZERO),
        _ => (200, json!({}), Duration::ZERO),
    }));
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
    assert_eq!(error, "MemoryBear rejected the API key");
    let refused = mock(Box::new(|_, _| {
        (
            200,
            json!({"code": 4001, "msg": "workspace missing"}),
            Duration::ZERO,
        )
    }));
    let error = recall_with(
        &config(&refused.url),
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
    assert!(error.contains("workspace missing"), "{error}");
    let test = test_connection(&refused.url, "k");
    assert!(!test.ok);
    assert!(test.status.contains("workspace missing"));
    let good = bear(Duration::ZERO);
    let test = test_connection(&good.url, "k");
    assert!(test.ok, "{}", test.status);
}

#[test]
fn scrubs_and_clamps_what_it_writes() {
    let server = bear(Duration::ZERO);
    let long = "a".repeat(15_000);
    let messages = vec![
        IngestMessage {
            role: "user".into(),
            content: "şifre: “doğru at pil zımbası” then deploy with password: hunter2-secret and sk-ant-FAKEFAKEFAKEFAKEFAKEFAKE1234 please\n-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----".into(),
            dialog_at: Some("2026-12-09T10:00:00+01:00".into()),
        },
        IngestMessage {
            role: "assistant".into(),
            content: long,
            dialog_at: None,
        },
        IngestMessage {
            role: "assistant".into(),
            content: "   ".into(),
            dialog_at: None,
        },
    ];
    ingest_with(
        &config(&server.url),
        "k",
        "irgat-e",
        "E",
        "chat-1",
        messages,
        false,
        &no_saved,
    )
    .unwrap();
    let body = server.body("/v1/memory/write");
    assert_eq!(body["end_user_id"], "uuid-irgat:irgat-e");
    assert_eq!(body["conversation_id"], "chat-1");
    let sent = body["messages"].as_array().unwrap();
    assert_eq!(sent.len(), 2);
    let first = sent[0]["content"].as_str().unwrap();
    assert!(!first.contains("hunter2"), "{first}");
    assert!(!first.contains("pil"), "{first}");
    assert!(!first.contains("sk-ant-"), "{first}");
    assert!(!first.contains("abc"), "{first}");
    assert!(first.contains("password: [REDACTED]"), "{first}");
    assert_eq!(sent[0]["dialog_at"], "2026-12-09T09:00:00Z");
    assert_eq!(
        sent[1]["content"].as_str().unwrap().chars().count(),
        MAX_MESSAGE_CHARS
    );
    assert!(sent[1]["dialog_at"].as_str().unwrap().ends_with('Z'));

    ingest_with(
        &config(&server.url),
        "k",
        "irgat-e",
        "E",
        "chat-1",
        vec![IngestMessage {
            role: "assistant".into(),
            content: "saved value VALUE-1234 here".into(),
            dialog_at: None,
        }],
        true,
        &|value| crate::secrets::scrub_with(value, &["VALUE-1234"]),
    )
    .unwrap();
    let body = server.body("/v1/memory/write");
    assert_eq!(body["end_user_id"], "uuid-irgat:team");
    assert_eq!(
        body["messages"][0]["content"],
        "saved value [REDACTED] here"
    );
    assert!(ingest_with(
        &config(&server.url),
        "k",
        "irgat-e",
        "E",
        "chat-1",
        vec![IngestMessage {
            role: "system".into(),
            content: "x".into(),
            dialog_at: None,
        }],
        false,
        &no_saved,
    )
    .is_err());
}

#[test]
fn scrubs_the_query_it_sends() {
    let server = bear(Duration::ZERO);
    recall_with(
        &config(&server.url),
        "k",
        "irgat-f",
        "F",
        "what is the token = abc123xyz for prod",
        false,
        None,
        None,
        &no_saved,
    )
    .unwrap();
    let body = server.body("/v1/memory/read/sync");
    assert_eq!(body["message"], "what is the token = [REDACTED] for prod");
    assert!(server.paths().iter().all(|path| path.starts_with("/v1/")));
}
