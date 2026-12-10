use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::dirs_home;
use crate::fs::expand_home;
use crate::passwd_identity;

mod accounts;
mod io;
mod reap;
mod spawn;
mod sse;

pub(crate) use accounts::*;
pub(crate) use io::*;
pub(crate) use reap::*;
pub(crate) use spawn::*;
pub(crate) use sse::*;

const STDOUT_EVENT: &str = "harness-stdout";
const STDERR_EVENT: &str = "harness-stderr";
const EXIT_EVENT: &str = "harness-exit";
const SSE_EVENT: &str = "harness-sse";
const SSE_END_EVENT: &str = "harness-sse-end";

const DEFAULT_PROVIDER_ACCOUNT_ID: &str = "default";

struct LiveChild {
    cwd: PathBuf,
    stdin: Mutex<Box<dyn Write + Send>>,
    pid: u32,
    account: Option<HarnessAccount>,
    /// Set for a kept agent (see `kept`): stops this app's readers without
    /// ending the agent, which a later app may take over.
    kept: Option<Arc<AtomicBool>>,
}

struct LiveSse {
    stop: Arc<AtomicBool>,
}

struct HarnessInner {
    children: HashMap<String, Arc<LiveChild>>,
    epochs: HashMap<String, u64>,
}

pub struct HarnessHost {
    inner: Mutex<HarnessInner>,
    sse: Mutex<HashMap<String, Arc<LiveSse>>>,
    runtime_binary_paths: Mutex<Option<HashMap<String, String>>>,
    /// Bumped by `kill_all` so a spawn that started before quit cannot reinsert.
    kill_all_gen: AtomicU64,
}

impl HarnessHost {
    pub(crate) fn runtime_binary_path(&self, provider: &str) -> Option<String> {
        self.runtime_binary_paths
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()?
            .get(provider)
            .map(|path| path.trim().to_owned())
            .filter(|path| !path.is_empty())
    }

    pub(crate) fn has_working_dir(&self, path: &Path) -> bool {
        self.lock_inner()
            .children
            .values()
            .any(|child| crate::worktrees::contains_working_dir(path, &child.cwd))
    }

    pub fn new() -> Self {
        Self {
            inner: Mutex::new(HarnessInner {
                children: HashMap::new(),
                epochs: HashMap::new(),
            }),
            sse: Mutex::new(HashMap::new()),
            runtime_binary_paths: Mutex::new(None),
            kill_all_gen: AtomicU64::new(0),
        }
    }

    fn lock_inner(&self) -> std::sync::MutexGuard<'_, HarnessInner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Agent processes this window supervises now.
    pub(crate) fn live_count(&self) -> usize {
        self.lock_inner().children.len()
    }

    /// Whether this app supervises the agent for `session_id`.
    pub(crate) fn owns(&self, session_id: &str) -> bool {
        self.lock_inner().children.contains_key(session_id)
    }

    fn get(&self, session_id: &str) -> Option<Arc<LiveChild>> {
        self.lock_inner().children.get(session_id).cloned()
    }

    /// Stamp this spawn and drop any child already registered under the id.
    fn begin_spawn(&self, session_id: &str) -> (u64, u64, Option<Arc<LiveChild>>) {
        let mut inner = self.lock_inner();
        let kill_all = self.kill_all_gen.load(Ordering::SeqCst);
        let epoch = inner.epochs.entry(session_id.to_string()).or_insert(0);
        *epoch += 1;
        let epoch = *epoch;
        let prev = inner.children.remove(session_id);
        (epoch, kill_all, prev)
    }

    #[cfg(all(test, unix))]
    fn spawn_stamp_current(&self, session_id: &str, epoch: u64, kill_all: u64) -> bool {
        let inner = self.lock_inner();
        self.kill_all_gen.load(Ordering::SeqCst) == kill_all
            && inner.epochs.get(session_id) == Some(&epoch)
    }

    /// Keep the child only if nothing cancelled this spawn while it was forking.
    fn install_spawn(
        &self,
        session_id: String,
        epoch: u64,
        kill_all: u64,
        live: Arc<LiveChild>,
    ) -> Option<Arc<LiveChild>> {
        let mut inner = self.lock_inner();
        if self.kill_all_gen.load(Ordering::SeqCst) != kill_all {
            return Some(live);
        }
        if inner.epochs.get(&session_id) != Some(&epoch) {
            return Some(live);
        }
        if let Some(prev) = inner.children.insert(session_id, live) {
            terminate(prev.pid);
        }
        None
    }

    fn kill_session(&self, session_id: &str) -> Option<Arc<LiveChild>> {
        let mut inner = self.lock_inner();
        *inner.epochs.entry(session_id.to_string()).or_insert(0) += 1;
        inner.children.remove(session_id)
    }

    fn remove_if_pid(&self, session_id: &str, pid: u32) -> Option<Arc<LiveChild>> {
        let mut inner = self.lock_inner();
        if inner.children.get(session_id).map(|live| live.pid) != Some(pid) {
            return None;
        }
        // A finished `parent#child` run is never respawned under its key.
        if session_id.contains('#') {
            inner.epochs.remove(session_id);
        }
        inner.children.remove(session_id)
    }

    /// Drops the spawn stamps of a deleted session and its `session#…` child
    /// runs. A key with a live child keeps its stamp, so a spawn is never lost.
    pub(crate) fn forget_session(&self, session_id: &str) {
        let prefix = format!("{session_id}#");
        let mut inner = self.lock_inner();
        let HarnessInner { children, epochs } = &mut *inner;
        epochs.retain(|key, _| {
            children.contains_key(key) || (key != session_id && !key.starts_with(&prefix))
        });
    }

    fn kill_account(&self, provider: &str, account_id: &str) {
        let children: Vec<(String, Arc<LiveChild>)> = {
            let mut inner = self.lock_inner();
            let session_ids: Vec<String> = inner
                .children
                .iter()
                .filter_map(|(session_id, live)| {
                    let account = live.account.as_ref()?;
                    (account.provider == provider && account.id == account_id)
                        .then(|| session_id.clone())
                })
                .collect();
            session_ids
                .into_iter()
                .filter_map(|session_id| {
                    *inner.epochs.entry(session_id.clone()).or_insert(0) += 1;
                    inner
                        .children
                        .remove(&session_id)
                        .map(|child| (session_id, child))
                })
                .collect()
        };
        for (session_id, _) in &children {
            self.stop_sse(session_id);
        }
        let pids: Vec<u32> = children.iter().map(|(_, child)| child.pid).collect();
        drop(children);
        terminate_all(&pids);
    }

    pub(crate) fn kill_all(&self) {
        self.kill_all_but(&HashSet::new(), None);
    }

    /// Ends every agent except kept ones in `keep`, which go on working for
    /// the next app to take over. Kept agents that are not spared are ended
    /// and forgotten, so nothing waits for them.
    pub(crate) fn kill_all_but(&self, keep: &HashSet<String>, app: Option<&AppHandle>) {
        let all: Vec<(String, Arc<LiveChild>)> = {
            let mut inner = self.lock_inner();
            self.kill_all_gen.fetch_add(1, Ordering::SeqCst);
            inner.children.drain().collect()
        };
        self.stop_all_sse();
        let mut kids = Vec::new();
        for (session_id, live) in all {
            match &live.kept {
                Some(stop) if keep.contains(&session_id) => {
                    stop.store(true, Ordering::SeqCst);
                }
                Some(stop) => {
                    stop.store(true, Ordering::SeqCst);
                    if let Some(dir) = app.and_then(|app| crate::kept::dir(app, &session_id)) {
                        crate::kept::discard_dir(&dir);
                    }
                    kids.push(live);
                }
                None => kids.push(live),
            }
        }
        let pids: Vec<u32> = kids.iter().map(|live| live.pid).collect();
        // Drop stdin before signaling so ACP CLIs that watch the pipe can exit.
        drop(kids);
        terminate_all(&pids);
    }

    fn insert_sse(&self, session_id: String, live: Arc<LiveSse>) -> Option<Arc<LiveSse>> {
        self.sse
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(session_id, live)
    }

    fn stop_sse(&self, session_id: &str) {
        if let Some(live) = self
            .sse
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(session_id)
        {
            live.stop.store(true, Ordering::SeqCst);
        }
    }

    fn stop_all_sse(&self) {
        let streams: Vec<Arc<LiveSse>> = {
            let mut map = self.sse.lock().unwrap_or_else(|e| e.into_inner());
            map.drain().map(|(_, live)| live).collect()
        };
        for live in streams {
            live.stop.store(true, Ordering::SeqCst);
        }
    }
}

impl Drop for HarnessHost {
    fn drop(&mut self) {
        self.kill_all();
    }
}

#[cfg(all(test, windows))]
mod windows_launcher_tests;

#[cfg(unix)]
#[cfg(test)]
mod tests;

#[cfg(test)]
mod output_batcher_tests;

#[cfg(test)]
mod exec_allowlist_tests;

#[cfg(all(windows, test))]
mod windows_binary_tests;

#[cfg(test)]
mod reap_logic_tests;

#[cfg(test)]
mod shared_mcp_tests;
