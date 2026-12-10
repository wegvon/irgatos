//! The desktop's local engine: the bundled `irgat-host` running beside the
//! app on a random loopback port, so local Claude, Antigravity and Vibe turns
//! run in a process that outlives any window. As with `remote.rs`, the
//! renderer never receives the host's credential: every request and event
//! stream goes through here, which adds it.
//!
//! The host keeps its own database in the app data folder; `irgat.db` and the
//! sessions in it are never read or written by this module.
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::fs::File;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, EventTarget, Manager, State};

use crate::remote::{self, StreamMessage};

mod commands;
mod engine;
mod process;
mod setup;
mod surface;
#[cfg(all(test, unix))]
pub(crate) mod surface_test_support;
#[cfg(all(test, unix))]
mod tests;

pub use commands::*;
use process::*;
use setup::*;
pub(crate) use surface::*;

const SETTINGS_FILE: &str = "local-engine.json";
const DATA_DIR: &str = "local-engine";
const EVENTS: &str = "irgat:local-engine-events";
/// The line `irgat-host serve --local-token-stdin` prints once it listens.
const READY_PREFIX: &str = "IRGAT_HOST_READY ";
const READY_TIMEOUT: Duration = Duration::from_secs(30);
/// How long the host gets to interrupt its turns and close its database
/// after its stdin closes, before it is killed.
const STOP_GRACE: Duration = Duration::from_secs(5);
const MIN_NODE_MAJOR: u32 = 24;
const STDERR_TAIL: usize = 4000;

/// How to start a host process. Tests start a stand-in.
pub struct Launch {
    pub program: PathBuf,
    pub args: Vec<OsString>,
    pub env: Vec<(String, String)>,
    pub log: Option<PathBuf>,
}

struct Running {
    child: Child,
    /// Held open: the host stops when it reads end of file here, so it also
    /// stops when this app dies without cleaning up.
    stdin: Option<ChildStdin>,
    port: u16,
    environment_id: String,
    token: String,
}

/// What a request needs to reach the host.
#[derive(Clone)]
struct Connection {
    endpoint: String,
    environment_id: String,
    token: String,
}

impl Running {
    fn connection(&self) -> Connection {
        Connection {
            endpoint: format!("http://127.0.0.1:{}", self.port),
            environment_id: self.environment_id.clone(),
            token: self.token.clone(),
        }
    }
}

#[derive(Default)]
struct Inner {
    running: Option<Running>,
    starting: bool,
    error: Option<String>,
    /// Bumped by every stop: a start that finishes after one is discarded.
    epoch: u64,
    /// The app is exiting; nothing starts again.
    closed: bool,
}

/// Why the engine itself ended a stream, which its chat must hear about.
const TURNED_OFF: &str = "The local engine was turned off";
const QUITTING: &str = "Irgatos is quitting";

/// Set when the engine stops: the stream's reader then reports it as the end.
type StreamEnd = Arc<Mutex<Option<&'static str>>>;

struct EventStream {
    generation: u64,
    stop: Arc<AtomicBool>,
    ended: StreamEnd,
    /// The window that opened it; closing the window stops the stream.
    owner: String,
}

struct SurfaceStream {
    generation: u64,
    stop: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct LocalEngine {
    inner: Mutex<Inner>,
    /// Serializes starts, so concurrent first requests share one host.
    start: Mutex<()>,
    streams: Mutex<HashMap<String, EventStream>>,
    /// The window-independent host stream behind browser and phone push.
    surface_stream: Mutex<Option<SurfaceStream>>,
    /// Host sessions a native surface created or acted on. A reopened window
    /// keeps those IDs on the engine instead of looking in desktop storage.
    surface_sessions: Mutex<HashSet<String>>,
    stream_generation: AtomicU64,
}

/// What the renderer may know about the host: never its credential.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    enabled: bool,
    /// `stopped`, `starting`, `running` or `failed`.
    state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    environment_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}
