use super::*;

fn args(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_string()).collect()
}

#[test]
fn allows_known_catalog_args() {
    for provider in [None, Some("cursor"), Some("opencode")] {
        assert!(exec_args_allowed(provider, &args(&["--version"])));
        assert!(exec_args_allowed(provider, &args(&["--list-models"])));
        assert!(exec_args_allowed(provider, &args(&["models", "--verbose"])));
        assert!(exec_args_allowed(provider, &args(&["models", "--json"])));
        assert!(exec_args_allowed(provider, &args(&["models"])));
        assert!(exec_args_allowed(provider, &args(&["status", "--json"])));
        assert!(exec_args_allowed(provider, &args(&["agent", "list"])));
    }
}

#[test]
fn allows_service_args_only_for_opencode() {
    for service in [
        &["service", "status"][..],
        &["service", "start"][..],
        &["service", "get", "password"][..],
    ] {
        assert!(exec_args_allowed(Some("opencode"), &args(service)));
        assert!(!exec_args_allowed(None, &args(service)));
        assert!(!exec_args_allowed(Some("cursor"), &args(service)));
    }
}

#[test]
fn allows_grok_cleanup_only_for_one_valid_session_id() {
    let cleanup = args(&[
        "--no-auto-update",
        "sessions",
        "delete",
        "550e8400-e29b-41d4-a716-446655440000",
    ]);
    assert!(exec_args_allowed(Some("grok"), &cleanup));
    for provider in [None, Some("cursor"), Some("opencode")] {
        assert!(!exec_args_allowed(provider, &cleanup));
    }
    for id in ["", "--all", "../sessions", "invalid"] {
        let mut rejected = cleanup.clone();
        rejected[3] = id.to_string();
        assert!(!exec_args_allowed(Some("grok"), &rejected));
    }
    let mut extra = cleanup;
    extra.push("--all".to_string());
    assert!(!exec_args_allowed(Some("grok"), &extra));
}

#[test]
fn rejects_other_args() {
    for rejected in [
        &[][..],
        &["--help"][..],
        &["--version", "--json"][..],
        &["-c", "id"][..],
        &["agent", "list", "--json"][..],
        &["service", "stop"][..],
        &["service", "get"][..],
        &["service", "status", "--json"][..],
    ] {
        assert!(!exec_args_allowed(Some("opencode"), &args(rejected)));
    }
}
