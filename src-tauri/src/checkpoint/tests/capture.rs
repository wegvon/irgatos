use super::*;

#[test]
fn folders_without_git_fall_back_to_manifest_copies() {
    let project = tmp("nongit-fallback");
    let cwd = project.0.to_string_lossy().into_owned();
    std::fs::write(project.0.join("edit.txt"), "before\n").unwrap();
    let (root, store) = store();
    // The production entry point records a Git tree only inside Git.
    store.begin_turn("s1", &cwd, "turn").unwrap();
    assert!(root.0.join("s1/manifest.json").exists());
    assert!(!root.0.join("s1/turn-review.json").exists());

    let edit = project.0.join("edit.txt").to_string_lossy().into_owned();
    let made = project.0.join("made.txt").to_string_lossy().into_owned();
    let paths = [edit, made];
    store.prepare("s1", &cwd, &paths).unwrap();
    std::fs::write(project.0.join("edit.txt"), "after\n").unwrap();
    std::fs::write(project.0.join("made.txt"), "new\n").unwrap();
    store.capture("s1", &cwd, &paths).unwrap();
    store.finish_turn("s1", &cwd, "turn").unwrap();
    assert!(root.0.join("s1/files/edit.txt").exists());

    let status = store.status("s1", &cwd).unwrap();
    assert_eq!(
        status
            .files
            .iter()
            .map(|file| (file.relative.as_str(), file.undoable))
            .collect::<Vec<_>>(),
        [("edit.txt", true), ("made.txt", true)]
    );
    let diff = store.file_diff("s1", &cwd, "edit.txt").unwrap();
    assert_eq!(
        (diff.original.as_str(), diff.current.as_str()),
        ("before\n", "after\n")
    );
    let too_many: Vec<String> = (0..=MAX_SNAPSHOT_FILES)
        .map(|index| format!("{index}.txt"))
        .collect();
    assert!(store.prepare("s1", &cwd, &too_many).is_err());

    store.undo("s1", &cwd, None).unwrap();
    assert_eq!(
        std::fs::read_to_string(project.0.join("edit.txt")).unwrap(),
        "before\n"
    );
    assert!(!project.0.join("made.txt").exists());
    assert!(store.status("s1", &cwd).unwrap().files.is_empty());
}

#[test]
fn git_workspaces_do_not_copy_files_into_a_manifest() {
    let repo = tmp("git-no-manifest");
    if !init_git_commit(&repo.0, &[("a.txt", "head\n")]) {
        return;
    }
    std::fs::write(repo.0.join("a.txt"), "dirty\n").unwrap();
    let cwd = repo.0.to_string_lossy().into_owned();
    let (root, store) = store();
    store.ensure("s1", &cwd).unwrap();
    assert!(!root.0.join("s1").exists());
}

#[test]
fn capture_missing_path_lets_non_git_undo_delete() {
    let project = tmp("nongit");
    let cwd = project.0.to_string_lossy().into_owned();
    let (_root, store) = store();
    store.ensure_manifest("s1", &cwd).unwrap();
    store
        .prepare(
            "s1",
            &cwd,
            &[project.0.join("made.txt").to_string_lossy().into_owned()],
        )
        .unwrap();
    std::fs::write(project.0.join("made.txt"), "hello\n").unwrap();
    store
        .capture(
            "s1",
            &cwd,
            &[project.0.join("made.txt").to_string_lossy().into_owned()],
        )
        .unwrap();
    assert_eq!(
        relatives(&store.status("s1", &cwd).unwrap()),
        vec!["made.txt"]
    );
    store.undo("s1", &cwd, None).unwrap();
    assert!(!project.0.join("made.txt").exists());
}

#[test]
fn irgat_changes_in_two_repositories_can_be_kept_independently() {
    let home = tmp("irgat-multiple-repos");
    for name in ["a", "b"] {
        let repo = home.0.join(name);
        std::fs::create_dir(&repo).unwrap();
        assert!(init_git_commit(&repo, &[("file.txt", "old\n")]));
    }
    let cwd = home.0.to_string_lossy().into_owned();
    let paths: Vec<String> = ["a/file.txt", "b/file.txt"]
        .into_iter()
        .map(|path| home.0.join(path).to_string_lossy().into_owned())
        .collect();
    let (_root, store) = store();
    store.begin_turn("irgat", &cwd, "turn").unwrap();
    store.prepare("irgat", &cwd, &paths).unwrap();
    for path in &paths {
        std::fs::write(path, "irgat change\n").unwrap();
    }
    store.capture("irgat", &cwd, &paths).unwrap();
    store.finish_turn("irgat", &cwd, "turn").unwrap();
    assert_eq!(
        relatives(&store.status("irgat", &cwd).unwrap()),
        vec!["a/file.txt", "b/file.txt"]
    );
    store.keep("irgat", &cwd, Some("a/file.txt")).unwrap();
    assert_eq!(
        relatives(&store.status("irgat", &cwd).unwrap()),
        vec!["b/file.txt"]
    );
    assert_eq!(
        std::fs::read_to_string(&paths[1]).unwrap(),
        "irgat change\n"
    );
}

#[test]
fn late_capture_is_not_attributed_to_the_session() {
    let repo = tmp("late-capture");
    if !init_git_commit(&repo.0, &[("a.txt", "head\n")]) {
        return;
    }
    let cwd = repo.0.to_string_lossy().into_owned();
    let (_root, store) = store();
    store.ensure_manifest("s1", &cwd).unwrap();
    std::fs::write(repo.0.join("a.txt"), "agent\n").unwrap();
    store.capture("s1", &cwd, &["a.txt".into()]).unwrap();
    assert!(store.status("s1", &cwd).unwrap().files.is_empty());
    store.undo("s1", &cwd, None).unwrap();
    assert_eq!(
        std::fs::read_to_string(repo.0.join("a.txt")).unwrap(),
        "agent\n"
    );

    // A later structured edit in that same session replaces the
    // untrusted completion-only claim with a real boundary.
    store.ensure_manifest("s1", &cwd).unwrap();
    store.capture("s1", &cwd, &["a.txt".into()]).unwrap();
    store.prepare("s1", &cwd, &["a.txt".into()]).unwrap();
    std::fs::write(repo.0.join("a.txt"), "same-session-valid\n").unwrap();
    store.capture("s1", &cwd, &["a.txt".into()]).unwrap();
    assert!(store.status("s1", &cwd).unwrap().files[0].undoable);
    store.undo("s1", &cwd, None).unwrap();
    assert_eq!(
        std::fs::read_to_string(repo.0.join("a.txt")).unwrap(),
        "agent\n"
    );

    // An old/unprepared claim is not ownership and must not block a later
    // session that recorded a trustworthy before/after pair.
    store.ensure_manifest("s2", &cwd).unwrap();
    store.prepare("s2", &cwd, &["a.txt".into()]).unwrap();
    std::fs::write(repo.0.join("a.txt"), "second-session\n").unwrap();
    store.capture("s2", &cwd, &["a.txt".into()]).unwrap();
    assert!(store.status("s2", &cwd).unwrap().files[0].undoable);
    store.undo("s2", &cwd, None).unwrap();
    assert_eq!(
        std::fs::read_to_string(repo.0.join("a.txt")).unwrap(),
        "agent\n"
    );
}

#[test]
fn committed_session_changes_leave_review() {
    let repo = tmp("committed");
    if !init_git_commit(&repo.0, &[("edit.txt", "head\n"), ("delete.txt", "head\n")]) {
        return;
    }
    let cwd = repo.0.to_string_lossy().into_owned();
    let (_root, store) = store();
    store.ensure_manifest("s1", &cwd).unwrap();

    std::fs::write(repo.0.join("edit.txt"), "agent\n").unwrap();
    std::fs::write(repo.0.join("created.txt"), "new\n").unwrap();
    std::fs::remove_file(repo.0.join("delete.txt")).unwrap();
    record(
        &store,
        "s1",
        &cwd,
        &["edit.txt", "created.txt", "delete.txt"],
    );
    assert_eq!(
        relatives(&store.status("s1", &cwd).unwrap()),
        vec!["created.txt", "delete.txt", "edit.txt"]
    );

    assert!(git(&repo.0, &["add", "-A"]));
    assert!(git(&repo.0, &["commit", "-m", "agent changes"]));
    assert!(store.status("s1", &cwd).unwrap().files.is_empty());
}

#[test]
fn deleting_untracked_baseline_still_needs_review() {
    let repo = tmp("delete-untracked");
    if !init_git_commit(&repo.0, &[("tracked.txt", "head\n")]) {
        return;
    }
    std::fs::write(repo.0.join("loose.txt"), "user\n").unwrap();
    let cwd = repo.0.to_string_lossy().into_owned();
    let (_root, store) = store();
    store.ensure_manifest("s1", &cwd).unwrap();

    std::fs::remove_file(repo.0.join("loose.txt")).unwrap();
    record(&store, "s1", &cwd, &["loose.txt"]);
    assert_eq!(
        relatives(&store.status("s1", &cwd).unwrap()),
        vec!["loose.txt"]
    );
}

#[test]
fn session_stats_match_git_not_edit_churn() {
    let repo = tmp("stats-churn");
    if !init_git_commit(&repo.0, &[("a.txt", "head\n")]) {
        return;
    }
    let cwd = repo.0.to_string_lossy().into_owned();
    let (_root, store) = store();
    store.ensure_manifest("s1", &cwd).unwrap();

    std::fs::write(repo.0.join("a.txt"), "one\ntwo\nthree\nfour\n").unwrap();
    record(&store, "s1", &cwd, &["a.txt"]);
    std::fs::write(repo.0.join("a.txt"), "head\nworld\n").unwrap();
    record(&store, "s1", &cwd, &["a.txt"]);

    let stats = store.stats_for_sessions(&cwd, &["s1".into()]).unwrap();
    let s1 = stats.get("s1").expect("s1 stats");
    assert_eq!(s1.files, 1);
    assert_eq!(s1.additions, 1);
    assert_eq!(s1.deletions, 0);
}

#[test]
fn session_stats_are_scoped_to_touched_files() {
    let repo = tmp("stats-scoped");
    if !init_git_commit(&repo.0, &[("a.txt", "a\n"), ("b.txt", "b\n")]) {
        return;
    }
    std::fs::write(repo.0.join("b.txt"), "user\n").unwrap();
    let cwd = repo.0.to_string_lossy().into_owned();
    let (_root, store) = store();
    store.ensure_manifest("s1", &cwd).unwrap();

    std::fs::write(repo.0.join("a.txt"), "a\nA\n").unwrap();
    record(&store, "s1", &cwd, &["a.txt"]);

    let stats = store.stats_for_sessions(&cwd, &["s1".into()]).unwrap();
    let s1 = stats.get("s1").expect("s1 stats");
    assert_eq!(s1.files, 1);
    assert_eq!(s1.additions, 1);
    assert_eq!(s1.deletions, 0);
    assert_eq!(relatives(&store.status("s1", &cwd).unwrap()), vec!["a.txt"]);
}

#[test]
fn isolated_worker_delta_applies_idempotently_to_matching_baseline() {
    let source = tmp("apply-source");
    let target = tmp("apply-target");
    if !init_git_commit(&source.0, &[("a.txt", "head\n")]) {
        return;
    }
    let source_path = source.0.to_string_lossy().into_owned();
    let target_path = target.0.to_string_lossy().into_owned();
    if !git(&source.0, &["clone", &source_path, &target_path]) {
        return;
    }
    std::fs::write(source.0.join("a.txt"), "user baseline\n").unwrap();
    std::fs::write(target.0.join("a.txt"), "user baseline\n").unwrap();
    let from = source.0.to_string_lossy().into_owned();
    let to = target.0.to_string_lossy().into_owned();
    let (_root, store) = store();

    store.ensure_manifest("worker", &from).unwrap();
    assert!(store.cleanup_safe("worker", &from).unwrap());
    store.prepare("worker", &from, &["a.txt".into()]).unwrap();
    std::fs::write(source.0.join("a.txt"), "worker result\n").unwrap();
    store.capture("worker", &from, &["a.txt".into()]).unwrap();
    assert!(!store.cleanup_safe("worker", &from).unwrap());

    let applied = store.apply("worker", &from, &to, None).unwrap();
    assert_eq!(applied.files, ["a.txt"]);
    assert_eq!(applied.already_applied, 0);
    assert_eq!(
        std::fs::read_to_string(target.0.join("a.txt")).unwrap(),
        "worker result\n"
    );
    let retried = store.apply("worker", &from, &to, None).unwrap();
    assert_eq!(retried.already_applied, 1);
}

#[test]
fn isolated_worker_integration_keeps_both_sides_on_conflict_or_unknown_edit() {
    let source = tmp("apply-conflict-source");
    let target = tmp("apply-conflict-target");
    if !init_git_commit(&source.0, &[("a.txt", "head\n")]) {
        return;
    }
    let source_path = source.0.to_string_lossy().into_owned();
    let target_path = target.0.to_string_lossy().into_owned();
    if !git(&source.0, &["clone", &source_path, &target_path]) {
        return;
    }
    let from = source.0.to_string_lossy().into_owned();
    let to = target.0.to_string_lossy().into_owned();
    let (_root, store) = store();
    store.ensure_manifest("worker", &from).unwrap();
    store.prepare("worker", &from, &["a.txt".into()]).unwrap();
    std::fs::write(source.0.join("a.txt"), "worker\n").unwrap();
    store.capture("worker", &from, &["a.txt".into()]).unwrap();
    std::fs::write(target.0.join("a.txt"), "lead changed\n").unwrap();

    let conflict = store.apply("worker", &from, &to, None).unwrap_err();
    assert!(conflict.contains("lead checkout changed"));
    assert_eq!(
        std::fs::read_to_string(source.0.join("a.txt")).unwrap(),
        "worker\n"
    );
    assert_eq!(
        std::fs::read_to_string(target.0.join("a.txt")).unwrap(),
        "lead changed\n"
    );

    std::fs::write(source.0.join("unreported.txt"), "unknown\n").unwrap();
    assert!(!store.cleanup_safe("worker", &from).unwrap());
    assert!(store
        .apply("worker", &from, &to, None)
        .unwrap_err()
        .contains("not captured"));
}

#[test]
fn rejects_invalid_session_id() {
    let err = validate_id("../x", "session").unwrap_err();
    assert!(err.contains("Invalid"));
}
