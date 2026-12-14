use super::*;
use std::os::unix::process::CommandExt;

/// A one-shot HTTP server on loopback answering with `reply`; the flag
/// says whether anything connected.
fn serve_once(reply: String) -> (u16, Arc<AtomicBool>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let hit = Arc::new(AtomicBool::new(false));
    let seen = Arc::clone(&hit);
    thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            seen.store(true, Ordering::SeqCst);
            let mut buf = [0u8; 4096];
            let _ = std::io::Read::read(&mut stream, &mut buf);
            let _ = std::io::Write::write_all(&mut stream, reply.as_bytes());
        }
    });
    (port, hit)
}

#[test]
fn harness_http_refuses_lookalike_hosts_and_does_not_follow_redirects() {
    for url in [
        "http://127.0.0.1:x@169.254.169.254/",
        "http://localhost:x@evil.example/",
        "http://localhost.attacker.example/",
        "http://127.0.0.1.attacker.example/",
    ] {
        let result = tauri::async_runtime::block_on(harness_http(
            url.into(),
            "GET".into(),
            None,
            None,
            Some(2_000),
        ));
        assert!(result.is_err(), "{url}");
    }
    let (target, followed) = serve_once("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nno".into());
    let (port, _) = serve_once(format!(
        "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{target}/\r\nContent-Length: 0\r\n\r\n"
    ));
    let response = tauri::async_runtime::block_on(harness_http(
        format!("http://127.0.0.1:{port}/"),
        "GET".into(),
        None,
        None,
        Some(5_000),
    ))
    .unwrap();
    assert_eq!(response.status, 302);
    thread::sleep(Duration::from_millis(100));
    assert!(
        !followed.load(Ordering::SeqCst),
        "the redirect was followed"
    );
}

fn spawn_group(script: &str) -> std::process::Child {
    Command::new("sh")
        .args(["-c", script])
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn test process")
}

fn wait_dead(pid: u32, child: &mut std::process::Child) -> bool {
    for _ in 0..40 {
        let _ = child.try_wait();
        let leader_gone = unsafe { libc::kill(pid as i32, 0) != 0 };
        let group_gone = unsafe { libc::kill(-(pid as i32), 0) != 0 };
        if leader_gone && group_gone {
            return true;
        }
        thread::sleep(Duration::from_millis(50));
    }
    false
}

/// A real child so `install_spawn` can be exercised directly, rather than
/// through a helper that re-states its condition.
fn live_child() -> (Arc<LiveChild>, std::process::Child) {
    let mut child = Command::new("sleep")
        .arg("30")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn test process");
    let pid = child.id();
    let stdin = child.stdin.take().expect("test child stdin");
    (
        Arc::new(LiveChild {
            cwd: PathBuf::from("/test"),
            stdin: Mutex::new(Box::new(stdin)),
            pid,
            account: None,
            kept: None,
        }),
        child,
    )
}

fn reap(mut child: std::process::Child) {
    let _ = child.kill();
    let _ = child.wait();
}

#[test]
fn a_reattached_kept_chat_keeps_its_worktree_and_account() {
    let root = std::env::temp_dir().join(format!("irgat-reattach-{}", uuid::Uuid::new_v4()));
    let worktree = root.join("worktree");
    let files = crate::kept::Files {
        dir: root.join("kept"),
    };
    std::fs::create_dir_all(&worktree).unwrap();
    std::fs::create_dir_all(&files.dir).unwrap();
    let mut child = Command::new("sleep")
        .arg("30")
        .process_group(0)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn test process");
    let pid = child.id();
    let stdin = child.stdin.take().unwrap();
    let account = HarnessAccount {
        provider: "claude".into(),
        id: "work".into(),
    };
    // What `harness_spawn` records, read back by the next app.
    files.save_pid(pid);
    files
        .save_meta(&crate::kept::Meta {
            cwd: worktree.clone(),
            account: Some(account.clone()),
        })
        .unwrap();
    let resume = crate::kept::resume_files(files.clone()).unwrap();

    let host = HarnessHost::new();
    let (epoch, kill_all, _) = host.begin_spawn("kept");
    let live = reattached_child(&resume, Box::new(stdin), Arc::new(AtomicBool::new(false)));
    assert_eq!(live.account.as_ref(), Some(&account));
    assert!(host
        .install_spawn("kept".into(), epoch, kill_all, Arc::new(live))
        .is_none());
    assert!(host.has_working_dir(&worktree));
    assert!(!host.has_working_dir(&root.join("other")));

    host.kill_account("claude", "other");
    assert!(host.has_child("kept"));
    host.kill_account("claude", "work");
    assert!(!host.has_child("kept"));
    let _ = child.wait();
    assert!(!process_alive(pid));
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_kept_chat_without_metadata_still_reattaches() {
    let root = std::env::temp_dir().join(format!("irgat-reattach-{}", uuid::Uuid::new_v4()));
    let files = crate::kept::Files { dir: root.clone() };
    std::fs::create_dir_all(&root).unwrap();
    files.save_pid(1);
    let resume = crate::kept::resume_files(files).unwrap();
    assert!(resume.meta.is_none());
    let live = reattached_child(
        &resume,
        Box::new(std::io::sink()),
        Arc::new(AtomicBool::new(false)),
    );
    assert!(live.account.is_none());
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn install_spawn_keeps_a_child_nothing_cancelled() {
    let host = HarnessHost::new();
    let (epoch, kill_all, _) = host.begin_spawn("s1");
    let (live, child) = live_child();
    let pid = live.pid;
    assert!(host
        .install_spawn("s1".into(), epoch, kill_all, live)
        .is_none());
    assert_eq!(host.get("s1").map(|live| live.pid), Some(pid));
    reap(child);
}

#[test]
fn install_spawn_rejects_a_child_killed_mid_spawn() {
    let host = HarnessHost::new();
    let (epoch, kill_all, _) = host.begin_spawn("s1");
    host.kill_session("s1");
    let (live, child) = live_child();
    assert!(host
        .install_spawn("s1".into(), epoch, kill_all, live)
        .is_some());
    assert!(host.get("s1").is_none());
    reap(child);
}

#[test]
fn install_spawn_rejects_a_child_after_kill_all() {
    let host = HarnessHost::new();
    let (epoch, kill_all, _) = host.begin_spawn("s1");
    host.kill_all();
    let (live, child) = live_child();
    assert!(host
        .install_spawn("s1".into(), epoch, kill_all, live)
        .is_some());
    assert!(host.get("s1").is_none());
    reap(child);
}

#[test]
fn kill_during_spawn_invalidates_the_stamp() {
    let host = HarnessHost::new();
    let (epoch, kill_all, prev) = host.begin_spawn("s1");
    assert!(prev.is_none());
    assert!(host.spawn_stamp_current("s1", epoch, kill_all));
    host.kill_session("s1");
    assert!(!host.spawn_stamp_current("s1", epoch, kill_all));
}

#[test]
fn overlapping_spawn_invalidates_the_earlier_one() {
    let host = HarnessHost::new();
    let first = host.begin_spawn("s1");
    let second = host.begin_spawn("s1");
    assert!(!host.spawn_stamp_current("s1", first.0, first.1));
    assert!(host.spawn_stamp_current("s1", second.0, second.1));
}

#[test]
fn kill_all_rejects_an_in_flight_spawn() {
    let host = HarnessHost::new();
    let (epoch, kill_all, _) = host.begin_spawn("s1");
    host.kill_all();
    assert!(!host.spawn_stamp_current("s1", epoch, kill_all));
}

#[test]
fn terminate_reaps_the_process_group() {
    let mut child = spawn_group("sleep 30 & sleep 30");
    let pid = child.id();
    assert!(tree_alive(pid));
    terminate_after(pid, Duration::from_millis(100));
    if !wait_dead(pid, &mut child) {
        let _ = child.kill();
        panic!("process group survived terminate");
    }
}

#[test]
fn kill_completes_while_a_stdin_write_is_blocked() {
    use std::io::Write;
    let host = HarnessHost::new();
    // `sleep` never drains stdin: filling the pipe wedges the writer while
    // it holds the stdin mutex — the worst case recovery must survive.
    let (live, mut child) = live_child();
    host.lock_inner()
        .children
        .insert("wedged".to_string(), live.clone());
    let writer = thread::spawn(move || {
        let payload = vec![b'x'; 8 * 1024 * 1024];
        let mut stdin = live.stdin.lock().unwrap_or_else(|e| e.into_inner());
        let _ = stdin.write_all(&payload);
    });
    thread::sleep(Duration::from_millis(200));
    // Kill needs neither the stdin mutex nor the writer's thread.
    let live = host
        .kill_session("wedged")
        .expect("wedged child registered");
    terminate(live.pid);
    let deadline = Instant::now() + Duration::from_secs(15);
    while !writer.is_finished() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(50));
    }
    assert!(writer.is_finished(), "blocked write survived the kill");
    let _ = writer.join();
    let _ = child.wait();
}

#[test]
fn terminate_escalates_to_sigkill() {
    let mut child = spawn_group("trap '' TERM; while true; do sleep 1; done");
    let pid = child.id();
    assert!(tree_alive(pid));
    terminate_after(pid, Duration::from_millis(150));
    if !wait_dead(pid, &mut child) {
        let _ = child.kill();
        panic!("SIGTERM-ignoring process survived SIGKILL escalate");
    }
}

/// A command the agent started in a group of its own, as Antigravity does.
/// It reports its pid once it leads that group.
fn spawn_with_stray() -> (std::process::Child, u32) {
    let mut child = Command::new("sh")
        .args([
            "-c",
            "perl -e 'setpgrp(0, 0); $| = 1; print \"$$\\n\"; exec qw(sleep 30)' & wait",
        ])
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn test process");
    let mut line = String::new();
    BufReader::new(child.stdout.take().expect("piped stdout"))
        .read_line(&mut line)
        .expect("read the stray's pid");
    let stray = line.trim().parse().expect("the stray's pid");
    (child, stray)
}

fn gone_within(pid: u32, wait: Duration) -> bool {
    let deadline = Instant::now() + wait;
    while Instant::now() < deadline {
        if !tree_alive(pid) {
            return true;
        }
        thread::sleep(Duration::from_millis(20));
    }
    false
}

#[test]
fn terminate_reaches_a_command_in_its_own_group() {
    let (mut child, stray) = spawn_with_stray();
    terminate_after(child.id(), Duration::from_millis(100));
    let stopped = gone_within(stray, Duration::from_secs(3));
    let _ = child.wait();
    if !stopped {
        unsafe { libc::kill(stray as i32, libc::SIGKILL) };
        panic!("a command in its own group outlived its agent");
    }
}

#[test]
fn quitting_reaches_a_command_in_its_own_group() {
    let (mut child, stray) = spawn_with_stray();
    terminate_all(&[child.id()]);
    let stopped = gone_within(stray, Duration::from_secs(3));
    let _ = child.wait();
    if !stopped {
        unsafe { libc::kill(stray as i32, libc::SIGKILL) };
        panic!("a command in its own group outlived the quit");
    }
}

#[test]
fn terminate_escalates_after_group_leader_exits() {
    let mut child = spawn_group(
        "trap 'exit 0' TERM; sh -c 'trap \"\" TERM; while true; do sleep 1; done' & wait",
    );
    let pid = child.id();
    assert!(tree_alive(pid));
    terminate_after(pid, Duration::from_millis(150));
    if !wait_dead(pid, &mut child) {
        let _ = child.kill();
        panic!("process group survived after its leader exited");
    }
}

fn live_group(script: &str) -> (Arc<LiveChild>, std::process::Child) {
    let mut child = Command::new("sh")
        .args(["-c", script])
        .process_group(0)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn grouped child");
    let pid = child.id();
    let stdin = child.stdin.take().expect("grouped child stdin");
    (
        Arc::new(LiveChild {
            cwd: PathBuf::from("/test"),
            stdin: Mutex::new(Box::new(stdin)),
            pid,
            account: None,
            kept: None,
        }),
        child,
    )
}

#[test]
fn kill_all_reaps_term_ignoring_children_before_return() {
    let host = HarnessHost::new();
    let (epoch, kill_all, _) = host.begin_spawn("s1");
    let (live, child) = live_group("trap '' TERM; while true; do sleep 1; done");
    let pid = live.pid;
    // `harness_spawn` always leaves a thread owning the `Child`. Without one
    // the SIGKILLed leader lingers as a zombie that `kill(pid, 0)` still
    // answers, so the test would not be exercising the real shutdown.
    let waiter = thread::spawn(move || {
        let mut child = child;
        let _ = child.wait();
    });
    assert!(host
        .install_spawn("s1".into(), epoch, kill_all, live)
        .is_none());
    host.kill_all();
    let alive = tree_alive(pid);
    let _ = waiter.join();
    assert!(
        !alive,
        "kill_all returned while the harness tree was still alive"
    );
}

#[test]
fn reap_snapshots_kills_a_marked_orphan() {
    let mut child = Command::new("sh")
        .args(["-c", "trap '' TERM; while true; do sleep 1; done"])
        .process_group(0)
        .env(HARNESS_PARENT_ENV, "2147483646")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn marked orphan");
    let pid = child.id();
    reap_snapshots(
        &[ProcessSnapshot {
            pid,
            ppid: 1,
            args: "/Users/n/.local/bin/cursor-agent acp".into(),
            harness_parent: Some(2_147_483_646),
        }],
        std::process::id(),
    );
    if !wait_dead(pid, &mut child) {
        let _ = child.kill();
        panic!("marked orphan survived reap_snapshots");
    }
}

#[test]
fn reap_snapshots_spares_children_of_this_process() {
    let mut child = Command::new("sleep")
        .arg("30")
        .process_group(0)
        .env(HARNESS_PARENT_ENV, std::process::id().to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn live child");
    let pid = child.id();
    reap_snapshots(
        &[ProcessSnapshot {
            pid,
            ppid: std::process::id(),
            args: "sleep 30".into(),
            harness_parent: Some(std::process::id()),
        }],
        std::process::id(),
    );
    if !tree_alive(pid) {
        let _ = child.try_wait();
        panic!("reap_snapshots killed a child of this process");
    }
    reap(child);
}

/// The marker is what lets the next launch tell a crashed run's leftovers
/// from a live instance's children. Every spawn funnels through
/// `isolate_child`, so losing it here silently un-reaps probes and shells.
#[cfg(unix)]
#[test]
fn only_text_file_busy_is_worth_respawning_for() {
    assert!(is_text_file_busy(&std::io::Error::from_raw_os_error(
        libc::ETXTBSY
    )));
    assert!(!is_text_file_busy(&std::io::Error::from_raw_os_error(
        libc::ENOENT
    )));
    assert!(!is_text_file_busy(&std::io::Error::other("no errno")));
}

#[test]
fn isolate_child_stamps_the_reap_marker() {
    let pid = std::process::id().to_string();
    let mut cmd = Command::new("true");
    isolate_child(&mut cmd);
    assert!(cmd.get_envs().any(|(key, value)| {
        key == std::ffi::OsStr::new(HARNESS_PARENT_ENV)
            && value == Some(std::ffi::OsStr::new(pid.as_str()))
    }));
}

#[test]
fn runtime_binary_paths_stay_fixed_for_the_process() {
    let runtime = Mutex::new(None);
    let old = HashMap::from([("cursor".to_string(), "/old".to_string())]);
    let new = HashMap::from([("cursor".to_string(), "/new".to_string())]);

    assert_eq!(initialize_runtime_binary_paths(&runtime, old.clone()), old);
    assert_eq!(initialize_runtime_binary_paths(&runtime, new), old);
}

#[cfg(unix)]
#[test]
fn mcp_commands_use_active_configured_binaries() {
    use std::os::unix::fs::PermissionsExt;

    let root = std::env::temp_dir().join(format!("irgat-mcp-binaries-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let host = HarnessHost::new();
    let mut paths = HashMap::new();
    for (provider, filename) in [
        ("claude", "claude"),
        ("codex", "codex"),
        ("cursor", "cursor-agent"),
        ("opencode", "opencode"),
    ] {
        let binary = root.join(filename);
        std::fs::write(
            &binary,
            format!("#!/bin/sh\nif [ \"$1\" = --version ]; then echo '{provider} 2.3.4'; else printf '%s\\n' \"$@\"; fi\n"),
        ).unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
        paths.insert(provider.to_string(), binary.to_string_lossy().into_owned());
    }
    initialize_runtime_binary_paths(&host.runtime_binary_paths, paths.clone());
    initialize_runtime_binary_paths(&host.runtime_binary_paths, HashMap::new());
    let cwd = root.to_string_lossy().into_owned();
    for (provider, path) in &paths {
        let active = host.runtime_binary_path(provider).unwrap();
        assert_eq!(&active, path);
        let binary = resolve_mcp_binary(provider, Some(&active)).unwrap();
        assert_eq!(binary, PathBuf::from(path));
        assert_eq!(
            mcp_command(
                binary,
                vec!["mcp".into(), "login".into(), "docs".into()],
                cwd.clone(),
                Duration::from_secs(5),
            )
            .unwrap(),
            "mcp\nlogin\ndocs"
        );
    }
    assert_eq!(
        claude_mcp_command(
            vec!["mcp".into(), "list".into()],
            cwd.clone(),
            Duration::from_secs(5),
            paths.get("claude").map(String::as_str),
        )
        .unwrap(),
        "mcp\nlist"
    );
    for provider in ["claude", "codex"] {
        let config = serde_json::json!({"command":"node","args":["docs"]});
        let (binary, args) = mcp_add_args(
            provider,
            "user",
            "docs",
            &config,
            paths.get(provider).map(String::as_str),
        )
        .unwrap();
        assert_eq!(binary, PathBuf::from(&paths[provider]));
        assert_eq!(
            &args[..3],
            [
                "mcp",
                if provider == "claude" {
                    "add-json"
                } else {
                    "add"
                },
                "docs"
            ]
        );
        add_mcp_via_cli(
            provider,
            "user",
            &cwd,
            "docs",
            &config,
            paths.get(provider).map(String::as_str),
        )
        .unwrap();
    }
    assert_eq!(
        remove_mcp_via_cli(
            "codex",
            &cwd,
            "docs",
            paths.get("codex").map(String::as_str)
        ),
        Ok(())
    );
    assert!(remove_mcp_via_cli(
        "claude",
        &cwd,
        "docs",
        paths.get("claude").map(String::as_str)
    )
    .is_err());
    assert!(remove_mcp_via_cli(
        "codex",
        &cwd,
        "../docs",
        paths.get("codex").map(String::as_str)
    )
    .is_err());
    assert_eq!(
        opencode_major_version(&cwd, paths.get("opencode").map(String::as_str)),
        Ok(2)
    );
    assert!(resolve_mcp_binary(
        "claude",
        Some(&root.join("missing/claude").to_string_lossy())
    )
    .is_err());
    assert!(resolve_mcp_binary("claude", paths.get("codex").map(String::as_str)).is_err());
    assert!(resolve_mcp_binary("pi", paths.get("claude").map(String::as_str)).is_err());
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[test]
fn configured_binary_paths_fail_closed_and_stay_exact() {
    use std::os::unix::fs::PermissionsExt;

    let dir =
        std::env::temp_dir().join(format!("irgat-configured-binaries-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let codex = dir.join("codex");
    let opencode = dir.join("opencode");
    let cursor_agent = dir.join("cursor-agent");
    let decoy = dir.join("codex.sh");
    let antigravity = dir.join("agy_acp_server");
    let antigravity_wrapper = dir.join("agy_acp_server.par");
    for path in [
        &codex,
        &opencode,
        &cursor_agent,
        &decoy,
        &antigravity,
        &antigravity_wrapper,
    ] {
        let script: &[u8] =
            if path == &decoy || path == &antigravity || path == &antigravity_wrapper {
                b"#!/bin/sh\n"
            } else if path == &codex {
                b"#!/bin/sh\necho 'codex-cli 0.156.1'\n"
            } else if path == &cursor_agent {
                b"#!/bin/sh\necho '2026.09.23-86fc751'\n"
            } else {
                b"#!/bin/sh\necho '1.18.32-beta'\n"
            };
        std::fs::write(path, script).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let codex_path = codex.to_string_lossy().into_owned();
    let version_log = dir.join("version.log");
    std::fs::write(
        &codex,
        format!(
            "#!/bin/sh\necho check >> '{}'\necho 'codex-cli 0.156.1'\n",
            version_log.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&codex, std::fs::Permissions::from_mode(0o755)).unwrap();

    assert_eq!(
        resolve_harness_binary_override("codex", &codex_path),
        Ok(codex.clone())
    );
    let _ = std::fs::remove_file(&version_log);
    assert_eq!(
        resolve_harness_binary_override("codex", &codex_path),
        Ok(codex.clone())
    );
    assert!(!version_log.exists());
    std::fs::write(
        &codex,
        format!(
            "#!/bin/sh\necho check >> '{}'\necho 'codex-cli 0.157.0'\n",
            version_log.display()
        ),
    )
    .unwrap();
    // Same size and inode as before, and a coarse filesystem clock can give
    // both writes the same mtime, so move it forward explicitly.
    std::fs::File::options()
        .write(true)
        .open(&codex)
        .unwrap()
        .set_modified(std::time::SystemTime::now() + Duration::from_secs(5))
        .unwrap();
    std::fs::set_permissions(&codex, std::fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(
        resolve_harness_binary_override("codex", &codex_path),
        Ok(codex.clone())
    );
    assert!(version_log.exists());
    assert_eq!(
        resolve_harness_binary_override("opencode", &opencode.to_string_lossy()),
        Ok(opencode.clone())
    );
    assert_eq!(
        resolve_harness_binary_override("cursor", &cursor_agent.to_string_lossy()),
        Ok(cursor_agent.clone())
    );
    assert!(is_resolved_harness_binary(
        &codex_path,
        Some("codex"),
        Some(&codex_path)
    ));
    assert!(!is_resolved_harness_binary(
        &codex_path,
        Some("opencode"),
        Some(&codex_path)
    ));
    assert!(resolve_harness_binary_override("codex", &opencode.to_string_lossy()).is_err());
    assert!(
        resolve_harness_binary_override("opencode", &dir.join("missing").to_string_lossy())
            .is_err()
    );
    assert!(resolve_harness_binary_override("codex", "codex").is_err());
    assert!(resolve_harness_binary_override("codex", &decoy.to_string_lossy()).is_err());
    assert!(
        resolve_harness_binary_override("antigravity", &antigravity.to_string_lossy()).is_err()
    );
    assert_eq!(
        resolve_harness_binary_override("antigravity", &antigravity_wrapper.to_string_lossy()),
        Ok(antigravity_wrapper.clone())
    );

    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
#[cfg(unix)]
fn a_tool_is_started_by_its_full_path() {
    // A bare name makes the system try every PATH folder with a process each.
    let sh = tool("sh");
    assert!(sh.is_absolute() && sh.is_file(), "{sh:?}");
    assert_eq!(tool("sh"), sh);
    assert_eq!(
        tool("no-such-tool-irgatos"),
        PathBuf::from("no-such-tool-irgatos")
    );
}

#[test]
fn which_in_path_takes_the_first_executable_hit() {
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("irgat-which-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let (empty, unreadable, real) = (dir.join("a"), dir.join("b"), dir.join("c"));
    for sub in [&empty, &unreadable, &real] {
        std::fs::create_dir_all(sub).unwrap();
    }

    // A same-named file that is not executable must not win.
    let decoy = unreadable.join("claude");
    std::fs::write(&decoy, b"not a program\n").unwrap();
    std::fs::set_permissions(&decoy, std::fs::Permissions::from_mode(0o644)).unwrap();

    let target = real.join("claude");
    std::fs::write(&target, b"#!/bin/sh\n").unwrap();
    std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755)).unwrap();

    let path = format!(
        "{}::{}:{}",
        empty.display(),
        unreadable.display(),
        real.display()
    );
    assert_eq!(which_in_path(&path, "claude"), Some(target));
    assert_eq!(which_in_path(&path, "codex"), None);
    assert_eq!(which_in_path("", "claude"), None);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn gui_search_path_puts_login_path_ahead_of_fallbacks() {
    let path = gui_search_path_from(
        Some("/custom/gh-dir:/usr/bin".into()),
        Some("/tmp/home".into()),
        Some("/inherited/bin".into()),
    );
    let parts: Vec<&str> = path.split(':').collect();
    let at = |dir: &str| parts.iter().position(|part| *part == dir).unwrap();
    assert_eq!(parts[0], "/custom/gh-dir");
    assert!(parts.contains(&"/tmp/home/.grok/bin"));
    assert!(parts.contains(&"/usr/local/bin"));
    assert!(at("/custom/gh-dir") < at("/inherited/bin"));
    assert!(at("/inherited/bin") < at("/tmp/home/.local/bin"));
    assert!(at("/tmp/home/.local/bin") < at("/opt/homebrew/bin"));
}

/// The login read can fail or time out, and the fixed dirs are guesses: a
/// `claude` the user actually installed, on the PATH we were launched with,
/// has to win over an abandoned `~/.local/bin` one.
#[test]
fn inherited_path_beats_fixed_dirs_when_the_login_read_fails() {
    let path = gui_search_path_from(
        None,
        Some("/tmp/home".into()),
        Some("/opt/mise/shims:/usr/bin".into()),
    );
    let parts: Vec<&str> = path.split(':').collect();
    let at = |dir: &str| parts.iter().position(|part| *part == dir).unwrap();
    assert_eq!(parts[0], "/opt/mise/shims");
    assert!(at("/opt/mise/shims") < at("/tmp/home/.local/bin"));
    assert!(at("/tmp/home/.local/bin") < at("/opt/homebrew/bin"));
}

#[test]
fn resolve_gui_binary_finds_a_binary_on_the_gui_path() {
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("irgat-gui-bin-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let target = dir.join("gh");
    std::fs::write(&target, b"#!/bin/sh\n").unwrap();
    std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755)).unwrap();

    let path = gui_search_path_from(Some(dir.to_string_lossy().into_owned()), None, None);
    assert_eq!(which_in_path(&path, "gh"), Some(target));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn cursor_agent_accepts_symlink_named_agent() {
    let dir = std::env::temp_dir().join(format!("irgat-agent-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("cursor-agent-pack")).unwrap();
    let target = dir.join("cursor-agent-pack/cursor-agent");
    std::fs::write(&target, b"#!/bin/sh\n").unwrap();
    let agent = dir.join("agent");
    std::os::unix::fs::symlink(&target, &agent).unwrap();
    assert!(is_cursor_agent(&agent));
    assert!(!is_cursor_agent(&dir.join("missing")));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn pi_accepts_coding_agent_and_rejects_other_pi() {
    let dir = std::env::temp_dir().join(format!("irgat-pi-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();

    let named = dir.join("pi-coding-agent");
    std::fs::write(&named, b"#!/bin/sh\n").unwrap();
    assert!(is_pi_coding_agent(&named));

    let shim = dir.join("pi");
    std::fs::write(
        &shim,
        b"#!/usr/bin/env node\nrequire('@earendil-works/pi-coding-agent/cli.js');\n",
    )
    .unwrap();
    assert!(is_pi_coding_agent(&shim));

    let other = dir.join("pi");
    std::fs::write(&other, b"#!/bin/sh\necho 3.14159\n").unwrap();
    // Overwrite the shim: a calculator named `pi` must not match.
    assert!(!file_mentions_pi_coding_agent(&other));
    assert!(!is_pi_coding_agent(&other));

    assert!(!is_pi_coding_agent(&dir.join("missing")));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn omp_accepts_rpc_capable_binary_and_rejects_other_names() {
    let dir = std::env::temp_dir().join(format!("irgat-omp-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();

    // omp is a compiled binary, so identification leans on the --help probe.
    // A shell stub that answers `--help` the same way stands in for it here.
    let agent = dir.join("omp");
    std::fs::write(
        &agent,
        b"#!/bin/sh\necho '--mode=<value> Output mode: text, json, rpc, or rpc-ui'\n",
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&agent, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    #[cfg(unix)]
    assert!(is_omp_agent(&agent));

    // oh-my-posh and friends must not win the name.
    let other = dir.join("oh-my-posh");
    std::fs::write(&other, b"#!/bin/sh\necho prompt theme engine\n").unwrap();
    assert!(!is_omp_agent(&other));

    assert!(!is_omp_agent(&dir.join("missing")));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn fx_accepts_vercel_agent_and_rejects_json_viewer() {
    let dir = std::env::temp_dir().join(format!("irgat-fx-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();

    let agent = dir.join("fx");
    std::fs::write(&agent, b"#!/bin/sh\necho vercel-labs/fx\n# FX_MODEL\n").unwrap();
    assert!(is_fx_agent(&agent));

    let viewer = dir.join("fx-viewer");
    std::fs::write(&viewer, b"#!/bin/sh\necho Terminal JSON viewer\n").unwrap();
    assert!(!is_fx_agent(&viewer));

    let other = dir.join("fx");
    std::fs::write(&other, b"#!/bin/sh\necho json viewer\n").unwrap();
    assert!(!file_mentions_fx_agent(&other));
    assert!(!is_fx_agent(&other));

    assert!(!is_fx_agent(&dir.join("missing")));
    let _ = std::fs::remove_dir_all(&dir);
}

/// The real fx binary carries its markers megabytes in. A head-only read
/// missed them and silently fell back to spawning `fx --help`.
#[test]
fn fx_marker_is_found_past_the_first_chunk() {
    let dir = std::env::temp_dir().join(format!("irgat-fx-deep-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();

    let agent = dir.join("fx");
    let mut blob = vec![b'\0'; 6 * 1024 * 1024];
    blob.extend_from_slice(b"https://github.com/vercel-labs/fx");
    std::fs::write(&agent, &blob).unwrap();
    assert!(file_mentions_fx_agent(&agent));

    // A marker straddling a chunk boundary must still be caught.
    let split = dir.join("fx-split");
    let mut edge = vec![b'\0'; 1024 * 1024 - 4];
    edge.extend_from_slice(b"vercel-labs/fx");
    std::fs::write(&split, &edge).unwrap();
    assert!(file_mentions_fx_agent(&split));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn grok_accepts_official_install_path_and_markers() {
    let dir = std::env::temp_dir().join(format!("irgat-grok-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let home = dir.join(".grok/bin");
    std::fs::create_dir_all(&home).unwrap();

    let agent = home.join("grok");
    std::fs::write(&agent, b"#!/bin/sh\necho other grok\n").unwrap();
    assert!(is_grok_agent(&agent));

    let marked = dir.join("grok");
    std::fs::write(&marked, b"#!/bin/sh\n# Grok Build\n# xai-grok\n").unwrap();
    assert!(is_grok_agent(&marked));

    let other = dir.join("grok-cli");
    std::fs::write(&other, b"#!/bin/sh\necho not grok\n").unwrap();
    assert!(!is_grok_agent(&other));

    assert!(!is_grok_agent(&dir.join("missing")));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
#[cfg(unix)]
fn antigravity_resolver_prefers_executable_wrapper_and_tracks_orphans() {
    use std::os::unix::fs::PermissionsExt;
    let dir = std::env::temp_dir().join(format!("irgat-agy-{}", std::process::id()));
    std::fs::create_dir_all(dir.join("bin")).unwrap();
    let wrapper = dir.join("bin/agy_acp_server.par");
    let server = dir.join("agy_acp_server.par");
    std::fs::write(&wrapper, b"#!/bin/sh\nexit 0\n").unwrap();
    std::fs::write(&server, b"#!/bin/sh\nexit 0\n").unwrap();
    std::fs::set_permissions(&server, std::fs::Permissions::from_mode(0o755)).unwrap();
    let candidates = vec![wrapper.clone(), server.clone()];
    assert_eq!(first_binary(candidates.clone()), Some(server));
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(first_binary(candidates), Some(wrapper));
    assert!(looks_like_harness_argv(
        "/home/user/.local/share/agy-acp/agy_acp_server.par"
    ));
    assert!(!looks_like_harness_argv("agy --help"));
    assert!(looks_like_harness_argv("/Users/u/.local/bin/agy acp"));
    assert!(looks_like_harness_argv("agy acp --stdio"));
    assert!(!looks_like_harness_argv("agy"));
    assert!(!looks_like_harness_argv("agy -p /usage"));
    assert!(!looks_like_harness_argv("agy -p acp"));
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
#[cfg(unix)]
fn antigravity_prefers_agy_acp_and_falls_back_to_the_par() {
    use std::os::unix::fs::PermissionsExt;
    let dir = std::env::temp_dir().join(format!("irgat-agy-acp-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    for sub in ["new", "old"] {
        std::fs::create_dir_all(dir.join(sub)).unwrap();
    }
    let new_agy = dir.join("new/agy");
    let old_agy = dir.join("old/agy");
    let par = dir.join("agy_acp_server.par");
    let write = |path: &Path, body: &str| {
        std::fs::write(path, body).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    };
    write(
        &new_agy,
        "#!/bin/sh\n[ \"$1 $2\" = 'acp --help' ] && echo 'Start the Agent Client Protocol (ACP) stdio server'\n",
    );
    write(&old_agy, "#!/bin/sh\necho 'Usage: agy [flags]'\n");
    write(&par, "#!/bin/sh\nexit 0\n");

    let agy = resolve_antigravity_from(vec![old_agy.clone(), new_agy.clone()], vec![par.clone()])
        .unwrap();
    assert_eq!(agy.path, new_agy.to_string_lossy());
    assert_eq!(agy.args, vec!["acp"]);
    let fallback = resolve_antigravity_from(vec![old_agy.clone()], vec![par.clone()]).unwrap();
    assert_eq!(fallback.path, par.to_string_lossy());
    assert_eq!(fallback.args, antigravity_args());
    assert!(resolve_antigravity_from(vec![old_agy.clone()], vec![]).is_none());

    // Configured overrides: an agy with `acp`, or the standalone server.
    let configured = |path: &Path| {
        harness_resolve_configured("antigravity".into(), path.to_string_lossy().into_owned())
    };
    let new = configured(&new_agy).unwrap();
    assert_eq!(new.path, new_agy.to_string_lossy());
    assert_eq!(new.args, Some(vec!["acp".to_string()]));
    assert!(configured(&old_agy).is_err());
    assert_eq!(configured(&par).unwrap().args, Some(antigravity_args()));
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn antigravity_launch_args_match_the_platform_registry() {
    if cfg!(target_os = "linux") {
        assert_eq!(antigravity_args(), vec!["--uid="]);
    } else {
        assert!(antigravity_args().is_empty());
    }
}

#[test]
fn command_basename_strips_path() {
    assert_eq!(command_basename("/Users/me/.local/bin/fx"), "fx");
    assert_eq!(command_basename("fx"), "fx");
    assert_eq!(command_basename("/Users/me/.grok/bin/grok"), "grok");
    assert_eq!(command_basename("fx.exe"), "fx");
}

#[test]
fn passwd_identity_resolves_the_current_user() {
    let id = passwd_identity().expect("passwd");
    assert!(!id.user.is_empty());
    assert!(PathBuf::from(&id.home).is_dir());
}

#[test]
fn forget_session_drops_its_stamps_and_child_keys() {
    let host = HarnessHost::new();
    host.begin_spawn("s1");
    host.begin_spawn("s1#a");
    host.begin_spawn("s10");
    host.kill_session("s1");
    host.forget_session("s1");
    let inner = host.lock_inner();
    assert!(!inner.epochs.contains_key("s1"));
    assert!(!inner.epochs.contains_key("s1#a"));
    assert!(inner.epochs.contains_key("s10"));
}

#[test]
fn forget_session_keeps_a_live_child_stamp() {
    let host = HarnessHost::new();
    let (epoch, kill_all, _) = host.begin_spawn("s1#a");
    let (live, child) = live_child();
    assert!(host
        .install_spawn("s1#a".into(), epoch, kill_all, live)
        .is_none());
    host.forget_session("s1");
    assert!(host.spawn_stamp_current("s1#a", epoch, kill_all));
    host.kill_session("s1#a");
    reap(child);
}

#[test]
fn a_finished_child_run_drops_its_stamp() {
    let host = HarnessHost::new();
    let (epoch, kill_all, _) = host.begin_spawn("s1#a");
    let (live, child) = live_child();
    let pid = live.pid;
    host.install_spawn("s1#a".into(), epoch, kill_all, live);
    assert!(host.remove_if_pid("s1#a", pid).is_some());
    assert!(!host.lock_inner().epochs.contains_key("s1#a"));
    reap(child);
}
