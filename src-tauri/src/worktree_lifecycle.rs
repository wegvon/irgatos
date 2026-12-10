use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};

use crate::fs::{expand_home, path_to_js};
use crate::worktrees::{contains_working_dir, path_contains_symlink};

mod config;
mod ports;
mod setup;
#[cfg(test)]
mod tests;
mod trust;
mod worker;

use config::*;
use ports::*;
use setup::*;
use trust::*;

pub use config::{WorktreeConfig, WorktreeSettings};
pub(crate) use ports::{assigned_port, dev_command, ensure_port, port_in_use, session_env};
pub(crate) use setup::{start_setup, stop_all_setups};
pub use setup::{SetupEvent, SetupStatus};
pub(crate) use worker::prepare_worker;
pub use worker::WorkerEnvironment;

#[derive(Default)]
struct Lifecycle {
    reservations: Mutex<Vec<(PathBuf, bool)>>,
}

static LIFECYCLE: Lifecycle = Lifecycle {
    reservations: Mutex::new(Vec::new()),
};

/// Held from before process creation through host registration, or across the
/// entire removal. The registry mutex is only held while acquiring/releasing.
pub(crate) struct Reservation<'a> {
    lifecycle: &'a Lifecycle,
    path: PathBuf,
    removing: bool,
}

impl Lifecycle {
    fn reserve(&self, path: &Path, removing: bool) -> Result<Reservation<'_>, String> {
        let path = match path.canonicalize() {
            Ok(path) => path,
            // Git can remove a registered worktree whose folder is missing.
            Err(_) if removing => path.to_path_buf(),
            Err(error) => return Err(format!("Cannot open working directory: {error}")),
        };
        let mut reservations = self.reservations.lock().unwrap_or_else(|e| e.into_inner());
        if reservations.iter().any(|(other, exclusive)| {
            (removing || *exclusive)
                && (contains_working_dir(&path, other) || contains_working_dir(other, &path))
        }) {
            return Err(
                "This working copy is starting a process or being deleted. Try again when it finishes."
                    .into(),
            );
        }
        reservations.push((path.clone(), removing));
        Ok(Reservation {
            lifecycle: self,
            path,
            removing,
        })
    }
}

impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        let mut reservations = self
            .lifecycle
            .reservations
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(index) = reservations
            .iter()
            .position(|(path, removing)| *path == self.path && *removing == self.removing)
        {
            reservations.swap_remove(index);
        }
    }
}

pub(crate) fn reserve_spawn(path: &Path) -> Result<Reservation<'static>, String> {
    LIFECYCLE.reserve(path, false)
}

/// A setup command still running in the working copy is stopped first, and
/// its reservation given a moment to go, so removing a worktree never waits
/// on an install that would only fail once its folder is gone.
pub(crate) fn reserve_removal(path: &Path) -> Result<Reservation<'static>, String> {
    if !cancel_setups(Some(path)) {
        return LIFECYCLE.reserve(path, true);
    }
    let deadline = Instant::now() + SETUP_STOP_WAIT;
    loop {
        match LIFECYCLE.reserve(path, true) {
            Err(_) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            reserved => return reserved,
        }
    }
}

// Per-worktree environment: every linked worktree gets its own port, and a
// project can run a setup command in each new one.

pub(crate) const DEFAULT_PORT_RANGE: [u16; 2] = [4100, 4199];
/// Committed with the project, read from the main checkout.
const SHARED_CONFIG: &str = ".irgatos/worktree.json";
/// This clone's overrides from Project Settings. Lives in the Git common dir so
/// it never shows up as a change.
const LOCAL_CONFIG: &str = "irgatos/worktree.json";
/// Both live in the linked worktree's own Git dir, which Git deletes with it.
const PORT_FILE: &str = "irgatos-port";
const SETUP_LOG: &str = "irgatos-setup.log";
/// A new worktree whose committed setup waits to be trusted, so the ask
/// survives a restart.
const SETUP_PENDING: &str = "irgatos-setup-pending";
/// The committed setup commands the user trusted in this clone, by SHA-256.
/// Lives in the Git common dir, so the repository itself can never add one.
const TRUST_FILE: &str = "irgatos/trusted-setup.json";
const MAX_TRUSTED_SETUPS: usize = 100;
const SETUP_STOP_WAIT: Duration = Duration::from_secs(5);
const SETUP_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const SETUP_OUTPUT_TAIL: u64 = 4096;
const MAX_PORT_RANGE: u32 = 10_000;
pub(crate) const SETUP_EVENT: &str = "worktree-setup";

#[tauri::command(async)]
pub async fn worktree_prepare_worker(
    lead_cwd: String,
    path: String,
) -> Result<WorkerEnvironment, String> {
    tauri::async_runtime::spawn_blocking(move || {
        prepare_worker(&expand_home(&lead_cwd), &expand_home(&path), SETUP_TIMEOUT)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn location_for(cwd: &str) -> Result<GitLocation, String> {
    locate(&expand_home(cwd)).ok_or_else(|| "This folder is not a Git repository".into())
}

#[tauri::command(async)]
pub fn worktree_settings(cwd: String) -> Result<WorktreeSettings, String> {
    Ok(settings_for(&location_for(&cwd)?))
}

#[tauri::command(async)]
pub fn worktree_settings_save(
    cwd: String,
    local: WorktreeConfig,
) -> Result<WorktreeSettings, String> {
    save_local(&location_for(&cwd)?, local)
}

/// The port processes in this working copy get, or null outside a linked worktree.
#[tauri::command(async)]
pub fn worktree_port(cwd: String) -> Option<u16> {
    ensure_port(&expand_home(&cwd))
}

#[tauri::command(async)]
pub fn worktree_setup_status(path: String) -> Option<SetupEvent> {
    let location = locate(&expand_home(&path))?;
    let key = path_to_js(&location.root);
    let recorded = SETUP_RUNS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .and_then(|runs| runs.get(&key).cloned());
    recorded.or_else(|| pending_setup(&location))
}

/// Trusts the repository's committed setup command in this clone, from
/// Project Settings, when it is still the command the user was shown.
#[tauri::command(async)]
pub fn worktree_setup_trust(cwd: String, sha256: String) -> Result<WorktreeSettings, String> {
    let location = location_for(&cwd)?;
    let settings = settings_for(&location);
    let command = settings
        .effective
        .setup
        .filter(|_| settings.local.setup.is_none())
        .ok_or("This project has no committed setup command to trust")?;
    if setup_hash(&command) != sha256 {
        return Err("The setup command changed since it was shown. Review it again.".into());
    }
    trust_setup(&location, &command)?;
    Ok(settings_for(&location))
}

/// Runs the worktree's setup command again. `trust` with the `sha256` the
/// user was shown trusts the repository's committed command in this clone
/// first; a command that changed since asks again.
#[tauri::command(async)]
pub fn worktree_setup_run(
    app: AppHandle,
    path: String,
    trust: Option<bool>,
    sha256: Option<String>,
) -> Result<Option<String>, String> {
    let location = location_for(&path)?;
    if location.worktree_git_dir.is_none() {
        return Err("Setup commands only run in linked worktrees".into());
    }
    let trust = match (trust.unwrap_or(false), sha256.as_deref()) {
        (false, _) => None,
        (true, Some(sha256)) => Some(sha256),
        (true, None) => {
            return Err("Trusting a setup command needs the hash of the command shown".into())
        }
    };
    Ok(start_setup(app, &location.root, trust))
}
