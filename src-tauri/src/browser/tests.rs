use super::*;
use super::{certs::*, cookies::*, favicon::*};

#[test]
fn import_replaces_a_site_and_its_subdomains_only() {
    let sites: std::collections::HashSet<String> = [".X.com", "accounts.example.org"]
        .iter()
        .map(|d| cookie_host(d))
        .collect();
    assert!(covered_by(&sites, &cookie_host("x.com")));
    assert!(covered_by(&sites, &cookie_host(".x.com")));
    assert!(covered_by(&sites, "api.x.com"));
    assert!(covered_by(&sites, "a.accounts.example.org"));
    // A parent or a sibling of an imported host keeps its cookies.
    assert!(!covered_by(&sites, "example.org"));
    assert!(!covered_by(&sites, "mail.example.org"));
    assert!(!covered_by(&sites, "notx.com"));
    assert!(!covered_by(&sites, "com"));
}

#[test]
fn session_cookies_are_kept_for_the_loaded_site_only() {
    assert_eq!(
        page_host("https://Mail.Example.org/inbox").as_deref(),
        Some("mail.example.org")
    );
    assert_eq!(page_host("about:blank"), None);
    assert_eq!(page_host("data:text/html,hi"), None);
    assert_eq!(site_of("mail.example.org"), "example.org");
    assert_eq!(site_of("a.b.example.org"), "example.org");
    assert_eq!(site_of("example.org"), "example.org");
    assert_eq!(site_of("www.bbc.co.uk"), "bbc.co.uk");
    assert_eq!(site_of("bbc.co.uk"), "bbc.co.uk");
    assert_eq!(site_of("x.de"), "x.de");
    assert_eq!(site_of("app.x.de"), "x.de");
    assert_eq!(site_of("t.co"), "t.co");
    assert_eq!(site_of("shop.example.com.tr"), "example.com.tr");
    assert_eq!(site_of("localhost"), "localhost");
    assert_eq!(site_of("192.168.1.20"), "192.168.1.20");
    assert_eq!(site_of("[::1]"), "[::1]");

    let site = site_of("app.example.org");
    assert!(in_site(site, &cookie_host(".example.org")));
    assert!(in_site(site, &cookie_host("app.example.org")));
    // A sibling API host's sign-in is kept too.
    assert!(in_site(site, &cookie_host("api.example.org")));
    assert!(!in_site(site, &cookie_host("ample.org")));
    assert!(!in_site(site, &cookie_host("example.org.evil.test")));
    assert!(!in_site(site, &cookie_host("other.test")));
    assert!(!in_site("", "example.org"));
}

#[test]
fn cert_trust_keys_are_one_lowercase_host_and_port() {
    assert_eq!(
        cert_trust_key("https://185.98.60.9:8007/#/dashboard").unwrap(),
        "185.98.60.9:8007"
    );
    assert_eq!(
        cert_trust_key("PVE.Example.LAN:8006").unwrap(),
        "pve.example.lan:8006"
    );
    assert_eq!(
        cert_trust_key("https://idrac.local").unwrap(),
        "idrac.local:443"
    );
    assert_eq!(cert_trust_key(" [::1]:9443 ").unwrap(), "[::1]:9443");
    for bad in [
        "",
        "   ",
        "*.example.com",
        "https://*:8006",
        "http://185.98.60.9:8007",
        "file:///etc/hosts",
        "https://user:pass@host:8006",
        "https://:8006",
        "host:99999",
    ] {
        assert!(cert_trust_key(bad).is_err(), "{bad:?} should be refused");
    }
}

#[test]
fn trusted_certs_round_trip_and_drop_edited_wildcards() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(TRUSTED_CERTS_FILE);
    assert!(load_trusted_certs(&path).unwrap().is_empty());
    std::fs::write(
        &path,
        r#"["PVE.lan:8006", "*.evil.test:443", "185.98.60.9:8007"]"#,
    )
    .unwrap();
    let set = load_trusted_certs(&path).unwrap();
    assert_eq!(
        set.iter().map(String::as_str).collect::<Vec<_>>(),
        ["185.98.60.9:8007", "pve.lan:8006"]
    );
    save_trusted_certs(&set, &path).unwrap();
    assert_eq!(load_trusted_certs(&path).unwrap(), set);
}

#[test]
fn challenge_hosts_map_to_the_same_keys() {
    assert_eq!(
        space_key("185.98.60.9", 8007).as_deref(),
        Some("185.98.60.9:8007")
    );
    assert_eq!(space_key("PVE.lan", 0).as_deref(), Some("pve.lan:443"));
    assert_eq!(space_key("::1", 8006).as_deref(), Some("[::1]:8006"));
    assert_eq!(space_key("", 443), None);
    assert_eq!(
        space_key("185.98.60.9", 8007),
        cert_trust_key("https://185.98.60.9:8007/").ok()
    );
}

#[test]
fn stale_bounds_updates_are_dropped() {
    let mut seqs = HashMap::new();
    let a = ("w".to_string(), "a".to_string());
    let b = ("w".to_string(), "b".to_string());
    assert!(newer(&mut seqs, &a, Some(5)));
    assert!(!newer(&mut seqs, &a, Some(4)));
    assert!(!newer(&mut seqs, &a, Some(5)));
    assert!(newer(&mut seqs, &b, Some(1)));
    assert!(newer(&mut seqs, &a, Some(6)));
    assert!(newer(&mut seqs, &a, None));
    assert_eq!(seqs[&a], 6);
}

#[test]
fn waiting_stops_at_the_count_the_deadline_or_when_senders_are_gone() {
    use std::{
        sync::mpsc,
        time::{Duration, Instant},
    };
    let (tx, rx) = mpsc::channel();
    for _ in 0..3 {
        tx.send(()).unwrap();
    }
    let soon = Instant::now() + Duration::from_millis(50);
    assert_eq!(wait_for(&rx, 2, soon), 2);
    assert_eq!(wait_for(&rx, 5, soon), 1);
    drop(tx);
    assert_eq!(wait_for(&rx, 1, Instant::now() + Duration::from_secs(5)), 0);
}

#[test]
fn favicons_must_be_images() {
    assert_eq!(icon_mime("image/png", "/x"), Some("image/png"));
    assert_eq!(icon_mime("Image/SVG+XML", "/i"), Some("image/svg+xml"));
    assert_eq!(
        icon_mime("application/octet-stream", "/favicon.ico"),
        Some("image/x-icon")
    );
    assert_eq!(icon_mime("text/html", "/favicon.ico"), None);
    assert_eq!(icon_mime("text/plain", "/icon"), None);
}

#[test]
fn presents_as_safari() {
    assert_eq!(
        safari_user_agent(Some("26.1")),
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 \
         (KHTML, like Gecko) Version/26.1 Safari/605.1.15"
    );
    for bad in [None, Some(""), Some("26.1; evil")] {
        assert!(safari_user_agent(bad).ends_with("Version/18.0 Safari/605.1.15"));
    }
}

#[test]
fn opens_only_web_addresses_outside_the_app() {
    let app = Url::parse("http://localhost:1420").unwrap();
    for value in [
        "https://example.com",
        "http://example.com/",
        "http://100.64.237.24:8088/",
        "http://localhost:3000",
        "http://127.0.0.1:8080/a",
        "http://[::1]:5173/a",
    ] {
        assert!(allowed_url(value, Some(&app)).is_ok(), "{value}");
    }
    for value in [
        "file:///etc/passwd",
        "javascript:alert(1)",
        "tauri://localhost",
        "https://tauri.localhost",
        "http://asset.localhost/a",
        "http://ipc.localhost/cmd",
        "http://localhost:1420/app",
        "https://user:pass@example.com",
        "data:text/html,hi",
        "about:blank",
        "not a url",
    ] {
        assert!(allowed_url(value, Some(&app)).is_err(), "{value}");
    }
}

#[test]
fn pages_may_load_inline_documents_but_not_app_or_file_urls() {
    let app = Url::parse("http://localhost:1420").unwrap();
    for value in [
        "about:blank",
        "about:srcdoc",
        "data:text/html,hi",
        "https://a.test",
    ] {
        assert!(allowed_navigation(value, Some(&app)), "{value}");
    }
    for value in [
        "file:///etc/passwd",
        "tauri://localhost",
        "http://localhost:1420/",
        "irgatartifact://x",
    ] {
        assert!(!allowed_navigation(value, Some(&app)), "{value}");
    }
}

#[test]
fn bounds_scale_with_ui_zoom_and_stay_inside_the_window() {
    let bounds = BrowserBounds {
        x: 100.0,
        y: 50.0,
        width: 2000.0,
        height: 300.0,
        viewport_width: 1000.0,
    };
    let rect = bounds.physical(2000, 1200).unwrap();
    let wry::dpi::Position::Physical(position) = rect.position else {
        panic!("physical position");
    };
    let wry::dpi::Size::Physical(size) = rect.size else {
        panic!("physical size");
    };
    assert_eq!((position.x, position.y), (200, 100));
    assert_eq!((size.width, size.height), (1800, 600));

    let empty = BrowserBounds {
        width: 0.0,
        ..bounds
    };
    assert!(empty.physical(2000, 1200).is_err());
}
