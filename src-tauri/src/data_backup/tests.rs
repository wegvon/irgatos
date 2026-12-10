use super::*;

fn write(path: &Path, bytes: &[u8]) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, bytes).unwrap();
}

fn sample_data(data: &Path) {
    write(&data.join("irgats/a/tasks.json"), b"[]");
    write(&data.join("memory-bear.json"), b"{}");
    write(&data.join("logs/app.txt"), b"log");
    write(&data.join("host.log"), b"log");
    write(&data.join("node_modules/x/index.js"), b"js");
    write(&data.join("local-engine/host/bin"), b"bin");
    write(&data.join("irgat.db.snapshots/1.sqlite3"), b"old");
    write(&data.join("semantic-index.db"), b"index");
    write(&data.join("state.json.corrupt-1.bak"), b"bad");
    write(&data.join("backups/123/old.json"), b"{}");
    write(&data.join("memory-bear-key"), b"secret");
    write(&data.join("web-access.token"), b"secret");
    write(&data.join("secrets.db"), b"vault");
    write(&data.join("phone-link/device.key"), b"secret");
}

#[test]
fn snapshot_copies_user_data_and_skips_the_rest() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path();
    sample_data(data);
    let info = create_snapshot(data).unwrap();
    let snap = PathBuf::from(&info.path);
    assert_eq!(
        std::fs::read(snap.join("irgats/a/tasks.json")).unwrap(),
        b"[]"
    );
    assert!(snap.join("memory-bear.json").is_file());
    for skipped in [
        "logs",
        "host.log",
        "node_modules",
        "local-engine",
        "irgat.db.snapshots",
        "semantic-index.db",
        "state.json.corrupt-1.bak",
        "backups",
        "memory-bear-key",
        "web-access.token",
        "secrets.db",
        "phone-link",
    ] {
        assert!(!snap.join(skipped).exists(), "{skipped} was copied");
    }
    assert_eq!(info.files, 2);
    assert!(!backups_root(data)
        .read_dir()
        .unwrap()
        .flatten()
        .any(|e| e.file_name().to_string_lossy().starts_with(PARTIAL_PREFIX)));
}

#[cfg(unix)]
#[test]
fn executables_are_skipped() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let tool = dir.path().join("tool");
    write(&tool, b"#!/bin/sh");
    std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
    let info = create_snapshot(dir.path()).unwrap();
    assert!(!Path::new(&info.path).join("tool").exists());
    assert_eq!(last_run(dir.path()).unwrap().skipped, 1);
}

#[cfg(unix)]
#[test]
fn read_only_files_copy_and_sync() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("frozen.json");
    write(&file, b"{}");
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o400)).unwrap();
    let info = create_snapshot(dir.path()).unwrap();
    assert_eq!(
        std::fs::read(Path::new(&info.path).join("frozen.json")).unwrap(),
        b"{}"
    );
    assert_eq!(info.files, 1);
}

#[test]
fn the_last_attempt_is_recorded_for_settings() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path();
    assert_eq!(last_run(data), None);
    write(&data.join("notes.json"), b"{}");
    let info = create_snapshot(data).unwrap();
    let run = last_run(data).unwrap();
    assert_eq!((run.at_ms, run.error), (info.created_at_ms, None));
    // A later failure is kept with its reason, beside the good backups.
    let failed = LastRun {
        at_ms: 1,
        error: Some("disk full".into()),
        skipped: 0,
    };
    record(data, &failed);
    let shown = overview(data);
    assert_eq!(shown.last_run, Some(failed));
    assert_eq!(shown.backups.len(), 1);
}

#[test]
fn live_sqlite_databases_are_copied_with_their_log() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("irgat.db");
    let conn = Connection::open(&db).unwrap();
    conn.execute_batch(
        "PRAGMA journal_mode = WAL; CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('kept');",
    )
    .unwrap();
    let info = create_snapshot(dir.path()).unwrap();
    let copy = Connection::open(Path::new(&info.path).join("irgat.db")).unwrap();
    let value: String = copy.query_row("SELECT v FROM t", [], |r| r.get(0)).unwrap();
    assert_eq!(value, "kept");
    assert!(!Path::new(&info.path).join("irgat.db-wal").exists());
    drop(conn);
}

#[test]
fn only_the_newest_snapshots_are_kept() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path();
    write(&data.join("notes.json"), b"{}");
    for millis in 1..=12u64 {
        std::fs::create_dir_all(backups_root(data).join(millis.to_string())).unwrap();
    }
    std::fs::create_dir_all(backups_root(data).join(".partial-5")).unwrap();
    std::fs::create_dir_all(backups_root(data).join("keep-me")).unwrap();
    let info = create_snapshot(data).unwrap();
    let kept: Vec<u64> = snapshots(data).into_iter().map(|(m, _)| m).collect();
    assert_eq!(kept.len(), SNAPSHOTS_KEPT);
    assert_eq!(kept.first(), Some(&4));
    assert_eq!(kept.last(), Some(&info.created_at_ms));
    assert!(!backups_root(data).join(".partial-5").exists());
    assert!(backups_root(data).join("keep-me").exists());
    assert_eq!(list_snapshots(data)[0].name, info.name);
}

#[test]
fn a_backup_is_due_once_a_day() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path();
    assert!(is_due(data, 0));
    std::fs::create_dir_all(backups_root(data).join("1000")).unwrap();
    assert!(!is_due(data, 1000 + DAY.as_millis() as u64 - 1));
    assert!(is_due(data, 1000 + DAY.as_millis() as u64));
}

#[cfg(unix)]
#[test]
fn a_snapshot_that_lost_files_is_never_finished_nor_prunes_good_ones() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path();
    write(&data.join("ok.json"), b"{}");
    for millis in 1..=SNAPSHOTS_KEPT as u64 {
        std::fs::create_dir_all(backups_root(data).join(millis.to_string())).unwrap();
    }
    let locked = data.join("locked.json");
    write(&locked, b"{}");
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
    if std::fs::read(&locked).is_ok() {
        return; // Running as root: nothing is unreadable.
    }
    let error = create_snapshot(data).unwrap_err();
    assert!(error.contains("1 item(s) failed"), "{error}");
    assert_eq!(last_run(data).unwrap().error, Some(error));
    assert_eq!(snapshots(data).len(), SNAPSHOTS_KEPT);
    assert!(backups_root(data).join("1").exists());
    let incomplete = |data: &Path| {
        backups_root(data)
            .read_dir()
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().ends_with(INCOMPLETE_SUFFIX))
            .count()
    };
    assert_eq!(incomplete(data), 1);
    let _ = create_snapshot(data);
    assert_eq!(incomplete(data), 1);
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o600)).unwrap();
    create_snapshot(data).unwrap();
    assert_eq!(incomplete(data), 0);
}

#[test]
fn a_snapshot_needs_room_for_its_size_and_a_reserve() {
    let dir = tempfile::tempdir().unwrap();
    assert!(check_space(dir.path(), 0).is_ok());
    if available_space(dir.path()).is_some() {
        let error = check_space(dir.path(), u64::MAX / 2).unwrap_err();
        assert!(error.contains("not enough free space"), "{error}");
    }
}

#[test]
fn a_snapshot_named_in_the_future_does_not_hold_off_backups() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path();
    let future = 10 * DAY.as_millis() as u64;
    std::fs::create_dir_all(backups_root(data).join(future.to_string())).unwrap();
    assert!(is_due(data, 1000));
    std::fs::create_dir_all(backups_root(data).join("1000")).unwrap();
    assert!(!is_due(data, 2000));
}

#[test]
fn a_failing_run_only_logs() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    // `backups` is a file, so the backup folder cannot be created.
    write(&data.join(BACKUPS_DIR), b"not a folder");
    run_if_due(&data);
    assert!(create_snapshot(&data).is_err());
}

#[test]
fn repeated_manual_backups_cannot_push_out_the_daily_history() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path();
    write(&data.join("notes.json"), b"{}");
    for millis in 1..=SNAPSHOTS_KEPT as u64 - 1 {
        std::fs::create_dir_all(backups_root(data).join(millis.to_string())).unwrap();
    }
    let first = create_snapshot(data).unwrap();
    for _ in 0..5 {
        assert_eq!(create_snapshot(data).unwrap().name, first.name);
    }
    assert_eq!(snapshots(data).len(), SNAPSHOTS_KEPT);
    assert!(backups_root(data).join("1").exists());
}

#[cfg(unix)]
#[test]
fn leftovers_are_cleared_even_when_the_attempt_fails() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path();
    let stale = backups_root(data).join(format!("{PARTIAL_PREFIX}1"));
    write(&stale.join("big.bin"), b"leftover");
    let locked = data.join("locked.json");
    write(&locked, b"{}");
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
    if std::fs::read(&locked).is_ok() {
        return; // Running as root: nothing is unreadable.
    }
    assert!(create_snapshot(data).is_err());
    assert!(!stale.exists());
}

#[test]
fn a_database_left_with_its_log_but_no_shared_memory_is_still_copied() {
    let dir = tempfile::tempdir().unwrap();
    let live = dir.path().join("live");
    std::fs::create_dir_all(&live).unwrap();
    let conn = Connection::open(live.join("irgat.db")).unwrap();
    conn.execute_batch(
        "PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
         CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('in the log');",
    )
    .unwrap();
    // What an unclean exit leaves: the database and its log, no -shm.
    let data = dir.path().join("data");
    std::fs::create_dir_all(&data).unwrap();
    std::fs::copy(live.join("irgat.db"), data.join("irgat.db")).unwrap();
    std::fs::copy(live.join("irgat.db-wal"), data.join("irgat.db-wal")).unwrap();
    drop(conn);
    let info = create_snapshot(&data).unwrap();
    let copy = Connection::open(Path::new(&info.path).join("irgat.db")).unwrap();
    let value: String = copy.query_row("SELECT v FROM t", [], |r| r.get(0)).unwrap();
    assert_eq!(value, "in the log");
}

#[test]
fn agents_can_list_and_take_backups_in_any_turn() {
    assert_eq!(AGENT_ACTIONS.len(), 2);
    assert!(AGENT_ACTIONS.contains(&"backups.list"));
    assert!(AGENT_ACTIONS.contains(&"backups.create"));
}
