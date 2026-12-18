//! The HTTP layer end to end: a real listener on an ephemeral loopback
//! port, driven over raw TCP, with a fake bridge standing in for the app.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::sync::Arc;
use std::time::Duration;

use serde_json::json;

use super::http;
use super::portal::{Portal, MEMBER_STREAMS};
use super::tests::{input, FakeBridge};

struct Reply {
    status: u16,
    head: String,
    body: String,
}

fn send(port: u16, method: &str, path: &str, headers: &[(&str, &str)], body: &[u8]) -> TcpStream {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    let mut head =
        format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n");
    if !headers.iter().any(|(name, _)| *name == "Content-Length") {
        head.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).unwrap();
    stream.write_all(body).unwrap();
    stream
}

fn call(port: u16, method: &str, path: &str, headers: &[(&str, &str)], body: &[u8]) -> Reply {
    let mut raw = String::new();
    let _ = send(port, method, path, headers, body).read_to_string(&mut raw);
    let (head, body) = raw.split_once("\r\n\r\n").unwrap_or((&raw, ""));
    Reply {
        status: head
            .split(' ')
            .nth(1)
            .and_then(|s| s.parse().ok())
            .unwrap_or(0),
        head: head.to_string(),
        body: body.to_string(),
    }
}

/// Reads an event stream until a line containing `needle`.
fn read_until(reader: &mut impl BufRead, needle: &str) -> bool {
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => return false,
            Ok(_) if line.contains(needle) => return true,
            Ok(_) => {}
        }
    }
}

#[test]
fn the_server_serves_logs_in_relays_streams_and_refuses_over_a_real_socket() {
    let dir = tempfile::tempdir().unwrap();
    let portal = Arc::new(Portal::open(dir.path().to_path_buf()));
    let (member, code) = portal.create(input("Ahmet", &["support"], 0)).unwrap();
    let bridge = Arc::new(FakeBridge::ok());
    let assets = |path: &str| {
        (path == "/assets/team-1.js").then(|| (b"js".to_vec(), "text/javascript".to_string()))
    };
    let (served_portal, served_bridge) = (Arc::clone(&portal), Arc::clone(&bridge));
    let running = http::listen(0, move |request, stop| {
        http::serve(request, &assets, &served_portal, &*served_bridge, stop)
    })
    .unwrap();
    let port = running.port;
    assert_ne!(port, 0);

    // Static files: the page (its stand-in until built) and bundles only.
    let page = call(port, "GET", "/", &[], b"");
    assert_eq!(page.status, 503, "a stand-in page is not a working portal");
    assert!(page.head.contains("Content-Security-Policy") && page.body.contains("Team Portal"));
    assert_eq!(call(port, "GET", "/assets/team-1.js", &[], b"").status, 200);
    assert_eq!(call(port, "GET", "/index.html", &[], b"").status, 404);
    assert_eq!(call(port, "GET", "/api/overview", &[], b"").status, 404);

    // Login.
    let bad = json!({"code": "IRG-0000-0000-0000"}).to_string();
    assert_eq!(
        call(port, "POST", "/api/login", &[], bad.as_bytes()).status,
        401
    );
    let good = json!({"code": code}).to_string();
    let https = [("X-Forwarded-Proto", "https")];
    let login = call(port, "POST", "/api/login", &https, good.as_bytes());
    assert_eq!(login.status, 200, "{}", login.body);
    let set_cookie = login
        .head
        .lines()
        .find_map(|line| line.strip_prefix("Set-Cookie: "))
        .unwrap();
    assert!(set_cookie.contains("HttpOnly") && set_cookie.ends_with("; Secure"));
    let cookie = set_cookie.split(';').next().unwrap().to_string();
    let signed_in = [("Cookie", cookie.as_str())];

    // Relayed calls, and a cross-site write.
    assert_eq!(call(port, "GET", "/api/chats", &[], b"").status, 401);
    assert_eq!(call(port, "GET", "/api/chats", &signed_in, b"").status, 200);
    let chat = json!({"irgatId": "support", "text": "hello"}).to_string();
    let origin = format!("http://127.0.0.1:{port}");
    let same = [("Cookie", cookie.as_str()), ("Origin", origin.as_str())];
    assert_eq!(
        call(port, "POST", "/api/chats", &same, chat.as_bytes()).status,
        200
    );
    let evil = [
        ("Cookie", cookie.as_str()),
        ("Origin", "https://evil.example"),
    ];
    assert_eq!(
        call(port, "POST", "/api/chats", &evil, chat.as_bytes()).status,
        403
    );
    assert_eq!(bridge.actions(), ["team.chats", "team.createChat"]);

    // Body limits are refused from the declared length, before any read.
    let big = [("Cookie", cookie.as_str()), ("Content-Length", "20000000")];
    assert_eq!(call(port, "POST", "/api/upload", &big, b"").status, 413);
    let big_json = [("Cookie", cookie.as_str()), ("Content-Length", "300000")];
    assert_eq!(call(port, "POST", "/api/chats", &big_json, b"").status, 413);
    let file = [
        ("Cookie", cookie.as_str()),
        ("X-File-Name", "notes%20v1.txt"),
    ];
    let uploaded = call(port, "POST", "/api/upload", &file, b"hello");
    assert_eq!(uploaded.status, 200, "{}", uploaded.body);
    assert!(uploaded.body.contains("notes v1.txt"));

    // Event streams: scoped to the member, and capped per member.
    let mut streams = Vec::new();
    for _ in 0..MEMBER_STREAMS {
        let stream = send(port, "GET", "/api/events", &signed_in, b"");
        let mut reader = BufReader::new(stream);
        assert!(read_until(&mut reader, "connected"));
        streams.push(reader);
    }
    assert_eq!(
        call(port, "GET", "/api/events", &signed_in, b"").status,
        429
    );
    assert_eq!(
        portal
            .events
            .notify(std::slice::from_ref(&member.id), r#"{"type":"chats"}"#),
        MEMBER_STREAMS
    );
    assert!(read_until(&mut streams[0], r#"data: {"type":"chats"}"#));

    // Revoking ends the open streams.
    portal.revoke(&member.id).unwrap();
    assert!(read_until(&mut streams[1], r#"data: {"type":"chats"}"#));
    assert!(!read_until(&mut streams[1], "data:"), "the stream ends");
    assert_eq!(call(port, "GET", "/api/chats", &signed_in, b"").status, 401);
    drop(streams);
    running.stop();
    assert!(
        TcpStream::connect(("127.0.0.1", port)).is_err(),
        "stopped means closed"
    );
}
