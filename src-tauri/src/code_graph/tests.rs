use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use super::config::{self, Meta, Settings};
use super::{mcp, remote, runner};

#[test]
fn settings_default_on_with_30_minute_refresh_and_migrate() {
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(
        config::load_settings(dir.path()),
        Settings {
            enabled: true,
            auto_refresh_minutes: 30,
            auto_build_active: false,
            include_remote: true,
        }
    );
    // An older or partial file keeps its values and fills the rest.
    std::fs::write(
        dir.path().join(config::CONFIG_FILE),
        r#"{"enabled":false,"old":1}"#,
    )
    .unwrap();
    assert_eq!(
        config::load_settings(dir.path()),
        Settings {
            enabled: false,
            auto_refresh_minutes: 30,
            auto_build_active: false,
            include_remote: true,
        }
    );
    let saved = Settings {
        enabled: true,
        auto_refresh_minutes: 0,
        auto_build_active: true,
        include_remote: false,
    };
    config::save_settings(dir.path(), &saved).unwrap();
    assert_eq!(config::load_settings(dir.path()), saved);
    // A corrupt file falls back to the defaults rather than failing.
    std::fs::write(dir.path().join(config::CONFIG_FILE), "{").unwrap();
    assert_eq!(config::load_settings(dir.path()), Settings::default());
}

#[test]
fn meta_reads_old_shapes_and_round_trips() {
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(config::read_meta(dir.path()), Meta::default());
    std::fs::write(dir.path().join(config::META_FILE), r#"{"nodes":3}"#).unwrap();
    assert_eq!(config::read_meta(dir.path()).nodes, 3);
    let meta = Meta {
        root: "/p".into(),
        nodes: 6,
        edges: 8,
        communities: 2,
        updated_at: Some(1),
        last_error: Some("x".into()),
    };
    config::write_meta(dir.path(), &meta).unwrap();
    assert_eq!(config::read_meta(dir.path()), meta);
}

#[test]
fn stores_each_project_outside_it_by_hash() {
    let data = Path::new("/data");
    let a = config::project_dir(data, Path::new("/Users/me/a"));
    let b = config::project_dir(data, Path::new("/Users/me/b"));
    assert_ne!(a, b);
    assert!(a.starts_with("/data/code-graph"));
    assert_eq!(a.file_name().unwrap().len(), 64);
    assert!(config::root_key("remote://env/home/me/p").is_err());
}

#[test]
fn counts_nodes_edges_and_communities() {
    let raw = r#"{"nodes":[{"id":"a","community":0},{"id":"b","community":1},{"id":"c","community":1},{"id":"d"}],
        "links":[{"source":"a","target":"b"},{"source":"b","target":"c"}]}"#;
    assert_eq!(config::graph_counts(raw).unwrap(), (4, 2, 2));
    assert_eq!(
        config::graph_counts(r#"{"nodes":[],"edges":[{}]}"#).unwrap(),
        (0, 1, 0)
    );
    assert!(config::graph_counts("nope").is_err());
}

#[test]
fn excerpt_keeps_summary_sections_and_caps_length() {
    let report = "# Graph Report\n\n## Corpus Check\n- x\n\n## Summary\n- 6 nodes\n\n## Graph Freshness\n- Run `graphify update .`\n\n## God Nodes (most connected)\n1. `a()`\n";
    let excerpt = mcp::report_excerpt(report);
    assert!(excerpt.contains("6 nodes"));
    assert!(excerpt.contains("`a()`"));
    assert!(!excerpt.contains("graphify update"));
    assert!(!excerpt.contains("Corpus"));
    let long = format!("## Summary\n{}", "ş".repeat(5_000));
    let capped = mcp::report_excerpt(&long);
    assert_eq!(capped.chars().count(), mcp::SUMMARY_CHARS);
    assert!(capped.ends_with('…'));
}

#[test]
fn finds_the_project_graph_from_a_subfolder() {
    let data = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let sub = project.path().join("src/deep");
    std::fs::create_dir_all(&sub).unwrap();
    let cwd = sub.to_string_lossy().into_owned();
    assert!(mcp::ready_dir(data.path(), &cwd).is_none());
    let key = config::root_key(&project.path().to_string_lossy()).unwrap();
    let out = config::project_dir(data.path(), &key);
    std::fs::create_dir_all(&out).unwrap();
    std::fs::write(out.join(config::GRAPH_FILE), "{}").unwrap();
    assert_eq!(mcp::ready_dir(data.path(), &cwd), Some(out.clone()));

    let spec = mcp::launch_spec(&out, (PathBuf::from("/bin/graphify-mcp"), vec![]));
    assert_eq!(spec.name, "graphify");
    assert_eq!(spec.command, "/bin/graphify-mcp");
    assert_eq!(
        spec.args,
        vec![out.join("graph.json").to_string_lossy().into_owned()]
    );
    assert!(spec
        .env
        .iter()
        .any(|(k, v)| k == "GRAPHIFY_OUT" && Path::new(v) == out));
}

#[test]
fn build_runs_offline_code_only_steps() {
    let steps = runner::build_steps(Path::new("/p"), Path::new("/o"), true);
    let text: Vec<Vec<String>> = steps
        .iter()
        .map(|s| s.iter().map(|a| a.to_string_lossy().into_owned()).collect())
        .collect();
    assert_eq!(text[0], ["extract", "/p", "--code-only", "--force"]);
    assert_eq!(
        text[1],
        [
            "cluster-only",
            "/p",
            "--graph",
            "/o/graph.json",
            "--no-label"
        ]
    );
    assert_eq!(
        runner::build_steps(Path::new("/p"), Path::new("/o"), false)[0].len(),
        3
    );

    let cmd = runner::graphify_command(Path::new("/bin/graphify"), Path::new("/o"), &[]);
    assert_eq!(cmd.get_current_dir(), Some(Path::new("/o")));
    let envs: Vec<_> = cmd
        .get_envs()
        .map(|(k, _)| k.to_string_lossy().into_owned())
        .collect();
    assert!(envs.contains(&"GRAPHIFY_OUT".to_string()));
    assert!(!envs.iter().any(|k| k.ends_with("_API_KEY")));
}

#[test]
fn looks_for_tools_where_mac_installs_put_them() {
    let paths = runner::candidates("graphify", Some(Path::new("/Users/me")), None);
    assert_eq!(
        paths,
        [
            "/opt/homebrew/bin/graphify",
            "/Users/me/.local/bin/graphify",
            "/usr/local/bin/graphify",
            "/Users/me/.local/share/uv/tools/graphifyy/bin/graphify",
        ]
        .map(PathBuf::from)
    );
}

/// With Graphify installed, a real build leaves the project's git status clean.
#[test]
fn real_build_never_writes_into_the_project() {
    let Some(graphify) = runner::find("graphify") else {
        return;
    };
    let project = tempfile::tempdir().unwrap();
    let out = tempfile::tempdir().unwrap();
    let root = project.path();
    std::fs::write(
        root.join("m.py"),
        "def a():\n    return b()\n\ndef b():\n    return 1\n",
    )
    .unwrap();
    let git = |args: &[&str]| {
        std::process::Command::new("git")
            .args(args)
            .current_dir(root)
            .output()
            .unwrap()
    };
    git(&["init", "-q"]);
    git(&["add", "-A"]);
    git(&[
        "-c",
        "user.email=t@t",
        "-c",
        "user.name=t",
        "commit",
        "-qm",
        "init",
    ]);
    let cancel = AtomicBool::new(false);
    for args in runner::build_steps(root, out.path(), false) {
        runner::run_step(&graphify, out.path(), &args, &cancel).unwrap();
    }
    let raw = std::fs::read_to_string(out.path().join(config::GRAPH_FILE)).unwrap();
    assert!(config::graph_counts(&raw).unwrap().0 >= 2);
    assert!(out.path().join(config::REPORT_FILE).is_file());
    let status = git(&["status", "--porcelain", "--ignored"]);
    assert_eq!(String::from_utf8_lossy(&status.stdout), "");
}

#[test]
fn frame_serves_only_stored_graphs_by_hash() {
    let data = tempfile::tempdir().unwrap();
    let out = config::project_dir(data.path(), Path::new("/p"));
    std::fs::create_dir_all(&out).unwrap();
    std::fs::write(out.join(config::HTML_FILE), "<html></html>").unwrap();
    let id = out.file_name().unwrap().to_string_lossy().into_owned();
    assert_eq!(
        super::stored_html(data.path(), &id).as_deref(),
        Some("<html></html>")
    );
    assert!(super::stored_html(data.path(), "../../etc").is_none());
    assert!(super::stored_html(data.path(), &"a".repeat(64)).is_none());
}

#[test]
fn settings_written_before_include_remote_turn_it_on() {
    let dir = tempfile::tempdir().unwrap();
    // A v2.19 file: no includeRemote yet.
    std::fs::write(
        dir.path().join(config::CONFIG_FILE),
        r#"{"enabled":true,"autoRefreshMinutes":15,"autoBuildActive":true}"#,
    )
    .unwrap();
    let loaded = config::load_settings(dir.path());
    assert!(loaded.include_remote);
    assert_eq!(loaded.auto_refresh_minutes, 15);
    config::save_settings(
        dir.path(),
        &Settings {
            include_remote: false,
            ..loaded
        },
    )
    .unwrap();
    let raw = std::fs::read_to_string(dir.path().join(config::CONFIG_FILE)).unwrap();
    assert!(raw.contains(r#""includeRemote": false"#));
    assert!(!config::load_settings(dir.path()).include_remote);
}

#[test]
fn remote_graph_ids_are_strict() {
    let hash = "a".repeat(64);
    let env = "0b6f3c1e-7f43-4a55-9d0e-2a3f1c9b8e10";
    let id = format!("remote-{env}-{hash}");
    assert_eq!(remote::parse_graph_id(&id), Some((env, hash.as_str())));
    let data = Path::new("/data");
    assert_eq!(
        remote::cache_path(data, &id).unwrap(),
        PathBuf::from(format!("/data/code-graph/remote-cache/{env}/{hash}.html"))
    );
    for bad in [
        format!("remote--{hash}"),
        format!("remote-../x-{hash}"),
        format!("remote-{env}-{}", "g".repeat(64)),
        format!("remote-{env}{hash}"),
        "remote-".to_string(),
        hash.clone(),
    ] {
        assert_eq!(remote::cache_path(data, &bad), None, "{bad}");
    }
    // A bad id never reads the cache, and a local id never reads it either.
    assert!(super::stored_html(data, "remote-x/../../etc").is_none());
}

#[test]
fn remote_host_statuses_map_calmly() {
    let hash = "b".repeat(64);
    let item = serde_json::json!({
        "root": "/srv/app", "state": "ready", "nodes": 4, "edges": 3,
        "communities": 2, "updatedAt": 7, "lastError": null, "hasHtml": true,
        "htmlTooLarge": false, "hasReport": true, "graphId": hash,
    });
    let status = remote::from_host("remote://env1/srv/app", "env1", &item);
    assert_eq!(status.state, "ready");
    assert_eq!(status.root, "remote://env1/srv/app");
    assert_eq!(
        status.graph_id.as_deref(),
        Some(format!("remote-env1-{hash}").as_str())
    );
    assert_eq!(status.nodes, 4);
    // Unknown states and ids from a host are never trusted.
    let odd = serde_json::json!({"state": "weird", "graphId": "../x"});
    let status = remote::from_host("remote://env1/srv/app", "env1", &odd);
    assert_eq!(status.state, "none");
    assert_eq!(status.graph_id, None);
    assert_eq!(
        remote::classify("Host rejected request: Unsupported host method".into()),
        remote::HostError::Unsupported
    );
    assert_eq!(
        remote::classify("Host returned HTTP 404".into()),
        remote::HostError::Unsupported
    );
    assert!(matches!(
        remote::classify("Machine is unreachable.".into()),
        remote::HostError::Offline(_)
    ));
    assert_eq!(
        remote::unavailable("remote://e/p", remote::HOST_UNSUPPORTED, None).state,
        "hostUnsupported"
    );
}

#[test]
fn remote_html_chunks_join_and_stay_capped() {
    use base64::Engine as _;
    let b64 = |s: &[u8]| base64::engine::general_purpose::STANDARD.encode(s);
    let parts = [("<html>", false), ("graph</html>", true)];
    let mut offsets = Vec::new();
    let joined = remote::assemble_html(|offset| {
        offsets.push(offset);
        let (data, done) = parts[offsets.len() - 1];
        Ok(serde_json::json!({"data": b64(data.as_bytes()), "done": done}))
    })
    .unwrap();
    assert_eq!(joined, b"<html>graph</html>");
    assert_eq!(offsets, vec![0, 6]);
    // A host that never finishes or sends nothing is refused, not looped on.
    let empty = remote::assemble_html(|_| Ok(serde_json::json!({"data": "", "done": false})));
    assert!(empty.unwrap_err().contains("empty"));
    let big = vec![b'x'; 4 * 1024 * 1024];
    let endless =
        remote::assemble_html(|_| Ok(serde_json::json!({"data": b64(&big), "done": false})));
    assert!(endless.unwrap_err().contains("too large"));
    let bad = remote::assemble_html(|_| Ok(serde_json::json!({"data": "%%", "done": true})));
    assert!(bad.is_err());
    // Host errors pass through.
    assert_eq!(
        remote::assemble_html(|_| Err("offline".into())),
        Err("offline".into())
    );
}
