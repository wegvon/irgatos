use super::*;
use std::io::ErrorKind;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

#[test]
fn a_torn_manifest_recovers_its_last_good_copy() {
    let dir = tempfile::tempdir().unwrap();
    let mut manifest = Manifest {
        cwd: "/code/app".into(),
        files: BTreeMap::new(),
        touched: BTreeSet::new(),
        tracked: BTreeSet::new(),
        prepared: BTreeSet::new(),
        after: BTreeMap::new(),
        stats: BTreeMap::new(),
        diverged: BTreeSet::new(),
    };
    write_manifest(dir.path(), &manifest).unwrap();
    let first = manifest.clone();
    manifest.touched.insert("a.txt".into());
    write_manifest(dir.path(), &manifest).unwrap();
    let path = dir.path().join("manifest.json");
    let bytes = std::fs::read(&path).unwrap();
    std::fs::write(&path, &bytes[..bytes.len() / 2]).unwrap();

    assert_eq!(read_manifest(dir.path()).unwrap(), Some(first));
    assert_eq!(state_file::corrupt_copies(&path).len(), 1);
}

struct Tmp(PathBuf);
impl Drop for Tmp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn tmp(label: &str) -> Tmp {
    loop {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "irgat-checkpoint-{label}-{}-{stamp}-{seq}",
            std::process::id()
        ));
        match std::fs::create_dir(&dir) {
            Ok(()) => return Tmp(dir),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
            Err(error) => panic!("{}", error),
        }
    }
}

fn git(dir: &Path, args: &[&str]) -> bool {
    Command::new(crate::harness::tool("git"))
        .args(args)
        .current_dir(dir)
        .env("GIT_AUTHOR_NAME", "irgat")
        .env("GIT_AUTHOR_EMAIL", "irgat@test")
        .env("GIT_COMMITTER_NAME", "irgat")
        .env("GIT_COMMITTER_EMAIL", "irgat@test")
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

fn init_git_commit(dir: &Path, files: &[(&str, &str)]) -> bool {
    if !git(dir, &["init", "-b", "main"]) && !git(dir, &["init"]) {
        return false;
    }
    let _ = git(dir, &["config", "user.email", "irgat@test"]);
    let _ = git(dir, &["config", "user.name", "irgat"]);
    let _ = git(dir, &["config", "core.autocrlf", "false"]);
    for (name, contents) in files {
        let path = dir.join(name);
        if let Some(parent) = path.parent() {
            if std::fs::create_dir_all(parent).is_err() {
                return false;
            }
        }
        if std::fs::write(&path, contents).is_err() {
            return false;
        }
    }
    git(dir, &["add", "."]) && git(dir, &["commit", "-m", "init"])
}

fn store() -> (Tmp, CheckpointStore) {
    let dir = tmp("store");
    let store = CheckpointStore::new(dir.0.clone());
    (dir, store)
}

fn relatives(status: &CheckpointStatus) -> Vec<&str> {
    status
        .files
        .iter()
        .map(|file| file.relative.as_str())
        .collect()
}

fn record(store: &CheckpointStore, id: &str, cwd: &str, paths: &[&str]) {
    let owned: Vec<String> = paths.iter().map(|path| (*path).to_string()).collect();
    store.capture(id, cwd, &owned).unwrap();
    // Most legacy tests write before calling this helper. Mark their
    // already-captured baselines as if a tool-start prepare event ran;
    // dedicated tests below exercise the real prepare/capture lifecycle.
    let root = project_root(cwd).unwrap();
    let dir = store.session_dir(id);
    let mut manifest = read_manifest(&dir).unwrap().unwrap();
    for path in paths {
        manifest
            .prepared
            .insert(relative_to_root(&root, path).unwrap());
    }
    write_manifest(&dir, &manifest).unwrap();
}

#[test]
fn undo_reverts_only_session_files_and_keeps_user_dirty() {
    let repo = tmp("keep-user");
    if !init_git_commit(&repo.0, &[("user.txt", "mine\n"), ("clean.txt", "head\n")]) {
        return;
    }
    std::fs::write(repo.0.join("user.txt"), "mine-dirty\n").unwrap();
    let cwd = repo.0.to_string_lossy().into_owned();
    let (_root, store) = store();

    store.ensure_manifest("s1", &cwd).unwrap();

    std::fs::write(repo.0.join("user.txt"), "agent-on-user\n").unwrap();
    std::fs::write(repo.0.join("clean.txt"), "agent-on-clean\n").unwrap();
    std::fs::write(repo.0.join("new.txt"), "created\n").unwrap();
    record(&store, "s1", &cwd, &["user.txt", "clean.txt", "new.txt"]);

    let status = store.status("s1", &cwd).unwrap();
    assert_eq!(relatives(&status), vec!["clean.txt", "new.txt", "user.txt"]);

    store.undo("s1", &cwd, None).unwrap();

    assert_eq!(
        std::fs::read_to_string(repo.0.join("user.txt")).unwrap(),
        "mine-dirty\n"
    );
    assert_eq!(
        std::fs::read_to_string(repo.0.join("clean.txt")).unwrap(),
        "head\n"
    );
    assert!(!repo.0.join("new.txt").exists());
    assert!(store.status("s1", &cwd).unwrap().files.is_empty());
}

#[test]
fn undo_does_not_touch_untouched_user_files() {
    let repo = tmp("untouched");
    if !init_git_commit(&repo.0, &[("keep.txt", "head\n"), ("edit.txt", "head\n")]) {
        return;
    }
    std::fs::write(repo.0.join("keep.txt"), "user\n").unwrap();
    let cwd = repo.0.to_string_lossy().into_owned();
    let (_root, store) = store();
    store.ensure_manifest("s1", &cwd).unwrap();

    std::fs::write(repo.0.join("edit.txt"), "agent\n").unwrap();
    std::fs::write(repo.0.join("created.txt"), "new\n").unwrap();
    record(&store, "s1", &cwd, &["edit.txt", "created.txt"]);

    let status = store.status("s1", &cwd).unwrap();
    assert_eq!(relatives(&status), vec!["created.txt", "edit.txt"]);

    store.undo("s1", &cwd, None).unwrap();
    assert_eq!(
        std::fs::read_to_string(repo.0.join("keep.txt")).unwrap(),
        "user\n"
    );
    assert_eq!(
        std::fs::read_to_string(repo.0.join("edit.txt")).unwrap(),
        "head\n"
    );
    assert!(!repo.0.join("created.txt").exists());
}

#[test]
fn ensure_is_idempotent_across_turns() {
    let repo = tmp("idempotent");
    if !init_git_commit(&repo.0, &[("a.txt", "head\n")]) {
        return;
    }
    std::fs::write(repo.0.join("a.txt"), "user\n").unwrap();
    let cwd = repo.0.to_string_lossy().into_owned();
    let (_root, store) = store();
    store.ensure_manifest("s1", &cwd).unwrap();
    std::fs::write(repo.0.join("a.txt"), "agent-1\n").unwrap();
    record(&store, "s1", &cwd, &["a.txt"]);
    store.ensure_manifest("s1", &cwd).unwrap();
    std::fs::write(repo.0.join("b.txt"), "agent-2\n").unwrap();
    record(&store, "s1", &cwd, &["b.txt"]);

    store.undo("s1", &cwd, None).unwrap();
    assert_eq!(
        std::fs::read_to_string(repo.0.join("a.txt")).unwrap(),
        "user\n"
    );
    assert!(!repo.0.join("b.txt").exists());
}

#[test]
fn keep_clears_review_and_leaves_files() {
    let repo = tmp("keep");
    if !init_git_commit(&repo.0, &[("a.txt", "head\n")]) {
        return;
    }
    let cwd = repo.0.to_string_lossy().into_owned();
    let (_root, store) = store();
    store.ensure_manifest("s1", &cwd).unwrap();
    std::fs::write(repo.0.join("a.txt"), "agent\n").unwrap();
    std::fs::write(repo.0.join("b.txt"), "new\n").unwrap();
    record(&store, "s1", &cwd, &["a.txt", "b.txt"]);
    assert!(!store.status("s1", &cwd).unwrap().files.is_empty());

    store.keep("s1", &cwd, None).unwrap();
    assert!(store.status("s1", &cwd).unwrap().files.is_empty());
    assert_eq!(
        std::fs::read_to_string(repo.0.join("a.txt")).unwrap(),
        "agent\n"
    );
    assert_eq!(
        std::fs::read_to_string(repo.0.join("b.txt")).unwrap(),
        "new\n"
    );
}

#[test]
fn keep_one_file_then_undo_the_rest() {
    let repo = tmp("keep-one");
    if !init_git_commit(&repo.0, &[("a.txt", "head-a\n"), ("b.txt", "head-b\n")]) {
        return;
    }
    let cwd = repo.0.to_string_lossy().into_owned();
    let (_root, store) = store();
    store.ensure_manifest("s1", &cwd).unwrap();
    std::fs::write(repo.0.join("a.txt"), "agent-a\n").unwrap();
    std::fs::write(repo.0.join("b.txt"), "agent-b\n").unwrap();
    record(&store, "s1", &cwd, &["a.txt", "b.txt"]);

    store.keep("s1", &cwd, Some("a.txt")).unwrap();
    let status = store.status("s1", &cwd).unwrap();
    assert_eq!(relatives(&status), vec!["b.txt"]);

    store.undo("s1", &cwd, None).unwrap();
    assert_eq!(
        std::fs::read_to_string(repo.0.join("a.txt")).unwrap(),
        "agent-a\n"
    );
    assert_eq!(
        std::fs::read_to_string(repo.0.join("b.txt")).unwrap(),
        "head-b\n"
    );
}

#[test]
fn ensure_baselines_other_session_dirty_files() {
    let repo = tmp("ensure-baseline");
    if !init_git_commit(&repo.0, &[("plan.md", "old\n")]) {
        return;
    }
    let cwd = repo.0.to_string_lossy().into_owned();
    let (_root, store) = store();

    store.ensure_manifest("s1", &cwd).unwrap();
    std::fs::write(repo.0.join("plan.md"), "session-one\n").unwrap();
    record(&store, "s1", &cwd, &["plan.md"]);

    store.ensure_manifest("s2", &cwd).unwrap();
    assert!(store.status("s2", &cwd).unwrap().files.is_empty());
}

#[test]
fn other_session_edits_do_not_appear_in_review() {
    let repo = tmp("two-sessions");
    if !init_git_commit(&repo.0, &[("plan.md", "old\n"), ("readme.md", "old\n")]) {
        return;
    }
    let cwd = repo.0.to_string_lossy().into_owned();
    let (_root, store) = store();

    store.ensure_manifest("s1", &cwd).unwrap();
    std::fs::write(repo.0.join("plan.md"), "session-one\n").unwrap();
    record(&store, "s1", &cwd, &["plan.md"]);
    assert_eq!(
        relatives(&store.status("s1", &cwd).unwrap()),
        vec!["plan.md"]
    );

    store.ensure_manifest("s2", &cwd).unwrap();
    std::fs::write(repo.0.join("readme.md"), "session-two\n").unwrap();
    record(&store, "s2", &cwd, &["readme.md"]);

    assert_eq!(
        relatives(&store.status("s1", &cwd).unwrap()),
        vec!["plan.md"]
    );
    assert_eq!(
        relatives(&store.status("s2", &cwd).unwrap()),
        vec!["readme.md"]
    );

    store.undo("s1", &cwd, None).unwrap();
    assert_eq!(
        std::fs::read_to_string(repo.0.join("plan.md")).unwrap(),
        "old\n"
    );
    assert_eq!(
        std::fs::read_to_string(repo.0.join("readme.md")).unwrap(),
        "session-two\n"
    );
}

#[test]
fn read_only_session_has_no_changes_when_another_session_edits() {
    let repo = tmp("read-only-session");
    if !init_git_commit(&repo.0, &[("app.ts", "head\n")]) {
        return;
    }
    let cwd = repo.0.to_string_lossy().into_owned();
    let (_root, store) = store();
    store.ensure_manifest("writer", &cwd).unwrap();
    store.ensure_manifest("reader", &cwd).unwrap();

    store.prepare("writer", &cwd, &["app.ts".into()]).unwrap();
    std::fs::write(repo.0.join("app.ts"), "writer\n").unwrap();
    store.capture("writer", &cwd, &["app.ts".into()]).unwrap();

    assert_eq!(
        relatives(&store.status("writer", &cwd).unwrap()),
        vec!["app.ts"]
    );
    assert!(store.status("reader", &cwd).unwrap().files.is_empty());
}

#[test]
fn status_counts_only_the_session_delta_from_its_pre_edit_snapshot() {
    let repo = tmp("session-counts");
    if !init_git_commit(&repo.0, &[("app.ts", "head\n")]) {
        return;
    }
    std::fs::write(repo.0.join("app.ts"), "user-one\nuser-two\n").unwrap();
    let cwd = repo.0.to_string_lossy().into_owned();
    let (_root, store) = store();
    store.ensure_manifest("s1", &cwd).unwrap();
    store.prepare("s1", &cwd, &["app.ts".into()]).unwrap();
    std::fs::write(repo.0.join("app.ts"), "user-one\nuser-two\nagent\n").unwrap();
    store.capture("s1", &cwd, &["app.ts".into()]).unwrap();

    let status = store.status("s1", &cwd).unwrap();
    assert_eq!(status.files.len(), 1);
    assert_eq!(status.files[0].additions, 1);
    assert_eq!(status.files[0].deletions, 0);
    assert!(status.files[0].exact);
    assert!(status.files[0].undoable);
    assert_eq!(status.files[0].path, path_to_js(&repo.0.join("app.ts")));

    let diff = store.file_diff("s1", &cwd, "app.ts").unwrap();
    assert_eq!(diff.original, "user-one\nuser-two\n");
    assert_eq!(diff.current, "user-one\nuser-two\nagent\n");
    assert_eq!(diff.path, path_to_js(&repo.0.join("app.ts")));

    // Review remains the captured session result, not a later shared
    // working-tree state.
    std::fs::write(repo.0.join("app.ts"), "user-one\nuser-two\nagent\nother\n").unwrap();
    let diff = store.file_diff("s1", &cwd, "app.ts").unwrap();
    assert_eq!(diff.current, "user-one\nuser-two\nagent\n");
}

#[test]
fn shared_file_keeps_session_scoped_review_but_disables_unsafe_undo() {
    let repo = tmp("shared-file");
    if !init_git_commit(&repo.0, &[("app.ts", "head\n")]) {
        return;
    }
    let cwd = repo.0.to_string_lossy().into_owned();
    let (_root, store) = store();
    store.ensure_manifest("s1", &cwd).unwrap();
    store.ensure_manifest("s2", &cwd).unwrap();

    store.prepare("s1", &cwd, &["app.ts".into()]).unwrap();
    std::fs::write(repo.0.join("app.ts"), "session-one\n").unwrap();
    store.capture("s1", &cwd, &["app.ts".into()]).unwrap();

    store.prepare("s2", &cwd, &["app.ts".into()]).unwrap();
    std::fs::write(repo.0.join("app.ts"), "session-one\nsession-two\n").unwrap();
    store.capture("s2", &cwd, &["app.ts".into()]).unwrap();

    let s1 = store.status("s1", &cwd).unwrap();
    let s2 = store.status("s2", &cwd).unwrap();
    assert!(s1.files[0].exact);
    assert!(s2.files[0].exact);
    assert_eq!((s1.files[0].additions, s1.files[0].deletions), (1, 1));
    assert_eq!((s2.files[0].additions, s2.files[0].deletions), (1, 0));
    assert!(!s1.files[0].undoable);
    assert!(!s2.files[0].undoable);
    let s1_diff = store.file_diff("s1", &cwd, "app.ts").unwrap();
    assert_eq!(s1_diff.original, "head\n");
    assert_eq!(s1_diff.current, "session-one\n");
    let s2_diff = store.file_diff("s2", &cwd, "app.ts").unwrap();
    assert_eq!(s2_diff.original, "session-one\n");
    assert_eq!(s2_diff.current, "session-one\nsession-two\n");
    assert!(store.undo("s1", &cwd, None).is_err());
    assert_eq!(
        std::fs::read_to_string(repo.0.join("app.ts")).unwrap(),
        "session-one\nsession-two\n"
    );

    // Accepting s1 releases its ownership without touching the file. The
    // second session can then safely undo back to the contents it started
    // from, preserving s1's accepted line.
    store.keep("s1", &cwd, None).unwrap();
    assert!(store.status("s2", &cwd).unwrap().files[0].undoable);
    store.undo("s2", &cwd, None).unwrap();
    assert_eq!(
        std::fs::read_to_string(repo.0.join("app.ts")).unwrap(),
        "session-one\n"
    );
}

#[test]
fn undo_refuses_a_file_changed_after_the_session_edit() {
    let repo = tmp("changed-after");
    if !init_git_commit(&repo.0, &[("app.ts", "head\n")]) {
        return;
    }
    let cwd = repo.0.to_string_lossy().into_owned();
    let (_root, store) = store();
    store.ensure_manifest("s1", &cwd).unwrap();
    store.prepare("s1", &cwd, &["app.ts".into()]).unwrap();
    std::fs::write(repo.0.join("app.ts"), "agent\n").unwrap();
    store.capture("s1", &cwd, &["app.ts".into()]).unwrap();

    std::fs::write(repo.0.join("app.ts"), "agent\nother\n").unwrap();

    assert!(!store.status("s1", &cwd).unwrap().files[0].undoable);
    assert!(store.undo("s1", &cwd, None).is_err());
    assert_eq!(
        std::fs::read_to_string(repo.0.join("app.ts")).unwrap(),
        "agent\nother\n"
    );
}

mod capture;
