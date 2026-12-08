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

/// 32 random bytes, the shape the host accepts as a credential.
fn new_token() -> Result<String, String> {
    use ring::rand::SecureRandom;
    let mut bytes = [0u8; 32];
    ring::rand::SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| "Could not create a local engine credential")?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

/// Records a host that exited on its own.
fn reap(inner: &mut Inner) {
    let Some(running) = inner.running.as_mut() else {
        return;
    };
    if let Ok(Some(status)) = running.child.try_wait() {
        inner.error = Some(format!("The local engine stopped unexpectedly ({status})"));
        inner.running = None;
    }
}

fn stop_process(mut running: Running) {
    drop(running.stdin.take());
    let deadline = Instant::now() + STOP_GRACE;
    while Instant::now() < deadline {
        if !matches!(running.child.try_wait(), Ok(None)) {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = running.child.kill();
    let _ = running.child.wait();
}

fn append_tail(tail: &Mutex<String>, line: &str) {
    if let Ok(mut tail) = tail.lock() {
        tail.push_str(line);
        tail.push('\n');
        if tail.len() > STDERR_TAIL {
            let cut = tail.len() - STDERR_TAIL;
            let cut = (cut..tail.len())
                .find(|&i| tail.is_char_boundary(i))
                .unwrap_or(tail.len());
            tail.drain(..cut);
        }
    }
}

fn spawn(launch: &Launch, token: &str) -> Result<Running, String> {
    let mut cmd = Command::new(&launch.program);
    cmd.args(&launch.args)
        .envs(launch.env.iter().map(|(key, value)| (key, value)))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    crate::hide_window_console(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Could not start the local engine: {e}"))?;
    let fail = |child: &mut Child, message: String| {
        let _ = child.kill();
        let _ = child.wait();
        Err(message)
    };
    // The credential travels on stdin only: never argv, never the environment.
    let mut stdin = child.stdin.take();
    let sent = stdin
        .as_mut()
        .map(|pipe| {
            pipe.write_all(format!("{token}\n").as_bytes())
                .and_then(|()| pipe.flush())
        })
        .is_some_and(|result| result.is_ok());
    if !sent {
        return fail(&mut child, "Could not start the local engine".into());
    }
    let log = launch
        .log
        .as_ref()
        .and_then(|path| File::create(path).ok())
        .map(|file| Arc::new(Mutex::new(file)));
    let tail = Arc::new(Mutex::new(String::new()));
    let (ready_tx, ready_rx) = mpsc::channel::<String>();
    if let Some(stdout) = child.stdout.take() {
        let log = log.clone();
        std::thread::spawn(move || {
            let mut ready = Some(ready_tx);
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                if let Some(rest) = line.strip_prefix(READY_PREFIX) {
                    if let Some(tx) = ready.take() {
                        let _ = tx.send(rest.to_string());
                    }
                }
                if let Some(log) = &log {
                    if let Ok(mut file) = log.lock() {
                        let _ = writeln!(file, "{line}");
                    }
                }
            }
        });
    }
    let stderr = child.stderr.take().map(|stderr| {
        let tail = tail.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines() {
                let Ok(line) = line else { break };
                append_tail(&tail, &line);
                if let Some(log) = &log {
                    if let Ok(mut file) = log.lock() {
                        let _ = writeln!(file, "{line}");
                    }
                }
            }
        })
    });
    let ready = ready_rx.recv_timeout(READY_TIMEOUT);
    let parsed = ready.ok().and_then(|line| {
        let value: Value = serde_json::from_str(&line).ok()?;
        let port = value
            .get("port")
            .and_then(Value::as_u64)
            .and_then(|port| u16::try_from(port).ok())
            .filter(|port| *port > 0)?;
        let environment_id = value
            .get("environmentId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())?
            .to_string();
        Some((port, environment_id))
    });
    let Some((port, environment_id)) = parsed else {
        let _ = child.kill();
        let _ = child.wait();
        if let Some(handle) = stderr {
            let _ = handle.join();
        }
        let detail = tail
            .lock()
            .map(|tail| tail.trim().to_string())
            .unwrap_or_default();
        return Err(if detail.is_empty() {
            "The local engine did not start".into()
        } else {
            format!("The local engine did not start: {detail}")
        });
    };
    Ok(Running {
        child,
        stdin,
        port,
        environment_id,
        token: token.to_string(),
    })
}

/// Errors worded for a host on this computer rather than over SSH.
fn local_error(error: String) -> String {
    if error.starts_with("Machine is unreachable") {
        "The local engine is not responding. It restarts on the next request.".into()
    } else {
        error.replacen(
            "Host rejected request",
            "Local engine rejected the request",
            1,
        )
    }
}

impl LocalEngine {
    fn status(&self, enabled: bool) -> Status {
        let Ok(mut inner) = self.inner.lock() else {
            return Status {
                enabled,
                state: "failed",
                port: None,
                environment_id: None,
                pid: None,
                error: Some("The local engine is unavailable".into()),
            };
        };
        reap(&mut inner);
        let running = inner.running.as_ref();
        Status {
            enabled,
            state: if running.is_some() {
                "running"
            } else if inner.starting {
                "starting"
            } else if inner.error.is_some() && enabled {
                "failed"
            } else {
                "stopped"
            },
            port: running.map(|r| r.port),
            environment_id: running.map(|r| r.environment_id.clone()),
            pid: running.map(|r| r.child.id()),
            error: if running.is_none() && enabled {
                inner.error.clone()
            } else {
                None
            },
        }
    }

    fn current(&self) -> Result<Option<Connection>, String> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "The local engine is unavailable")?;
        if inner.closed {
            return Err(QUITTING.into());
        }
        reap(&mut inner);
        Ok(inner.running.as_ref().map(Running::connection))
    }

    /// The running host, started first when there is none.
    fn connection(
        &self,
        launch: &dyn Fn() -> Result<Launch, String>,
    ) -> Result<Connection, String> {
        if let Some(connection) = self.current()? {
            return Ok(connection);
        }
        let _start = self
            .start
            .lock()
            .map_err(|_| "The local engine is unavailable")?;
        if let Some(connection) = self.current()? {
            return Ok(connection);
        }
        let epoch = {
            let mut inner = self
                .inner
                .lock()
                .map_err(|_| "The local engine is unavailable")?;
            inner.starting = true;
            inner.error = None;
            inner.epoch
        };
        let started = launch().and_then(|launch| spawn(&launch, &new_token()?));
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "The local engine is unavailable")?;
        inner.starting = false;
        match started {
            Ok(running) if inner.epoch != epoch || inner.closed => {
                drop(inner);
                stop_process(running);
                Err(TURNED_OFF.into())
            }
            Ok(running) => {
                let connection = running.connection();
                inner.running = Some(running);
                Ok(connection)
            }
            Err(error) => {
                inner.error = Some(error.clone());
                Err(error)
            }
        }
    }

    /// Stops the host and its event streams. `close` keeps it from starting
    /// again, for the app's exit.
    fn stop(&self, close: bool) {
        if let Ok(mut streams) = self.streams.lock() {
            for (_, stream) in streams.drain() {
                if let Ok(mut ended) = stream.ended.lock() {
                    *ended = Some(if close { QUITTING } else { TURNED_OFF });
                }
                stream.stop.store(true, Ordering::SeqCst);
            }
        }
        if let Some(stream) = self
            .surface_stream
            .lock()
            .ok()
            .and_then(|mut stream| stream.take())
        {
            stream.stop.store(true, Ordering::SeqCst);
        }
        let running = self.inner.lock().ok().and_then(|mut inner| {
            inner.epoch += 1;
            inner.closed |= close;
            inner.error = None;
            inner.running.take()
        });
        if let Some(running) = running {
            stop_process(running);
        }
    }

    pub fn shutdown(&self) {
        self.stop(true);
    }

    /// Drops a host that refused a connection, so the next request restarts
    /// it. Another thread may have replaced it meanwhile; that one is kept.
    fn forget(&self, connection: &Connection) {
        let stale = self.inner.lock().ok().and_then(|mut inner| {
            let same = inner
                .running
                .as_ref()
                .is_some_and(|running| running.token == connection.token);
            same.then(|| inner.running.take()).flatten()
        });
        if let Some(running) = stale {
            stop_process(running);
        }
    }

    fn request(
        &self,
        launch: &dyn Fn() -> Result<Launch, String>,
        method: &str,
        params: Value,
    ) -> Result<Value, String> {
        let connection = self.connection(launch)?;
        let call = |connection: &Connection, params: Value| {
            remote::rpc(
                &connection.endpoint,
                &connection.token,
                Some(&connection.environment_id),
                method,
                params,
            )
        };
        match call(&connection, params.clone()) {
            // A refused connection never reached the host, so retrying on a
            // restarted one cannot apply a command twice.
            Err(error) if error.starts_with("Machine is unreachable") => {
                self.forget(&connection);
                call(&self.connection(launch)?, params).map_err(local_error)
            }
            result => result.map_err(local_error),
        }
    }

    fn register_stream(
        &self,
        stream_id: &str,
        owner: &str,
    ) -> Result<(u64, Arc<AtomicBool>, StreamEnd), String> {
        let stop = Arc::new(AtomicBool::new(false));
        let ended: StreamEnd = Arc::new(Mutex::new(None));
        let generation = self.stream_generation.fetch_add(1, Ordering::SeqCst) + 1;
        let mut streams = self
            .streams
            .lock()
            .map_err(|_| "Event streams are unavailable")?;
        if let Some(old) = streams.insert(
            stream_id.to_string(),
            EventStream {
                generation,
                stop: stop.clone(),
                ended: ended.clone(),
                owner: owner.to_string(),
            },
        ) {
            old.stop.store(true, Ordering::SeqCst);
        }
        Ok((generation, stop, ended))
    }

    /// Whether this reader still owns `stream_id`; removes it when it does.
    fn finish_stream(&self, stream_id: &str, generation: u64) -> bool {
        let Ok(mut streams) = self.streams.lock() else {
            return false;
        };
        if streams.get(stream_id).map(|s| s.generation) != Some(generation) {
            return false;
        }
        streams.remove(stream_id);
        true
    }

    fn close_stream(&self, stream_id: &str) {
        if let Some(stream) = self
            .streams
            .lock()
            .ok()
            .and_then(|mut s| s.remove(stream_id))
        {
            stream.stop.store(true, Ordering::SeqCst);
        }
    }

    fn close_window_streams(&self, label: &str) {
        if let Ok(mut streams) = self.streams.lock() {
            streams.retain(|_, stream| {
                let owned = stream.owner == label;
                if owned {
                    stream.stop.store(true, Ordering::SeqCst);
                }
                !owned
            });
        }
    }

    /// One host event reader for every surface, owned by no webview. A short
    /// interruption reconnects while this is still the same host process.
    fn ensure_surface_stream(&self, app: &AppHandle) {
        let Ok(Some(connection)) = self.current() else {
            return;
        };
        let generation = self.stream_generation.fetch_add(1, Ordering::SeqCst) + 1;
        let stop = Arc::new(AtomicBool::new(false));
        {
            let Ok(mut current) = self.surface_stream.lock() else {
                return;
            };
            if current.is_some() {
                return;
            }
            *current = Some(SurfaceStream {
                generation,
                stop: stop.clone(),
            });
        }
        let app = app.clone();
        std::thread::spawn(move || {
            while !stop.load(Ordering::SeqCst) {
                let Ok(url) = remote::events_url(
                    &connection.endpoint,
                    &connection.environment_id,
                    None,
                    None,
                ) else {
                    break;
                };
                match remote::open_events(&url, &connection.token) {
                    Ok(response) => {
                        let _ = remote::pump_events(
                            response.into_reader(),
                            &stop,
                            remote::EVENTS_IDLE_LIMIT,
                            |event, data| surface_event(&app, event, data),
                        );
                    }
                    Err(_) => std::thread::sleep(Duration::from_millis(250)),
                }
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                let same_host = app
                    .try_state::<LocalEngine>()
                    .and_then(|state| state.current().ok().flatten())
                    .is_some_and(|current| current.token == connection.token);
                if !same_host {
                    break;
                }
                std::thread::sleep(Duration::from_millis(250));
            }
            let superseded = app
                .try_state::<LocalEngine>()
                .and_then(|state| {
                    state.surface_stream.lock().ok().map(|mut current| {
                        let generation_now = current.as_ref().map(|stream| stream.generation);
                        if generation_now == Some(generation) {
                            *current = None;
                        }
                        generation_now.is_some_and(|current| current != generation)
                    })
                })
                .unwrap_or(false);
            if !superseded {
                crate::control::local_engine_stopped(&app);
            }
        });
    }
}

fn surface_event(app: &AppHandle, event: &str, data: &str) {
    let value = serde_json::from_str::<Value>(data).unwrap_or(Value::Null);
    let session_id = value
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::to_string);
    if matches!(event, "session" | "deleted" | "ready" | "resync") {
        if let Some(session_id) = session_id.as_deref() {
            let running = if event == "deleted" {
                Some(false)
            } else {
                value
                    .pointer("/sync/value/status")
                    .and_then(Value::as_str)
                    .map(|status| status == "running")
            };
            crate::control::local_engine_event(app, session_id, running);
        }
        crate::web_access::local_engine_event(app, session_id.as_deref());
        crate::phone_link::local_engine_event(app);
    }
}

fn base_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join(DATA_DIR))
        .map_err(|_| "No app data folder".into())
}

fn enabled(app: &AppHandle) -> bool {
    app.path()
        .app_data_dir()
        .ok()
        .and_then(|dir| std::fs::read_to_string(dir.join(SETTINGS_FILE)).ok())
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|value| value.get("enabled").and_then(Value::as_bool))
        .unwrap_or(false)
}

/// Whether native surfaces can answer without creating a webview or a host.
pub(crate) fn running(app: &AppHandle) -> bool {
    enabled(app)
        && app
            .try_state::<LocalEngine>()
            .is_some_and(|state| state.current().ok().flatten().is_some())
}

pub(crate) fn mark_surface_session(app: &AppHandle, session_id: &str) {
    if session_id.is_empty() {
        return;
    }
    if let Some(state) = app.try_state::<LocalEngine>() {
        if let Ok(mut sessions) = state.surface_sessions.lock() {
            sessions.insert(session_id.to_string());
        }
    }
}

pub(crate) fn is_surface_session(app: &AppHandle, session_id: &str) -> bool {
    app.try_state::<LocalEngine>()
        .and_then(|state| {
            state
                .surface_sessions
                .lock()
                .ok()
                .map(|sessions| sessions.contains(session_id))
        })
        .unwrap_or(false)
}

pub(crate) fn has_surface_sessions(app: &AppHandle) -> bool {
    app.try_state::<LocalEngine>()
        .and_then(|state| {
            state
                .surface_sessions
                .lock()
                .ok()
                .map(|sessions| !sessions.is_empty())
        })
        .unwrap_or(false)
}

pub(crate) fn surface_session_ids(app: &AppHandle) -> HashSet<String> {
    app.try_state::<LocalEngine>()
        .and_then(|state| state.surface_sessions.lock().ok().map(|ids| ids.clone()))
        .unwrap_or_default()
}

/// An internal call from a native surface. Unlike the renderer command this
/// never starts a stopped host just because a browser or phone polled it.
pub(crate) fn surface_request(
    app: &AppHandle,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    if !running(app) {
        return Err("The local engine is not running.".into());
    }
    let state = app.state::<LocalEngine>();
    let turn = if method == "commands.dispatch"
        && matches!(
            params.get("type").and_then(Value::as_str),
            Some("send" | "compact" | "editLastUserMessage")
        ) {
        params
            .get("sessionId")
            .and_then(Value::as_str)
            .and_then(|session_id| {
                let cwd = params
                    .get("cwd")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .or_else(|| {
                        crate::web_access::local_session_snapshot(app, session_id)
                            .ok()
                            .and_then(|snapshot| {
                                snapshot
                                    .pointer("/session/cwd")
                                    .and_then(Value::as_str)
                                    .map(str::to_string)
                            })
                    })?;
                crate::control::local_engine_turn_started(
                    app,
                    session_id,
                    &cwd,
                    params.get("appAccess").and_then(Value::as_bool) == Some(true),
                );
                Some(session_id.to_string())
            })
    } else {
        None
    };
    if method == "commands.dispatch" {
        let _ = write_shared_mcp(app);
    }
    let result = state.request(&|| launch(app), method, params);
    if result.is_ok() {
        state.ensure_surface_stream(app);
    } else if let Some(session_id) = turn {
        crate::control::local_engine_turn_finished(app, &session_id);
    }
    result
}

pub(crate) fn free_chat_dir(app: &AppHandle) -> Result<String, String> {
    let dir = base_dir(app)?.join("free-chat");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.to_string_lossy().into_owned())
}

fn parse_node_major(version: &str) -> Option<u32> {
    version
        .trim()
        .strip_prefix('v')?
        .split('.')
        .next()?
        .parse()
        .ok()
}

fn node_binary() -> Result<PathBuf, String> {
    const MISSING: &str =
        "The local engine needs Node.js 24 or newer. Install it, then turn the local engine on again.";
    let node = crate::harness::resolve_gui_binary("node").ok_or(MISSING)?;
    let output = Command::new(&node)
        .arg("--version")
        .stdin(Stdio::null())
        .output()
        .map_err(|_| MISSING)?;
    let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
    match parse_node_major(&version) {
        Some(major) if major >= MIN_NODE_MAJOR => Ok(node),
        Some(_) => Err(format!(
            "The local engine needs Node.js 24 or newer; {} has {version}.",
            node.display()
        )),
        None => Err(MISSING.into()),
    }
}

/// The host code built into this app; a debug build without it uses the
/// checkout's `npm run host:build` output.
fn host_bundle() -> Result<std::borrow::Cow<'static, [u8]>, String> {
    if !crate::remote_ssh::HOST_BUNDLE.is_empty() {
        return Ok(crate::remote_ssh::HOST_BUNDLE.into());
    }
    if cfg!(debug_assertions) {
        let built = Path::new(env!("CARGO_MANIFEST_DIR")).join("../build/host/irgat-host.mjs");
        if let Ok(bytes) = std::fs::read(built) {
            if !bytes.is_empty() {
                return Ok(bytes.into());
            }
        }
    }
    Err("This Irgatos build does not include the host. Rebuild the app with `npm run host:build` first.".into())
}

fn write_if_changed(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if std::fs::read(path).ok().as_deref() == Some(bytes) {
        return Ok(());
    }
    crate::state_file::write_atomic(path, bytes)
}

fn private_dir(path: &Path) -> Result<(), String> {
    std::fs::create_dir_all(path).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The servers the user shares with every agent (Settings > MCP), where the
/// engine's providers read them. Rewritten before each command, so a server
/// shared after the engine started reaches the next chat.
fn write_shared_mcp(app: &AppHandle) -> Result<PathBuf, String> {
    let path = base_dir(app)?.join("shared-mcp.json");
    let specs = serde_json::to_vec(&crate::shared_mcp::specs(app)).map_err(|e| e.to_string())?;
    write_if_changed(&path, &specs)?;
    Ok(path)
}

fn launch(app: &AppHandle) -> Result<Launch, String> {
    let base = base_dir(app)?;
    let runtime = base.join("runtime");
    private_dir(&base)?;
    private_dir(&runtime)?;
    let entry = runtime.join("host.mjs");
    write_if_changed(&entry, &host_bundle()?)?;
    write_if_changed(
        &runtime.join("provider-guard.mjs"),
        crate::remote_ssh::PROVIDER_GUARD,
    )?;
    let program = node_binary()?;
    let mut env = vec![("PATH".to_string(), crate::harness::gui_search_path())];
    if let Some((endpoint, token)) = crate::control::local_engine_grant(app) {
        env.push(("IRGAT_HOST_CONTROL_ENDPOINT".into(), endpoint.clone()));
        env.push(("IRGAT_HOST_CONTROL_TOKEN".into(), token.clone()));
        env.push(("IRGAT_HOST_APP_ENDPOINT".into(), endpoint));
        env.push(("IRGAT_HOST_APP_TOKEN".into(), token));
    }
    if let Ok(file) = write_shared_mcp(app) {
        env.push((
            "IRGAT_HOST_SHARED_MCP_FILE".into(),
            file.to_string_lossy().into_owned(),
        ));
    }
    if let Some(hooks) = crate::commit_guard::hooks_dir(app) {
        env.push((
            "IRGAT_HOST_COMMIT_GUARD_HOOKS".into(),
            hooks.to_string_lossy().into_owned(),
        ));
    }
    Ok(Launch {
        program,
        args: vec![
            entry.into_os_string(),
            "serve".into(),
            "--data-dir".into(),
            base.join("host").into_os_string(),
            "--port".into(),
            "0".into(),
            "--local-token-stdin".into(),
        ],
        env,
        log: Some(base.join("host.log")),
    })
}

/// Starts the host at launch when the user turned the local engine on.
pub fn init(app: &AppHandle) {
    if !enabled(app) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let state = app.state::<LocalEngine>();
        match state.connection(&|| launch(&app)) {
            Ok(_) => state.ensure_surface_stream(&app),
            Err(error) => eprintln!("local engine: {error}"),
        }
    });
}

/// Stops the streams a closed window opened. The host and its turns keep
/// running, so a window opened later reconnects to them.
pub fn window_closed(app: &AppHandle, label: &str) {
    if let Some(state) = app.try_state::<LocalEngine>() {
        state.close_window_streams(label);
    }
}

#[tauri::command]
pub fn local_engine_status(app: AppHandle, state: State<'_, LocalEngine>) -> Status {
    state.status(enabled(&app))
}

#[tauri::command(async)]
pub fn local_engine_set_enabled(
    app: AppHandle,
    state: State<'_, LocalEngine>,
    enabled: bool,
) -> Result<Status, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "No app data folder")?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    crate::state_file::write_json_atomic(
        &dir.join(SETTINGS_FILE),
        &json!({ "enabled": enabled }),
        true,
    )?;
    if enabled {
        // A failure is reported in the status rather than as an error.
        let _ = state.connection(&|| launch(&app));
    } else {
        state.stop(false);
        crate::control::local_engine_stopped(&app);
    }
    Ok(state.status(enabled))
}

fn local_method(method: &str) -> bool {
    // The token is this process's, not a paired device's.
    method != "devices.revokeSelf" && remote::supported_remote_method(method)
}

fn require_enabled(app: &AppHandle) -> Result<(), String> {
    if enabled(app) {
        Ok(())
    } else {
        Err("The local engine is off. Turn it on in Settings > Connections.".into())
    }
}

#[tauri::command(async)]
pub fn local_engine_request(
    app: AppHandle,
    state: State<'_, LocalEngine>,
    method: String,
    params: Value,
) -> Result<Value, String> {
    require_enabled(&app)?;
    if !local_method(&method) {
        return Err("Unsupported local engine request".into());
    }
    // Renderer requests still start an enabled host on demand; native surface
    // requests deliberately do not. Both share turn authorization and SSE.
    state.connection(&|| launch(&app))?;
    surface_request(&app, &method, params)
}

fn valid_stream_id(stream_id: &str) -> bool {
    !stream_id.is_empty()
        && stream_id.len() <= 64
        && stream_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Opens the host's live session events for `streamId`. Frames arrive as
/// `irgat:local-engine-events` with that ID; an `end` frame follows only a
/// stream that stopped on its own, and the renderer then reopens it.
#[tauri::command(async)]
pub fn local_engine_events_open(
    app: AppHandle,
    window: tauri::Window,
    state: State<'_, LocalEngine>,
    stream_id: String,
    session_id: Option<String>,
    after_rev: Option<u64>,
) -> Result<(), String> {
    if !valid_stream_id(&stream_id) {
        return Err("Invalid event stream ID".into());
    }
    require_enabled(&app)?;
    let connection = state.connection(&|| launch(&app))?;
    let url = remote::events_url(
        &connection.endpoint,
        &connection.environment_id,
        session_id.as_deref(),
        after_rev,
    )?;
    let reader = match remote::open_events(&url, &connection.token) {
        Ok(response) => response.into_reader(),
        Err(error) => {
            if error.starts_with("Machine is unreachable") {
                state.forget(&connection);
            }
            return Err(local_error(error));
        }
    };
    let owner = window.label().to_string();
    if !app.webview_windows().contains_key(&owner) {
        return Err("The window that opened this stream has closed".into());
    }
    let (generation, stop, ended) = state.register_stream(&stream_id, &owner)?;
    std::thread::spawn(move || {
        let target = EventTarget::webview_window(owner);
        let result =
            remote::pump_events(reader, &stop, remote::EVENTS_IDLE_LIMIT, |event, data| {
                let _ = app.emit_to(
                    target.clone(),
                    EVENTS,
                    StreamMessage {
                        stream_id: &stream_id,
                        event,
                        data: Some(data),
                        error: None,
                    },
                );
            });
        let state = app.state::<LocalEngine>();
        let owned = state.finish_stream(&stream_id, generation);
        let error = match ended.lock().ok().and_then(|mut ended| ended.take()) {
            Some(reason) => Some(reason.to_string()),
            None if !owned || stop.load(Ordering::SeqCst) => return,
            None => result.err().map(local_error),
        };
        let _ = app.emit_to(
            target,
            EVENTS,
            StreamMessage {
                stream_id: &stream_id,
                event: "end",
                data: None,
                error: error.as_deref(),
            },
        );
    });
    Ok(())
}

/// Stops a stream; its reader exits within one short read timeout and sends
/// no `end` frame.
#[tauri::command]
pub fn local_engine_events_close(state: State<'_, LocalEngine>, stream_id: String) {
    state.close_stream(&stream_id);
}

#[cfg(all(test, unix))]
pub(crate) mod surface_test_support {
    use super::*;
    use std::io::Read;
    use std::net::{TcpListener, TcpStream};

    pub(crate) static LISTENING: Mutex<()> = Mutex::new(());

    pub(crate) struct FakeSurfaceHost {
        pub(crate) port: u16,
        state: Arc<Mutex<FakeState>>,
        stop: Arc<AtomicBool>,
        listener: Option<std::thread::JoinHandle<()>>,
    }

    struct FakeState {
        sessions: HashMap<String, Value>,
        revision: u64,
        last_session: String,
        queue_steer: bool,
    }

    fn snapshot() -> Value {
        json!({
            "projectId":"p1","revision":4,"runId":"run-1","status":"running","updatedAt":50,
            "session":{
                "id":"s1","cwd":"/repo","harness":"claude","model":"claude:test","modelSettings":{"effort":"low"},
                "runtimeMode":"supervised","title":"Fix the bug","busy":true,
                "blocks":[
                    {"id":"u1","role":"user","text":"Fix it","startedAt":10},
                    {"id":"a1","role":"tool","text":"Run tests","startedAt":11,"tool":{"title":"Run tests","kind":"shell","status":"pending","detail":"npm test"},"approval":{"requestId":7,"askedAt":12}},
                ],
                "pendingQuestion":{"requestId":8,"questions":[{"id":"q","prompt":"Continue?","multiSelect":false,"options":[{"id":"yes","label":"Yes"}]}]},
            },
        })
    }

    impl FakeSurfaceHost {
        pub(crate) fn start() -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            listener.set_nonblocking(true).unwrap();
            let state = Arc::new(Mutex::new(FakeState {
                sessions: HashMap::from([("s1".to_string(), snapshot())]),
                revision: 0,
                last_session: "s1".into(),
                queue_steer: false,
            }));
            let stop = Arc::new(AtomicBool::new(false));
            let thread_state = state.clone();
            let thread_stop = stop.clone();
            let handle = std::thread::spawn(move || {
                while !thread_stop.load(Ordering::SeqCst) {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            let state = thread_state.clone();
                            let stop = thread_stop.clone();
                            std::thread::spawn(move || serve(stream, state, stop));
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(10));
                        }
                        Err(_) => break,
                    }
                }
            });
            Self {
                port,
                state,
                stop,
                listener: Some(handle),
            }
        }

        pub(crate) fn queue_steer(&self) {
            self.state.lock().unwrap().queue_steer = true;
        }

        pub(crate) fn session(&self, id: &str) -> Value {
            self.state.lock().unwrap().sessions[id].clone()
        }

        pub(crate) fn call(&self, method: &str, params: Value) -> Result<Value, String> {
            remote::rpc(
                &format!("http://127.0.0.1:{}", self.port),
                "test-token",
                Some("env-test"),
                method,
                params,
            )
        }
    }

    impl Drop for FakeSurfaceHost {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            let _ = TcpStream::connect(("127.0.0.1", self.port));
            if let Some(listener) = self.listener.take() {
                let _ = listener.join();
            }
        }
    }

    fn response(mut stream: TcpStream, status: u16, value: Value) {
        let body = value.to_string();
        let _ = write!(
            stream,
            "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
    }

    fn serve(mut stream: TcpStream, state: Arc<Mutex<FakeState>>, stop: Arc<AtomicBool>) {
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut first = String::new();
        if reader.read_line(&mut first).unwrap_or(0) == 0 {
            return;
        }
        let mut length = 0;
        loop {
            let mut line = String::new();
            if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                break;
            }
            if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                length = value.trim().parse().unwrap_or(0);
            }
        }
        if first.starts_with("GET /events") {
            let _ = write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n: connected\n\n"
            );
            let mut sent = u64::MAX;
            while !stop.load(Ordering::SeqCst) {
                let (revision, session) = {
                    let state = state.lock().unwrap();
                    (state.revision, state.last_session.clone())
                };
                let frame = if sent != revision {
                    sent = revision;
                    format!("event: session\ndata: {{\"sessionId\":\"{session}\"}}\n\n")
                } else {
                    ": keepalive\n\n".into()
                };
                if stream
                    .write_all(frame.as_bytes())
                    .and_then(|()| stream.flush())
                    .is_err()
                {
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            return;
        }
        let mut body = vec![0; length];
        if reader.read_exact(&mut body).is_err() {
            return;
        }
        let request: Value = serde_json::from_slice(&body).unwrap();
        let method = request["method"].as_str().unwrap();
        let params = request["params"].clone();
        let result = rpc(&state, method, params);
        match result {
            Ok(result) => response(stream, 200, json!({"result":result})),
            Err(error) => response(stream, 400, json!({"error":error})),
        }
    }

    fn rpc(state: &Arc<Mutex<FakeState>>, method: &str, params: Value) -> Result<Value, String> {
        if method == "projects.list" {
            return Ok(json!([{"id":"p1","cwd":"/repo","name":"Repo"}]));
        }
        if method == "models.list" {
            return Ok(json!({"models":{
                "claude":[{"id":"claude:test","name":"Test Claude","settings":[{"id":"effort","kind":"select","value":"low","options":[{"value":"low"},{"value":"high"}]}]}],
                "antigravity":[{"id":"antigravity:test","name":"Test Antigravity"}],
                "vibe":[{"id":"vibe:test","name":"Test Vibe"}],
            },"errors":{}}));
        }
        if method == "git.worktrees" {
            return Ok(json!([{"path":"/repo-copy","branch":"feature","isMain":false}]));
        }
        if method == "git.worktreeRemove" {
            return Ok(json!({"removed":true}));
        }
        let mut state = state.lock().unwrap();
        match method {
            "sessions.list" => {
                let project = params["projectId"].as_str().unwrap_or_default();
                Ok(json!(state
                    .sessions
                    .values()
                    .filter(|session| session["projectId"] == project)
                    .map(|session| json!({"id":session["session"]["id"]}))
                    .collect::<Vec<_>>()))
            }
            "sessions.sync" => state
                .sessions
                .get(params["sessionId"].as_str().unwrap_or_default())
                .cloned()
                .map(|value| json!({"kind":"snapshot","value":value}))
                .ok_or_else(|| "Unknown session".into()),
            "sessions.update" => {
                let session = state
                    .sessions
                    .get_mut(params["sessionId"].as_str().unwrap_or_default())
                    .ok_or("Unknown session")?;
                if let Some(title) = params.get("title") {
                    session["session"]["title"] = title.clone();
                }
                let updated = session.clone();
                state.revision += 1;
                Ok(updated)
            }
            "sessions.delete" => {
                let id = params["sessionId"].as_str().unwrap_or_default();
                state.sessions.remove(id).ok_or("Unknown session")?;
                state.revision += 1;
                state.last_session = id.into();
                Ok(json!({"deleted":true}))
            }
            "commands.dispatch" => {
                let kind = params["type"].as_str().unwrap_or_default();
                let id = if kind == "create" {
                    "created-1".to_string()
                } else {
                    params["sessionId"].as_str().unwrap_or_default().to_string()
                };
                if kind == "create" {
                    let mut created = snapshot();
                    created["session"] = json!({
                        "id":id,"cwd":"/repo","harness":params["harness"],"model":params["model"],
                        "modelSettings":{},"runtimeMode":params["runtimeMode"],"title":"New remote session","blocks":[],
                    });
                    created["status"] = json!("idle");
                    created["runId"] = Value::Null;
                    state.sessions.insert(id.clone(), created);
                }
                let queue_steer = state.queue_steer;
                let session = state.sessions.get_mut(&id).ok_or("Unknown session")?;
                match kind {
                    "steer" if queue_steer => {}
                    "send" | "steer" => {
                        let command_id = params["commandId"].clone();
                        session["session"]["blocks"].as_array_mut().unwrap().push(json!({"id":command_id,"role":"user","text":params["text"],"startedAt":60}));
                        session["status"] = json!("running");
                        session["runId"] = json!("run-1");
                        session["session"]["busy"] = json!(true);
                    }
                    "approve" => {
                        for block in session["session"]["blocks"].as_array_mut().unwrap() {
                            if block.pointer("/approval/requestId") == params.get("requestId") {
                                block["approval"]["decided"] = params["decision"].clone();
                            }
                        }
                    }
                    "answer" => session["session"]["pendingQuestion"] = Value::Null,
                    "cancel" => {
                        session["status"] = json!("idle");
                        session["runId"] = Value::Null;
                        session["session"]["busy"] = json!(false);
                    }
                    "configure" => {
                        session["session"]["model"] = params["model"].clone();
                        session["session"]["modelSettings"] = params["modelSettings"].clone();
                        session["session"]["runtimeMode"] = params["runtimeMode"].clone();
                    }
                    _ => {}
                }
                session["revision"] = json!(session["revision"].as_u64().unwrap_or_default() + 1);
                let revision = session["revision"].clone();
                state.revision += 1;
                state.last_session = id.clone();
                Ok(json!({"commandId":params["commandId"],"sessionId":id,"revision":revision}))
            }
            _ => Err(format!("unexpected {method}")),
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::io::Read;
    use std::net::TcpListener;

    /// A stand-in host: takes its token on stdin, announces a port, records
    /// what it saw and stops when its stdin closes.
    const FAKE_HOST: &str = r#"read token
printf '%s' "$token" > "$DIR/token"
printf 'IRGAT_HOST_READY {"port":%s,"environmentId":"env-test","pid":%s}\n' "$PORT" "$$"
if [ -n "$CRASH" ]; then exit 7; fi
cat > /dev/null
: > "$DIR/stopped"
"#;

    fn fake(dir: &Path, port: u16, script: &str, crash: bool) -> Launch {
        let mut env = vec![
            ("DIR".to_string(), dir.to_string_lossy().into_owned()),
            ("PORT".to_string(), port.to_string()),
        ];
        if crash {
            env.push(("CRASH".into(), "1".into()));
        }
        Launch {
            program: "/bin/sh".into(),
            args: vec!["-c".into(), script.into()],
            env,
            log: Some(dir.join("host.log")),
        }
    }

    fn wait_for(mut check: impl FnMut() -> bool) -> bool {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if check() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        false
    }

    #[test]
    fn tokens_are_fresh_host_credentials() {
        let a = new_token().unwrap();
        let b = new_token().unwrap();
        assert_eq!(a.len(), 43);
        assert!(a
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
        assert_ne!(a, b);
    }

    #[test]
    fn starts_once_reports_the_port_and_never_the_token() {
        let dir = tempfile::tempdir().unwrap();
        let engine = LocalEngine::default();
        let launch = || Ok(fake(dir.path(), 4242, FAKE_HOST, false));
        assert_eq!(engine.status(true).state, "stopped");
        let first = engine.connection(&launch).unwrap();
        let again = engine.connection(&launch).unwrap();
        assert_eq!(first.token, again.token, "a running host is reused");
        assert_eq!(first.endpoint, "http://127.0.0.1:4242");
        let status = engine.status(true);
        assert_eq!(status.state, "running");
        assert_eq!(status.port, Some(4242));
        assert_eq!(status.environment_id.as_deref(), Some("env-test"));
        // The host got the token on stdin, and it is nowhere the renderer sees.
        let seen = std::fs::read_to_string(dir.path().join("token")).unwrap();
        assert_eq!(seen, first.token);
        let serialized = serde_json::to_string(&status).unwrap();
        assert!(!serialized.contains(&first.token));
        assert!(!serialized.to_lowercase().contains("token"));
        engine.shutdown();
    }

    #[test]
    fn shutdown_closes_stdin_so_the_host_stops_cleanly_and_stays_stopped() {
        let dir = tempfile::tempdir().unwrap();
        let engine = LocalEngine::default();
        let launch = || Ok(fake(dir.path(), 4243, FAKE_HOST, false));
        engine.connection(&launch).unwrap();
        let pid = engine.status(true).pid.unwrap();
        engine.shutdown();
        assert!(
            dir.path().join("stopped").exists(),
            "the host saw end of file"
        );
        // SAFETY: probing a PID with signal 0 sends nothing.
        assert!(wait_for(|| unsafe { libc::kill(pid as i32, 0) } != 0));
        assert_eq!(engine.status(true).state, "stopped");
        assert!(
            engine.connection(&launch).is_err(),
            "nothing restarts during exit"
        );
    }

    #[test]
    fn a_restart_gets_a_new_process_and_a_new_token() {
        let dir = tempfile::tempdir().unwrap();
        let engine = LocalEngine::default();
        let launch = || Ok(fake(dir.path(), 4244, FAKE_HOST, false));
        let first = engine.connection(&launch).unwrap();
        let first_pid = engine.status(true).pid;
        engine.stop(false);
        let second = engine.connection(&launch).unwrap();
        assert_ne!(first.token, second.token);
        assert_ne!(first_pid, engine.status(true).pid);
        engine.shutdown();
    }

    #[test]
    fn a_crashed_host_is_reported_and_restarted_on_the_next_request() {
        let dir = tempfile::tempdir().unwrap();
        let engine = LocalEngine::default();
        engine
            .connection(&|| Ok(fake(dir.path(), 4245, FAKE_HOST, true)))
            .unwrap();
        assert!(wait_for(|| engine.status(true).state == "failed"));
        assert!(engine
            .status(true)
            .error
            .unwrap()
            .contains("stopped unexpectedly"));
        assert!(
            engine.status(false).error.is_none(),
            "an engine turned off shows no error"
        );
        engine
            .connection(&|| Ok(fake(dir.path(), 4246, FAKE_HOST, false)))
            .unwrap();
        assert_eq!(engine.status(true).port, Some(4246));
        engine.shutdown();
    }

    #[test]
    fn a_host_that_never_becomes_ready_reports_its_error() {
        let dir = tempfile::tempdir().unwrap();
        let engine = LocalEngine::default();
        let error = engine
            .connection(&|| {
                Ok(fake(
                    dir.path(),
                    1,
                    "echo 'Node is too old' >&2; exit 3",
                    false,
                ))
            })
            .err()
            .unwrap();
        assert!(error.contains("did not start"), "{error}");
        assert!(error.contains("Node is too old"), "{error}");
        assert_eq!(engine.status(true).state, "failed");
        let launch_error = engine.connection(&|| Err("No Node".into())).err().unwrap();
        assert_eq!(launch_error, "No Node");
    }

    #[test]
    fn requests_carry_the_host_token_and_restart_a_refusing_host() {
        let dir = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut authorization = String::new();
            let mut length = 0usize;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let lower = line.to_ascii_lowercase();
                if let Some(value) = lower.strip_prefix("authorization:") {
                    authorization = line[line.len() - value.len()..].trim().to_string();
                }
                if let Some(value) = lower.strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
                if line == "\r\n" {
                    break;
                }
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            let reply = r#"{"result":{"ok":true}}"#;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                reply.len()
            )
            .unwrap();
            (authorization, String::from_utf8(body).unwrap())
        });
        let engine = LocalEngine::default();
        let result = engine
            .request(
                &|| Ok(fake(dir.path(), port, FAKE_HOST, false)),
                "environment.describe",
                json!({}),
            )
            .unwrap();
        assert_eq!(result, json!({"ok": true}));
        let (authorization, body) = server.join().unwrap();
        let token = std::fs::read_to_string(dir.path().join("token")).unwrap();
        assert_eq!(authorization, format!("Bearer {token}"));
        let body: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(body["environmentId"], "env-test");
        assert_eq!(body["method"], "environment.describe");
        engine.shutdown();

        // Nothing listens on this port: the host is dropped and started again.
        let closed = TcpListener::bind("127.0.0.1:0").unwrap();
        let dead = closed.local_addr().unwrap().port();
        drop(closed);
        let engine = LocalEngine::default();
        let starts = std::sync::atomic::AtomicUsize::new(0);
        let error = engine
            .request(
                &|| {
                    starts.fetch_add(1, Ordering::SeqCst);
                    Ok(fake(dir.path(), dead, FAKE_HOST, false))
                },
                "environment.describe",
                json!({}),
            )
            .err()
            .unwrap();
        assert_eq!(starts.load(Ordering::SeqCst), 2);
        assert!(error.contains("local engine is not responding"), "{error}");
        engine.shutdown();
    }

    /// The real bundled host, when this checkout has built it and Node 24+
    /// is installed: ephemeral port, stdin token, clean stop.
    #[test]
    fn runs_the_bundled_host_on_an_ephemeral_port() {
        let entry = Path::new(env!("CARGO_MANIFEST_DIR")).join("../build/host/irgat-host.mjs");
        let Ok(node) = node_binary() else { return };
        if !entry.is_file() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("host");
        let engine = LocalEngine::default();
        let launch = || {
            Ok(Launch {
                program: node.clone(),
                args: vec![
                    entry.clone().into_os_string(),
                    "serve".into(),
                    "--data-dir".into(),
                    data.clone().into_os_string(),
                    "--port".into(),
                    "0".into(),
                    "--local-token-stdin".into(),
                ],
                env: vec![("PATH".into(), std::env::var("PATH").unwrap_or_default())],
                log: None,
            })
        };
        let described = engine
            .request(&launch, "environment.describe", json!({}))
            .unwrap();
        let status = engine.status(true);
        assert_eq!(
            described["environmentId"].as_str(),
            status.environment_id.as_deref()
        );
        assert_ne!(status.port, Some(3774));
        let token = engine.current().unwrap().unwrap().token;
        let db = std::fs::read(data.join("host.db")).unwrap();
        assert!(!db.windows(token.len()).any(|w| w == token.as_bytes()));
        engine.shutdown();
        assert!(wait_for(|| !data.join("running.json").exists()));
    }

    #[test]
    fn streams_belong_to_their_window_and_a_replacement_wins() {
        let engine = LocalEngine::default();
        let (first, first_stop, _) = engine.register_stream("s1", "main").unwrap();
        let (second, _, second_ended) = engine.register_stream("s1", "main").unwrap();
        assert!(
            first_stop.load(Ordering::SeqCst),
            "the replaced reader stops"
        );
        assert!(
            !engine.finish_stream("s1", first),
            "an old reader cannot remove the new one"
        );
        let (_, other_stop, other_ended) = engine.register_stream("s2", "other").unwrap();
        engine.close_window_streams("main");
        assert!(!engine.finish_stream("s1", second));
        assert!(!other_stop.load(Ordering::SeqCst));
        engine.close_stream("s2");
        assert!(other_stop.load(Ordering::SeqCst));
        // A closing window or chat ends its stream silently.
        assert!(second_ended.lock().unwrap().is_none());
        assert!(other_ended.lock().unwrap().is_none());
        // Turning the engine off tells each open stream's chat why.
        let (_, stop, ended) = engine.register_stream("s3", "main").unwrap();
        engine.stop(false);
        assert!(stop.load(Ordering::SeqCst));
        assert_eq!(*ended.lock().unwrap(), Some(TURNED_OFF));
        let (_, _, ended) = engine.register_stream("s4", "main").unwrap();
        engine.shutdown();
        assert_eq!(*ended.lock().unwrap(), Some(QUITTING));
    }

    #[test]
    fn only_host_methods_a_local_desktop_needs_are_proxied() {
        assert!(local_method("commands.dispatch"));
        assert!(local_method("sessions.sync"));
        assert!(!local_method("devices.revokeSelf"));
        assert!(!local_method("lifecycle"));
        assert!(valid_stream_id("abc-1_2"));
        assert!(!valid_stream_id("../x"));
        assert_eq!(parse_node_major("v24.21.0\n"), Some(24));
        assert_eq!(parse_node_major("22.1.0"), None);
    }
}
