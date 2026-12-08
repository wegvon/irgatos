use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::session_snapshots::{self, Snapshots};

mod migrations;
mod orchestration;
mod search;
mod sessions;

use migrations::*;
pub(crate) use orchestration::*;
pub(crate) use search::*;
pub(crate) use sessions::*;

pub struct SessionStore {
    conn: Mutex<Connection>,
    read_conn: Mutex<Option<Connection>>,
    snapshots: Option<Snapshots>,
}

fn open_writer(path: &Path) -> rusqlite::Result<Connection> {
    let conn = Connection::open(path)?;
    // macOS and Linux have no single-instance guard, so a second Irgatos can
    // open this database as a writer. Wait for its lock instead of failing the
    // save with SQLITE_BUSY.
    conn.execute_batch(
        "PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;",
    )?;
    migrate(&conn)?;
    Ok(conn)
}

impl SessionStore {
    /// A database SQLite reports as corrupt is moved aside and replaced by
    /// its newest good snapshot (see `session_snapshots`).
    pub fn open(path: PathBuf) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let conn = match open_writer(&path) {
            Ok(conn) => conn,
            Err(error) if session_snapshots::is_corruption(&error) => {
                session_snapshots::recover(&path)?;
                open_writer(&path).map_err(|e| e.to_string())?
            }
            Err(error) => return Err(error.to_string()),
        };
        crate::worktrees::reconcile_removals(&conn)?;
        let read_conn = Connection::open(&path).map_err(|e| e.to_string())?;
        read_conn
            .execute_batch("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;")
            .map_err(|e| e.to_string())?;
        Ok(Self {
            conn: Mutex::new(conn),
            read_conn: Mutex::new(Some(read_conn)),
            snapshots: Some(Snapshots::new(path, session_snapshots::SNAPSHOT_INTERVAL)),
        })
    }

    #[cfg(test)]
    pub fn open_in_memory() -> Result<Self, String> {
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .map_err(|e| e.to_string())?;
        migrate(&conn).map_err(|e| e.to_string())?;
        Ok(Self {
            conn: Mutex::new(conn),
            read_conn: Mutex::new(None),
            snapshots: None,
        })
    }

    pub(crate) fn lock_conn(&self) -> Result<std::sync::MutexGuard<'_, Connection>, String> {
        self.conn
            .lock()
            .map_err(|_| "Session store is locked".into())
    }
}

pub(crate) const DB_FILE: &str = "irgat.db";

pub fn init(app: &AppHandle) -> Result<(), String> {
    init_with(
        || app.path().app_data_dir().map_err(|e| e.to_string()),
        SessionStore::open,
        |store| {
            app.manage(store);
        },
    )
}

// Keep the complete startup path here so the transcript-read test covers it.
fn init_with(
    data_dir: impl FnOnce() -> Result<PathBuf, String>,
    open: impl FnOnce(PathBuf) -> Result<SessionStore, String>,
    manage: impl FnOnce(SessionStore),
) -> Result<(), String> {
    let dir = data_dir()?;
    let store = open(dir.join(DB_FILE))?;
    manage(store);
    Ok(())
}

pub(crate) fn validate_id(value: &str, label: &str) -> Result<(), String> {
    if value.is_empty()
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(format!("Invalid {label} id"));
    }
    Ok(())
}

pub(crate) fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
pub(crate) mod tests;
