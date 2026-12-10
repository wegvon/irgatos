//! Daily rolling copies of the app's own data, kept in `<app data>/backups/`.
//!
//! Each snapshot is a folder named by its creation time in milliseconds. It is
//! built as `.partial-<millis>` and renamed when complete, so a crash
//! mid-copy never leaves something that looks like a finished backup. SQLite
//! databases are copied through `VACUUM INTO`, which reads one consistent
//! version while the app keeps writing; everything else is copied as is.
//! Caches, logs, binaries, derived indexes, re-enterable API keys and earlier
//! backups are skipped.
//!
//! The background run is fault-isolated: every error, and even a panic, only
//! logs a line and is recorded in `backups/last-run.json` for Settings to
//! show. Startup and the duty engine never wait on it.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

pub const BACKUPS_DIR: &str = "backups";
/// Snapshots kept; older ones are deleted after each new one.
pub const SNAPSHOTS_KEPT: usize = 10;
const DAY: Duration = Duration::from_secs(24 * 60 * 60);
/// Let startup settle before the first copy.
const FIRST_RUN_DELAY: Duration = Duration::from_secs(120);
/// The app runs for days; check this often whether a day has passed.
const CHECK_INTERVAL: Duration = Duration::from_secs(60 * 60);
/// A single file this large is not user data worth a daily copy.
const FILE_MAX: u64 = 512 * 1024 * 1024;
/// A manual snapshot this soon after the last one returns that one instead,
/// so repeated requests cannot push the daily history out.
const MANUAL_MIN_GAP: Duration = Duration::from_secs(60 * 60);
/// Free space left on the disk after a snapshot, on top of its own size.
const FREE_SPACE_RESERVE: u64 = 1024 * 1024 * 1024;
const PARTIAL_PREFIX: &str = ".partial-";
/// A snapshot that lost files: kept for inspection, never counted as done.
const INCOMPLETE_SUFFIX: &str = ".incomplete";
/// The outcome of the latest attempt, kept beside the snapshots.
const LAST_RUN_FILE: &str = "last-run.json";
const SQLITE_HEADER: &[u8; 16] = b"SQLite format 3\0";

/// Names skipped anywhere in the tree.
#[rustfmt::skip]
const SKIP_NAMES: &[&str] = &[
    BACKUPS_DIR, "node_modules", "logs", ".DS_Store",
    "cache", "caches", "Cache", "Caches", "GPUCache", "Code Cache",
    // Downloaded engine and runtime binaries; reinstalled on demand.
    "local-engine",
    // Generated hook scripts.
    "git-hooks",
    // Per-turn undo points for agent edits, already a rolling store.
    "checkpoints",
    // Derived from chats; rebuilt by indexing.
    "semantic-index.db",
    // Runtime address of the running app, rewritten at every start.
    "control-endpoint",
    // Provider API keys and access tokens, re-entered in Settings; the
    // encrypted vault of saved keys and logins; paired phones' keys. None is
    // worth multiplying tenfold on disk.
    "mail-executor-key", "memory-bear-key", "semantic-index-key",
    "voice-transcription-key", "voice-live-gemini-key", "web-access.token",
    "phone-link-relay.token", "web-push-vapid.pk8", "secrets.db", "phone-link",
];
/// Suffixes skipped anywhere in the tree. `-wal`/`-shm` are folded into the
/// `VACUUM INTO` copy of their database.
#[rustfmt::skip]
const SKIP_SUFFIXES: &[&str] = &[
    ".snapshots", ".log", ".tmp", "-wal", "-shm", "-journal",
    ".dylib", ".so", ".exe", ".app",
];

/// Serializes snapshots so the daily run and a manual one never overlap.
static RUNNING: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupInfo {
    pub name: String,
    pub path: String,
    pub created_at_ms: u64,
    pub bytes: u64,
    pub files: u64,
}

/// How the latest backup attempt went, daily or on demand.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastRun {
    pub at_ms: u64,
    pub error: Option<String>,
    pub skipped: u64,
}

/// The snapshots, newest first, and how the latest attempt went.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    pub backups: Vec<BackupInfo>,
    pub last_run: Option<LastRun>,
}

fn display_err(path: &Path, error: impl std::fmt::Display) -> String {
    format!("{}: {error}", path.display())
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or_default()
}

/// Whether `name` is left out of every snapshot.
pub fn is_excluded(name: &str) -> bool {
    SKIP_NAMES.contains(&name)
        || SKIP_SUFFIXES.iter().any(|suffix| name.ends_with(suffix))
        || name.starts_with(PARTIAL_PREFIX)
        || name.ends_with(INCOMPLETE_SUFFIX)
        || name.contains(".corrupt-")
}

fn backups_root(data: &Path) -> PathBuf {
    data.join(BACKUPS_DIR)
}

/// Finished snapshots, oldest first.
fn snapshots(data: &Path) -> Vec<(u64, PathBuf)> {
    let mut found: Vec<(u64, PathBuf)> = std::fs::read_dir(backups_root(data))
        .map(|entries| {
            entries
                .flatten()
                .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
                .filter_map(|entry| {
                    let millis = entry.file_name().to_str()?.parse().ok()?;
                    Some((millis, entry.path()))
                })
                .collect()
        })
        .unwrap_or_default();
    found.sort();
    found
}

fn is_sqlite(path: &Path) -> bool {
    use std::io::Read;
    let mut header = [0u8; 16];
    std::fs::File::open(path)
        .and_then(|mut file| file.read_exact(&mut header))
        .is_ok()
        && &header == SQLITE_HEADER
}

fn vacuum_into(source: &Path, target: &Path, flags: OpenFlags) -> Result<(), String> {
    let conn = Connection::open_with_flags(source, flags | OpenFlags::SQLITE_OPEN_NO_MUTEX)
        .map_err(|e| display_err(source, e))?;
    conn.busy_timeout(Duration::from_secs(5))
        .and_then(|()| conn.execute("VACUUM INTO ?1", [target.to_string_lossy()]))
        .map(|_| ())
        .map_err(|e| display_err(source, e))
}

/// One consistent copy of a live database, its write-ahead log included. A
/// read-only connection cannot replay a `-wal` left without its `-shm` by an
/// unclean exit, so that case reopens read-write (which recovers the log),
/// and only as a last resort copies the files as they are.
fn copy_sqlite(source: &Path, target: &Path) -> Result<(), String> {
    let first = vacuum_into(source, target, OpenFlags::SQLITE_OPEN_READ_ONLY);
    let Err(error) = first else { return Ok(()) };
    let _ = std::fs::remove_file(target);
    if vacuum_into(source, target, OpenFlags::SQLITE_OPEN_READ_WRITE).is_ok() {
        return Ok(());
    }
    let _ = std::fs::remove_file(target);
    eprintln!("[backup] {error}; copying {} as is", source.display());
    std::fs::copy(source, target).map_err(|e| display_err(source, e))?;
    let mut wal = source.as_os_str().to_owned();
    wal.push("-wal");
    let mut wal_target = target.as_os_str().to_owned();
    wal_target.push("-wal");
    match std::fs::copy(&wal, &wal_target) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(display_err(source, e)),
        _ => Ok(()),
    }
}

#[cfg(unix)]
fn is_executable(meta: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    meta.permissions().mode() & 0o111 != 0
}

#[cfg(not(unix))]
fn is_executable(_meta: &std::fs::Metadata) -> bool {
    false
}

#[cfg(unix)]
fn owner_only_dir(dir: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
}

#[cfg(not(unix))]
fn owner_only_dir(_dir: &Path) {}

#[derive(Default)]
struct Tally {
    files: u64,
    bytes: u64,
    failed: u64,
    skipped: u64,
    low_space: bool,
}

/// Read-only on purpose: `fs::copy` keeps the source's mode, so a copy of a
/// read-only file cannot be opened for writing. macOS fsyncs either way.
fn sync_file(path: &Path) -> Result<(), String> {
    std::fs::File::open(path)
        .and_then(|file| file.sync_all())
        .map_err(|e| display_err(path, e))
}

/// Bytes the current user may still write on the disk holding `dir`.
#[cfg(unix)]
fn available_space(dir: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(dir.as_os_str().as_bytes()).ok()?;
    let mut stats = unsafe { std::mem::zeroed::<libc::statvfs>() };
    if unsafe { libc::statvfs(path.as_ptr(), &mut stats) } != 0 {
        return None;
    }
    #[allow(clippy::unnecessary_cast)]
    Some(stats.f_bavail as u64 * stats.f_frsize as u64)
}

#[cfg(not(unix))]
fn available_space(_dir: &Path) -> Option<u64> {
    None
}

/// Refuses to start when the last snapshot's size plus a reserve no longer
/// fits, so a backup never fills the disk the app itself writes to.
fn check_space(root: &Path, expected: u64) -> Result<(), String> {
    let needed = expected + FREE_SPACE_RESERVE;
    match available_space(root) {
        Some(free) if free < needed => Err(format!(
            "not enough free space for a backup: {free} bytes free, {needed} needed"
        )),
        _ => Ok(()),
    }
}

/// Copies `from` into `to`, skipping what is not user data. A file that
/// fails to copy is logged and skipped so one bad file never loses the rest.
fn copy_tree(from: &Path, to: &Path, tally: &mut Tally) -> Result<(), String> {
    std::fs::create_dir_all(to).map_err(|e| display_err(to, e))?;
    let entries = std::fs::read_dir(from).map_err(|e| display_err(from, e))?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if is_excluded(name_str) {
            continue;
        }
        let source = entry.path();
        let target = to.join(&name);
        // symlink_metadata: never follow a link out of the data folder.
        let Ok(meta) = std::fs::symlink_metadata(&source) else {
            continue;
        };
        if meta.is_dir() {
            if let Err(error) = copy_tree(&source, &target, tally) {
                if tally.low_space {
                    return Err(error);
                }
                tally.failed += 1;
                eprintln!("[backup] failed {error}");
            }
            continue;
        }
        if !meta.is_file() || meta.len() > FILE_MAX || is_executable(&meta) {
            tally.skipped += 1;
            eprintln!("[backup] left out {}", source.display());
            continue;
        }
        // The folder may have grown since the last snapshot was sized.
        if tally.files.is_multiple_of(50)
            && available_space(to).is_some_and(|free| free < FREE_SPACE_RESERVE)
        {
            tally.low_space = true;
            return Err("disk space fell below the 1 GB reserve; backup stopped".into());
        }
        let copied = if is_sqlite(&source) {
            copy_sqlite(&source, &target)
        } else {
            std::fs::copy(&source, &target)
                .map(|_| ())
                .map_err(|e| display_err(&source, e))
        };
        let synced = copied
            .and_then(|()| sync_file(&target))
            .and_then(|()| std::fs::metadata(&target).map_err(|e| display_err(&target, e)));
        match synced {
            Ok(written) => {
                tally.files += 1;
                tally.bytes += written.len();
            }
            Err(error) => {
                let _ = std::fs::remove_file(&target);
                tally.failed += 1;
                eprintln!("[backup] failed {error}");
            }
        }
    }
    crate::state_file::sync_dir(to)
}

/// Removes partial copies left by a crash and the previous incomplete one,
/// before free space is measured, so a leftover can never wedge backups.
fn clear_leftovers(root: &Path) {
    for entry in std::fs::read_dir(root).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with(PARTIAL_PREFIX) || name.ends_with(INCOMPLETE_SUFFIX) {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

/// Removes snapshots beyond the newest `keep`. Only folders this module
/// names are ever touched.
fn prune(data: &Path, keep: usize) {
    let found = snapshots(data);
    let excess = found.len().saturating_sub(keep);
    for (_, old) in found.into_iter().take(excess) {
        if let Err(error) = std::fs::remove_dir_all(&old) {
            eprintln!("[backup] could not prune {}: {error}", old.display());
        }
    }
}

fn last_run_path(data: &Path) -> PathBuf {
    backups_root(data).join(LAST_RUN_FILE)
}

/// How the latest attempt went; `None` before the first one.
pub fn last_run(data: &Path) -> Option<LastRun> {
    serde_json::from_slice(&std::fs::read(last_run_path(data)).ok()?).ok()
}

fn record(data: &Path, run: &LastRun) {
    let saved = serde_json::to_vec(run)
        .map_err(|e| e.to_string())
        .and_then(|bytes| crate::state_file::write_atomic(&last_run_path(data), &bytes));
    if let Err(error) = saved {
        eprintln!("[backup] could not record the last run: {error}");
    }
}

/// Takes one snapshot of `data` now, prunes old ones and records the outcome
/// for Settings.
pub fn create_snapshot(data: &Path) -> Result<BackupInfo, String> {
    let now = now_millis();
    if let Some((millis, path)) = snapshots(data).into_iter().rfind(|(m, _)| *m <= now) {
        if now - millis < MANUAL_MIN_GAP.as_millis() as u64 {
            return Ok(info(millis, &path));
        }
    }
    let result = take_snapshot(data);
    let run = match &result {
        Ok((info, skipped)) => LastRun {
            at_ms: info.created_at_ms,
            error: None,
            skipped: *skipped,
        },
        Err(error) => LastRun {
            at_ms: now_millis(),
            error: Some(error.clone()),
            skipped: 0,
        },
    };
    // No folder to record into is itself the failure being reported.
    if backups_root(data).is_dir() {
        record(data, &run);
    }
    result.map(|(info, _)| info)
}

/// The new snapshot and how many files it left out.
fn take_snapshot(data: &Path) -> Result<(BackupInfo, u64), String> {
    let _running = RUNNING
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let root = backups_root(data);
    std::fs::create_dir_all(&root).map_err(|e| display_err(&root, e))?;
    owner_only_dir(&root);
    clear_leftovers(&root);
    let mut millis = now_millis();
    while root.join(millis.to_string()).exists() {
        millis += 1;
    }
    let mut last = Tally::default();
    if let Some((_, newest)) = snapshots(data).last() {
        dir_tally(newest, &mut last);
    }
    check_space(&root, last.bytes)?;
    let partial = root.join(format!("{PARTIAL_PREFIX}{millis}"));
    let mut tally = Tally::default();
    if let Err(error) = copy_tree(data, &partial, &mut tally) {
        let _ = std::fs::remove_dir_all(&partial);
        return Err(error);
    }
    if tally.failed > 0 {
        // Never let a copy that lost files stand in for a good one, nor
        // prune a good one to make room for it.
        let incomplete = root.join(format!("{millis}{INCOMPLETE_SUFFIX}"));
        let kept = std::fs::rename(&partial, &incomplete).is_ok();
        if !kept {
            let _ = std::fs::remove_dir_all(&partial);
        }
        return Err(format!(
            "backup incomplete: {} item(s) failed to copy{}",
            tally.failed,
            if kept {
                format!("; kept as {}", incomplete.display())
            } else {
                String::new()
            }
        ));
    }
    let finished = root.join(millis.to_string());
    crate::state_file::sync_dir(&partial)?;
    std::fs::rename(&partial, &finished).map_err(|e| {
        let _ = std::fs::remove_dir_all(&partial);
        display_err(&finished, e)
    })?;
    crate::state_file::sync_dir(&root)?;
    prune(data, SNAPSHOTS_KEPT);
    let info = BackupInfo {
        name: millis.to_string(),
        path: finished.to_string_lossy().into_owned(),
        created_at_ms: millis,
        bytes: tally.bytes,
        files: tally.files,
    };
    Ok((info, tally.skipped))
}

fn dir_tally(dir: &Path, tally: &mut Tally) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        match entry.metadata() {
            Ok(meta) if meta.is_dir() => dir_tally(&entry.path(), tally),
            Ok(meta) => {
                tally.files += 1;
                tally.bytes += meta.len();
            }
            Err(_) => {}
        }
    }
}

fn info(millis: u64, path: &Path) -> BackupInfo {
    let mut tally = Tally::default();
    dir_tally(path, &mut tally);
    BackupInfo {
        name: millis.to_string(),
        path: path.to_string_lossy().into_owned(),
        created_at_ms: millis,
        bytes: tally.bytes,
        files: tally.files,
    }
}

/// Finished snapshots, newest first.
pub fn list_snapshots(data: &Path) -> Vec<BackupInfo> {
    let found = snapshots(data).into_iter().rev();
    found.map(|(millis, path)| info(millis, &path)).collect()
}

/// Whether the newest snapshot is at least a day old, or there is none. A
/// snapshot named in the future (the clock was set back) is ignored, so it
/// cannot hold off backups until the clock catches up.
pub fn is_due(data: &Path, now_ms: u64) -> bool {
    snapshots(data)
        .into_iter()
        .rfind(|(millis, _)| *millis <= now_ms)
        .is_none_or(|(newest, _)| now_ms - newest >= DAY.as_millis() as u64)
}

/// Snapshots `data` when one is due. Never panics and never returns an error:
/// a failure is logged and retried at the next check.
pub fn run_if_due(data: &Path) {
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if is_due(data, now_millis()) {
            create_snapshot(data).map(Some)
        } else {
            Ok(None)
        }
    }));
    match outcome {
        Ok(Ok(Some(info))) => eprintln!(
            "[backup] saved {} files ({} bytes) to {}",
            info.files, info.bytes, info.path
        ),
        Ok(Ok(None)) => {}
        Ok(Err(error)) => eprintln!("[backup] warning: daily backup failed: {error}"),
        Err(_) => {
            eprintln!("[backup] warning: daily backup panicked; will retry");
            if backups_root(data).is_dir() {
                record(
                    data,
                    &LastRun {
                        at_ms: now_millis(),
                        error: Some("The backup stopped unexpectedly; it will retry.".into()),
                        skipped: 0,
                    },
                );
            }
        }
    }
}

/// Starts the daily backup on its own thread; returns at once.
pub fn init(app: &AppHandle) {
    let data = match app.path().app_data_dir() {
        Ok(data) => data,
        Err(error) => {
            eprintln!("[backup] warning: no app data folder, backups off: {error}");
            return;
        }
    };
    let spawned = std::thread::Builder::new()
        .name("data-backup".into())
        .spawn(move || {
            std::thread::sleep(FIRST_RUN_DELAY);
            loop {
                run_if_due(&data);
                std::thread::sleep(CHECK_INTERVAL);
            }
        });
    if let Err(error) = spawned {
        eprintln!("[backup] warning: could not start backups: {error}");
    }
}

fn app_data(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

/// What `irgat app` may ask for during any agent turn.
pub const AGENT_ACTIONS: [&str; 2] = ["backups.list", "backups.create"];

pub fn agent_action(app: &AppHandle, action: &str) -> Result<serde_json::Value, String> {
    let data = app_data(app)?;
    let value = match action {
        "backups.list" => serde_json::to_value(overview(&data)),
        "backups.create" => serde_json::to_value(create_snapshot(&data)?),
        _ => return Err(format!("Unknown backups action: {action}")),
    };
    value.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn create_data_backup(app: AppHandle) -> Result<BackupInfo, String> {
    let data = app_data(&app)?;
    tauri::async_runtime::spawn_blocking(move || create_snapshot(&data))
        .await
        .map_err(|e| e.to_string())?
}

pub fn overview(data: &Path) -> Overview {
    Overview {
        backups: list_snapshots(data),
        last_run: last_run(data),
    }
}

#[tauri::command]
pub async fn list_data_backups(app: AppHandle) -> Result<Overview, String> {
    let data = app_data(&app)?;
    tauri::async_runtime::spawn_blocking(move || overview(&data))
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests;
