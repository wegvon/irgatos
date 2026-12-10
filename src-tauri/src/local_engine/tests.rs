use super::*;
use std::io::Read;
use std::net::TcpListener;

/// A stand-in host: takes its token on stdin, announces a port, records
/// what it saw and stops when its stdin closes.
const FAKE_HOST: &str = r#"read token
printf '%s' "$token" > "$DIR/token"
printf 'IRGAT_HOST_READY {"port":%s,"environmentId":"env-test","pid":%s}\n' "$PORT" "$$"
if [ -n "$CRASH" ]; then exit 7; fi
cat > /dev/null
: > "$DIR/stopped"
"#;

fn fake(dir: &Path, port: u16, script: &str, crash: bool) -> Launch {
    let mut env = vec![
        ("DIR".to_string(), dir.to_string_lossy().into_owned()),
        ("PORT".to_string(), port.to_string()),
    ];
    if crash {
        env.push(("CRASH".into(), "1".into()));
    }
    Launch {
        program: "/bin/sh".into(),
        args: vec!["-c".into(), script.into()],
        env,
        log: Some(dir.join("host.log")),
    }
}

fn wait_for(mut check: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if check() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    false
}

#[test]
fn tokens_are_fresh_host_credentials() {
    let a = new_token().unwrap();
    let b = new_token().unwrap();
    assert_eq!(a.len(), 43);
    assert!(a
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
    assert_ne!(a, b);
}

#[test]
fn starts_once_reports_the_port_and_never_the_token() {
    let dir = tempfile::tempdir().unwrap();
    let engine = LocalEngine::default();
    let launch = || Ok(fake(dir.path(), 4242, FAKE_HOST, false));
    assert_eq!(engine.status(true).state, "stopped");
    let first = engine.connection(&launch).unwrap();
    let again = engine.connection(&launch).unwrap();
    assert_eq!(first.token, again.token, "a running host is reused");
    assert_eq!(first.endpoint, "http://127.0.0.1:4242");
    let status = engine.status(true);
    assert_eq!(status.state, "running");
    assert_eq!(status.port, Some(4242));
    assert_eq!(status.environment_id.as_deref(), Some("env-test"));
    // The host got the token on stdin, and it is nowhere the renderer sees.
    let seen = std::fs::read_to_string(dir.path().join("token")).unwrap();
    assert_eq!(seen, first.token);
    let serialized = serde_json::to_string(&status).unwrap();
    assert!(!serialized.contains(&first.token));
    assert!(!serialized.to_lowercase().contains("token"));
    engine.shutdown();
}

#[test]
fn shutdown_closes_stdin_so_the_host_stops_cleanly_and_stays_stopped() {
    let dir = tempfile::tempdir().unwrap();
    let engine = LocalEngine::default();
    let launch = || Ok(fake(dir.path(), 4243, FAKE_HOST, false));
    engine.connection(&launch).unwrap();
    let pid = engine.status(true).pid.unwrap();
    engine.shutdown();
    assert!(
        dir.path().join("stopped").exists(),
        "the host saw end of file"
    );
    // SAFETY: probing a PID with signal 0 sends nothing.
    assert!(wait_for(|| unsafe { libc::kill(pid as i32, 0) } != 0));
    assert_eq!(engine.status(true).state, "stopped");
    assert!(
        engine.connection(&launch).is_err(),
        "nothing restarts during exit"
    );
}

#[test]
fn a_restart_gets_a_new_process_and_a_new_token() {
    let dir = tempfile::tempdir().unwrap();
    let engine = LocalEngine::default();
    let launch = || Ok(fake(dir.path(), 4244, FAKE_HOST, false));
    let first = engine.connection(&launch).unwrap();
    let first_pid = engine.status(true).pid;
    engine.stop(false);
    let second = engine.connection(&launch).unwrap();
    assert_ne!(first.token, second.token);
    assert_ne!(first_pid, engine.status(true).pid);
    engine.shutdown();
}

#[test]
fn a_crashed_host_is_reported_and_restarted_on_the_next_request() {
    let dir = tempfile::tempdir().unwrap();
    let engine = LocalEngine::default();
    engine
        .connection(&|| Ok(fake(dir.path(), 4245, FAKE_HOST, true)))
        .unwrap();
    assert!(wait_for(|| engine.status(true).state == "failed"));
    assert!(engine
        .status(true)
        .error
        .unwrap()
        .contains("stopped unexpectedly"));
    assert!(
        engine.status(false).error.is_none(),
        "an engine turned off shows no error"
    );
    engine
        .connection(&|| Ok(fake(dir.path(), 4246, FAKE_HOST, false)))
        .unwrap();
    assert_eq!(engine.status(true).port, Some(4246));
    engine.shutdown();
}

#[test]
fn a_host_that_never_becomes_ready_reports_its_error() {
    let dir = tempfile::tempdir().unwrap();
    let engine = LocalEngine::default();
    let error = engine
        .connection(&|| {
            Ok(fake(
                dir.path(),
                1,
                "echo 'Node is too old' >&2; exit 3",
                false,
            ))
        })
        .err()
        .unwrap();
    assert!(error.contains("did not start"), "{error}");
    assert!(error.contains("Node is too old"), "{error}");
    assert_eq!(engine.status(true).state, "failed");
    let launch_error = engine.connection(&|| Err("No Node".into())).err().unwrap();
    assert_eq!(launch_error, "No Node");
}

#[test]
fn requests_carry_the_host_token_and_restart_a_refusing_host() {
    let dir = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut authorization = String::new();
        let mut length = 0usize;
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let lower = line.to_ascii_lowercase();
            if let Some(value) = lower.strip_prefix("authorization:") {
                authorization = line[line.len() - value.len()..].trim().to_string();
            }
            if let Some(value) = lower.strip_prefix("content-length:") {
                length = value.trim().parse().unwrap();
            }
            if line == "\r\n" {
                break;
            }
        }
        let mut body = vec![0; length];
        reader.read_exact(&mut body).unwrap();
        let reply = r#"{"result":{"ok":true}}"#;
        write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
            reply.len()
        )
        .unwrap();
        (authorization, String::from_utf8(body).unwrap())
    });
    let engine = LocalEngine::default();
    let result = engine
        .request(
            &|| Ok(fake(dir.path(), port, FAKE_HOST, false)),
            "environment.describe",
            json!({}),
        )
        .unwrap();
    assert_eq!(result, json!({"ok": true}));
    let (authorization, body) = server.join().unwrap();
    let token = std::fs::read_to_string(dir.path().join("token")).unwrap();
    assert_eq!(authorization, format!("Bearer {token}"));
    let body: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["environmentId"], "env-test");
    assert_eq!(body["method"], "environment.describe");
    engine.shutdown();

    // Nothing listens on this port: the host is dropped and started again.
    let closed = TcpListener::bind("127.0.0.1:0").unwrap();
    let dead = closed.local_addr().unwrap().port();
    drop(closed);
    let engine = LocalEngine::default();
    let starts = std::sync::atomic::AtomicUsize::new(0);
    let error = engine
        .request(
            &|| {
                starts.fetch_add(1, Ordering::SeqCst);
                Ok(fake(dir.path(), dead, FAKE_HOST, false))
            },
            "environment.describe",
            json!({}),
        )
        .err()
        .unwrap();
    assert_eq!(starts.load(Ordering::SeqCst), 2);
    assert!(error.contains("local engine is not responding"), "{error}");
    engine.shutdown();
}

/// The real bundled host, when this checkout has built it and Node 24+
/// is installed: ephemeral port, stdin token, clean stop.
#[test]
fn runs_the_bundled_host_on_an_ephemeral_port() {
    let entry = Path::new(env!("CARGO_MANIFEST_DIR")).join("../build/host/irgat-host.mjs");
    let Ok(node) = node_binary() else { return };
    if !entry.is_file() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("host");
    let engine = LocalEngine::default();
    let launch = || {
        Ok(Launch {
            program: node.clone(),
            args: vec![
                entry.clone().into_os_string(),
                "serve".into(),
                "--data-dir".into(),
                data.clone().into_os_string(),
                "--port".into(),
                "0".into(),
                "--local-token-stdin".into(),
            ],
            env: vec![("PATH".into(), std::env::var("PATH").unwrap_or_default())],
            log: None,
        })
    };
    let described = engine
        .request(&launch, "environment.describe", json!({}))
        .unwrap();
    let status = engine.status(true);
    assert_eq!(
        described["environmentId"].as_str(),
        status.environment_id.as_deref()
    );
    assert_ne!(status.port, Some(3774));
    let token = engine.current().unwrap().unwrap().token;
    let db = std::fs::read(data.join("host.db")).unwrap();
    assert!(!db.windows(token.len()).any(|w| w == token.as_bytes()));
    engine.shutdown();
    assert!(wait_for(|| !data.join("running.json").exists()));
}

#[test]
fn streams_belong_to_their_window_and_a_replacement_wins() {
    let engine = LocalEngine::default();
    let (first, first_stop, _) = engine.register_stream("s1", "main").unwrap();
    let (second, _, second_ended) = engine.register_stream("s1", "main").unwrap();
    assert!(
        first_stop.load(Ordering::SeqCst),
        "the replaced reader stops"
    );
    assert!(
        !engine.finish_stream("s1", first),
        "an old reader cannot remove the new one"
    );
    let (_, other_stop, other_ended) = engine.register_stream("s2", "other").unwrap();
    engine.close_window_streams("main");
    assert!(!engine.finish_stream("s1", second));
    assert!(!other_stop.load(Ordering::SeqCst));
    engine.close_stream("s2");
    assert!(other_stop.load(Ordering::SeqCst));
    // A closing window or chat ends its stream silently.
    assert!(second_ended.lock().unwrap().is_none());
    assert!(other_ended.lock().unwrap().is_none());
    // Turning the engine off tells each open stream's chat why.
    let (_, stop, ended) = engine.register_stream("s3", "main").unwrap();
    engine.stop(false);
    assert!(stop.load(Ordering::SeqCst));
    assert_eq!(*ended.lock().unwrap(), Some(TURNED_OFF));
    let (_, _, ended) = engine.register_stream("s4", "main").unwrap();
    engine.shutdown();
    assert_eq!(*ended.lock().unwrap(), Some(QUITTING));
}

#[test]
fn only_host_methods_a_local_desktop_needs_are_proxied() {
    assert!(local_method("commands.dispatch"));
    assert!(local_method("sessions.sync"));
    assert!(!local_method("devices.revokeSelf"));
    assert!(!local_method("lifecycle"));
    assert!(valid_stream_id("abc-1_2"));
    assert!(!valid_stream_id("../x"));
    assert_eq!(parse_node_major("v24.21.0\n"), Some(24));
    assert_eq!(parse_node_major("22.1.0"), None);
}
