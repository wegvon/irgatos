//! Remote host connections. The renderer receives machine metadata, never the
//! saved bearer credential. Workspace requests never fall back to local calls.
use crate::remote_ssh::{self, Job, JobView, SshTarget, Tunnel, Tunnels};
use crate::state_file;
use std::collections::HashMap;
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, EventTarget, Manager, State};

/// A live `GET /events` reader. A newer stream under the same ID replaces it;
/// the generation keeps the old reader from ending or removing the new one.
struct EventStream {
    generation: u64,
    stop: Arc<AtomicBool>,
    /// The window that opened it; closing the window stops the stream.
    owner: String,
}

#[derive(Default)]
pub struct RemoteConnections {
    store: Mutex<()>,
    tunnels: Tunnels,
    jobs: Mutex<HashMap<String, Arc<Job>>>,
    streams: Mutex<HashMap<String, EventStream>>,
    stream_generation: AtomicU64,
}

impl RemoteConnections {
    pub fn shutdown(&self) {
        if let Ok(jobs) = self.jobs.lock() {
            for job in jobs.values() {
                job.cancel();
            }
        }
        if let Ok(mut streams) = self.streams.lock() {
            for (_, stream) in streams.drain() {
                stream.stop.store(true, Ordering::SeqCst);
            }
        }
        self.tunnels.clear();
    }
    /// SSH tunnels with a live `ssh` process.
    pub(crate) fn active_tunnels(&self) -> usize {
        self.tunnels.active()
    }
    fn job(&self, id: &str) -> Result<Arc<Job>, String> {
        self.jobs
            .lock()
            .map_err(|_| "Connection setup is unavailable")?
            .get(id)
            .cloned()
            .ok_or_else(|| "Connection setup has expired".into())
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredMachine {
    id: String,
    name: String,
    endpoint: String,
    environment_id: String,
    token: String,
    #[serde(default)]
    ssh: Option<SshTarget>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Machine {
    id: String,
    name: String,
    endpoint: String,
    environment_id: String,
    ssh: Option<SshTarget>,
}

impl StoredMachine {
    fn public(&self) -> Machine {
        Machine {
            id: self.id.clone(),
            name: self.name.clone(),
            endpoint: self.endpoint.clone(),
            environment_id: self.environment_id.clone(),
            ssh: self.ssh.clone(),
        }
    }
}

fn endpoint(value: &str) -> Result<String, String> {
    let url = url::Url::parse(value.trim()).map_err(|_| "Enter a valid host URL")?;
    url.host_str().ok_or("Host URL has no hostname")?;
    let loopback = crate::net_guard::is_loopback_host(&url);
    if !(url.scheme() == "https" || (url.scheme() == "http" && loopback)) {
        return Err("Use HTTPS, or an HTTP loopback address forwarded through SSH".into());
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
    {
        return Err("Host URL must contain only the scheme, hostname, and port".into());
    }
    Ok(url.as_str().trim_end_matches('/').to_string())
}

/// A malformed store is kept aside as `<name>.corrupt-<millis>.bak` and the
/// last good copy restored; with none, the machines must be added again.
fn read(path: &Path) -> Result<Vec<StoredMachine>, String> {
    state_file::read_json_or_recover(path).map(|(machines, _)| machines.unwrap_or_default())
}

fn write(path: &Path, machines: &[StoredMachine]) -> Result<(), String> {
    state_file::write_json_atomic(path, &machines, false)
}

/// Hosts split large session syncs into pieces below this cap
/// (`host/sync-transfer.ts`), so it bounds memory without limiting transcripts.
const MAX_RESPONSE_BYTES: u64 = 16 * 1024 * 1024;

pub(crate) fn rpc(
    endpoint: &str,
    token: &str,
    environment_id: Option<&str>,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    rpc_timeout(endpoint, token, environment_id, method, params, RPC_TIMEOUT)
}

const RPC_TIMEOUT: Duration = Duration::from_secs(30);
const GIT_SYNC_TIMEOUT: Duration = Duration::from_secs(150);

fn rpc_timeout(
    endpoint: &str,
    token: &str,
    environment_id: Option<&str>,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<Value, String> {
    let agent = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout_connect(std::time::Duration::from_secs(5))
        .timeout(timeout)
        .build();
    let payload = json!({ "version": 1, "environmentId": environment_id, "method": method, "params": params });
    let response = agent
        .post(&format!("{endpoint}/rpc"))
        .set("Authorization", &format!("Bearer {token}"))
        .set("Content-Type", "application/json")
        .send_string(&payload.to_string());
    let response = match response {
        Ok(response) => response,
        Err(ureq::Error::Status(_, response)) => response,
        Err(ureq::Error::Transport(error)) if connection_refused(&error) => {
            return Err(
                "Machine is unreachable. Check the host and SSH tunnel, then reconnect.".into(),
            )
        }
        Err(_) => {
            return Err("The host request did not complete. Retry to confirm its result.".into())
        }
    };
    let status = response.status();
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(MAX_RESPONSE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_RESPONSE_BYTES {
        return Err("Host response is too large".into());
    }
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| "Invalid host response")?;
    if let Some(error) = value.get("error").and_then(Value::as_str) {
        return Err(format!("Host rejected request: {error}"));
    }
    if status != 200 {
        return Err(format!("Host returned HTTP {status}"));
    }
    value
        .get("result")
        .cloned()
        .ok_or_else(|| "Invalid host response".into())
}

// Only a refused connection proves the local forwarding listener is gone.
// A slow request or an interrupted response says nothing about SSH health.
fn connection_refused(error: &ureq::Transport) -> bool {
    let mut source: Option<&(dyn std::error::Error + 'static)> = Some(error);
    while let Some(error) = source {
        if error
            .downcast_ref::<std::io::Error>()
            .is_some_and(|e| e.kind() == std::io::ErrorKind::ConnectionRefused)
        {
            return true;
        }
        source = error.source();
    }
    false
}

fn store_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("remote-machines.json"))
}

#[tauri::command(async)]
pub fn remote_machines(
    app: AppHandle,
    state: State<'_, RemoteConnections>,
) -> Result<Vec<Machine>, String> {
    let _guard = state
        .store
        .lock()
        .map_err(|_| "Connection store is locked")?;
    Ok(read(&store_path(&app)?)?
        .iter()
        .map(StoredMachine::public)
        .collect())
}

#[tauri::command(async)]
pub fn remote_connect(
    app: AppHandle,
    state: State<'_, RemoteConnections>,
    name: String,
    url: String,
    token: String,
) -> Result<Machine, String> {
    let endpoint = endpoint(&url)?;
    let token = token.trim().to_string();
    if token.len() != 43
        || !token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err("Enter the device token issued by irgat-host pair".into());
    }
    let descriptor = rpc(&endpoint, &token, None, "environment.describe", json!({}))?;
    if descriptor.get("protocolVersion").and_then(Value::as_u64) != Some(1) {
        return Err("This host uses an incompatible protocol version".into());
    }
    let environment_id = descriptor
        .get("environmentId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or("Host identity is missing")?
        .to_string();
    let name = if name.trim().is_empty() {
        descriptor
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("Remote machine")
            .to_string()
    } else {
        name.trim().chars().take(100).collect()
    };
    let _guard = state
        .store
        .lock()
        .map_err(|_| "Connection store is locked")?;
    let path = store_path(&app)?;
    let mut machines = read(&path)?;
    let existing = machines.iter().find(|m| m.environment_id == environment_id);
    let id = existing
        .map(|m| m.id.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let machine = StoredMachine {
        id: id.clone(),
        name,
        endpoint,
        environment_id,
        token,
        ssh: existing.and_then(|m| m.ssh.clone()),
    };
    machines.retain(|m| m.id != id);
    machines.push(machine.clone());
    write(&path, &machines)?;
    // A machine added after Code graph was turned off must follow it too.
    crate::code_graph::sync_remote_enabled(&app);
    Ok(machine.public())
}

#[tauri::command(async)]
pub fn remote_disconnect(
    app: AppHandle,
    state: State<'_, RemoteConnections>,
    machine_id: String,
) -> Result<(), String> {
    let _guard = state
        .store
        .lock()
        .map_err(|_| "Connection store is locked")?;
    let path = store_path(&app)?;
    let mut machines = read(&path)?;
    machines.retain(|m| m.id != machine_id);
    write(&path, &machines)?;
    state.tunnels.remove(&machine_id);
    Ok(())
}

#[tauri::command(async)]
pub fn remote_rename(
    app: AppHandle,
    state: State<'_, RemoteConnections>,
    machine_id: String,
    name: String,
) -> Result<Machine, String> {
    let name: String = name.trim().chars().take(100).collect();
    if name.is_empty() {
        return Err("Enter a name for this machine".into());
    }
    let _guard = state
        .store
        .lock()
        .map_err(|_| "Connection store is locked")?;
    let path = store_path(&app)?;
    let mut machines = read(&path)?;
    let machine = machines
        .iter_mut()
        .find(|m| m.id == machine_id)
        .ok_or("Machine is no longer connected")?;
    machine.name = name;
    let public = machine.public();
    write(&path, &machines)?;
    Ok(public)
}

#[tauri::command(async)]
pub fn remote_request(
    app: AppHandle,
    state: State<'_, RemoteConnections>,
    machine_id: String,
    method: String,
    params: Value,
) -> Result<Value, String> {
    if !supported_remote_method(&method) {
        return Err("Unsupported remote operation".into());
    }
    // A sync runs a fetch and a pull or push on the host (60 s each at most).
    let timeout = if method == "projects.gitSync" {
        GIT_SYNC_TIMEOUT
    } else {
        RPC_TIMEOUT
    };
    request_timeout(&app, &state, &machine_id, &method, params, timeout)
}

/// One host request on behalf of the desktop itself, through the machine's
/// tunnel when it has one.
fn request(
    app: &AppHandle,
    state: &RemoteConnections,
    machine_id: &str,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    request_timeout(app, state, machine_id, method, params, RPC_TIMEOUT)
}

/// A host request that may run longer than usual, such as a Git clone.
pub(crate) fn request_timeout(
    app: &AppHandle,
    state: &RemoteConnections,
    machine_id: &str,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<Value, String> {
    let machine = stored_machine(app, state, machine_id)?;
    let tunnel_lease = if let Some(target) = &machine.ssh {
        Some(state.tunnels.endpoint(&machine.id, target)?)
    } else {
        None
    };
    let endpoint = tunnel_lease
        .as_ref()
        .map(|lease| lease.endpoint.as_str())
        .unwrap_or(&machine.endpoint);
    let response = rpc_timeout(
        endpoint,
        &machine.token,
        Some(&machine.environment_id),
        method,
        params,
        timeout,
    );
    if response
        .as_ref()
        .err()
        .is_some_and(|error| error.starts_with("Machine is unreachable"))
    {
        if let Some(lease) = &tunnel_lease {
            state.tunnels.invalidate(&machine.id, lease);
        }
    }
    let result = response?;
    if method == "environment.describe"
        && result.get("environmentId").and_then(Value::as_str)
            != Some(machine.environment_id.as_str())
    {
        return Err("Host identity changed. Add this machine again before continuing.".into());
    }
    Ok(result)
}

/// The SSH address a machine was added by, if any.
pub(crate) fn machine_ssh(
    app: &AppHandle,
    state: &RemoteConnections,
    machine_id: &str,
) -> Result<Option<SshTarget>, String> {
    Ok(stored_machine(app, state, machine_id)?.ssh)
}

fn stored_machine(
    app: &AppHandle,
    state: &RemoteConnections,
    machine_id: &str,
) -> Result<StoredMachine, String> {
    let _guard = state
        .store
        .lock()
        .map_err(|_| "Connection store is locked")?;
    read(&store_path(app)?)?
        .into_iter()
        .find(|m| m.id == machine_id)
        .ok_or_else(|| "Machine is no longer connected".into())
}

/// Connected machines as `(machine id, environment id, name)`, for work the
/// desktop does on each of them (code graphs).
pub(crate) fn connected_machines(app: &AppHandle) -> Vec<(String, String, String)> {
    let state = app.state::<RemoteConnections>();
    let Ok(_guard) = state.store.lock() else {
        return Vec::new();
    };
    store_path(app)
        .and_then(|path| read(&path))
        .unwrap_or_default()
        .into_iter()
        .map(|m| (m.id, m.environment_id, m.name))
        .collect()
}

/// Tauri event carrying every remote live-event stream's frames.
const EVENTS: &str = "irgat:remote-events";
/// How long a stopped reader may wait in one read before it notices.
const EVENTS_READ_TIMEOUT: Duration = Duration::from_millis(500);
/// For links too slow to answer a connection within the short timeout.
const EVENTS_SLOW_READ_TIMEOUT: Duration = Duration::from_secs(3);
/// The host sends a keepalive every 15 seconds. A socket silent for three of
/// them is treated as dead, as after a network change that sent no reset.
pub(crate) const EVENTS_IDLE_LIMIT: Duration = Duration::from_secs(45);
/// One event's frame; larger session changes come through `sessions.sync`.
const MAX_EVENT_FRAME_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StreamMessage<'a> {
    pub(crate) stream_id: &'a str,
    pub(crate) event: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) data: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) error: Option<&'a str>,
}

/// Splits server-sent events into `(event, data)` frames. Comments, such as
/// the host's keepalives, are dropped.
#[derive(Default)]
struct SseParser {
    pending: Vec<u8>,
}

impl SseParser {
    fn push(&mut self, bytes: &[u8], out: &mut Vec<(String, String)>) -> Result<(), String> {
        // JSON escapes carriage returns, so any here end a line.
        self.pending
            .extend(bytes.iter().copied().filter(|&byte| byte != b'\r'));
        let mut start = 0;
        while let Some(end) = self.pending[start..]
            .windows(2)
            .position(|pair| pair == b"\n\n")
        {
            let block = String::from_utf8_lossy(&self.pending[start..start + end]);
            start += end + 2;
            let mut event = "message".to_string();
            let mut data: Vec<&str> = Vec::new();
            for line in block.lines() {
                if let Some(value) = line.strip_prefix("event:") {
                    event = value.trim_start().to_string();
                } else if let Some(value) = line.strip_prefix("data:") {
                    data.push(value.strip_prefix(' ').unwrap_or(value));
                }
            }
            if !data.is_empty() {
                out.push((event, data.join("\n")));
            }
        }
        self.pending.drain(..start);
        if self.pending.len() > MAX_EVENT_FRAME_BYTES {
            return Err("Host sent an event that is too large".into());
        }
        Ok(())
    }
}

/// Reads frames until the host closes the stream, a read fails, nothing
/// (not even a keepalive) arrives for `idle`, or `stop` is set. Read timeouts
/// only give the loop a chance to notice `stop`.
pub(crate) fn pump_events(
    mut reader: impl Read,
    stop: &AtomicBool,
    idle: Duration,
    mut emit: impl FnMut(&str, &str),
) -> Result<(), String> {
    let mut parser = SseParser::default();
    let mut buffer = vec![0; 64 * 1024];
    let mut frames = Vec::new();
    let mut heard = std::time::Instant::now();
    while !stop.load(Ordering::SeqCst) {
        match reader.read(&mut buffer) {
            Ok(0) => return Err("The host closed the event stream".into()),
            Ok(read) => {
                heard = std::time::Instant::now();
                parser.push(&buffer[..read], &mut frames)?;
                for (event, data) in frames.drain(..) {
                    if stop.load(Ordering::SeqCst) {
                        return Ok(());
                    }
                    emit(&event, &data);
                }
            }
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::TimedOut
                        | std::io::ErrorKind::WouldBlock
                        | std::io::ErrorKind::Interrupted
                ) =>
            {
                if heard.elapsed() >= idle {
                    return Err("The host stopped responding".into());
                }
            }
            Err(_) => return Err("The event stream was interrupted".into()),
        }
    }
    Ok(())
}

pub(crate) fn events_url(
    endpoint: &str,
    environment_id: &str,
    session_id: Option<&str>,
    after_rev: Option<u64>,
) -> Result<String, String> {
    let mut url =
        url::Url::parse(&format!("{endpoint}/events")).map_err(|_| "Invalid host endpoint")?;
    {
        let mut query = url.query_pairs_mut();
        query.append_pair("environmentId", environment_id);
        if let Some(session_id) = session_id {
            query.append_pair("sessionId", session_id);
        }
        if let Some(after_rev) = after_rev {
            query.append_pair("afterRev", &after_rev.to_string());
        }
    }
    Ok(url.into())
}

pub(crate) fn open_events(url: &str, token: &str) -> Result<ureq::Response, String> {
    let mut slow = false;
    loop {
        let agent = ureq::AgentBuilder::new()
            .redirects(0)
            .timeout_connect(Duration::from_secs(5))
            .timeout_read(if slow {
                EVENTS_SLOW_READ_TIMEOUT
            } else {
                EVENTS_READ_TIMEOUT
            })
            .build();
        let response = agent
            .get(url)
            .set("Authorization", &format!("Bearer {token}"))
            .set("Accept", "text/event-stream")
            .call();
        return match response {
            Ok(response) if response.status() == 200 => Ok(response),
            Ok(response) | Err(ureq::Error::Status(_, response)) => {
                let status = response.status();
                let mut bytes = Vec::new();
                let _ = response
                    .into_reader()
                    .take(64 * 1024)
                    .read_to_end(&mut bytes);
                let error = serde_json::from_slice::<Value>(&bytes)
                    .ok()
                    .and_then(|value| {
                        value
                            .get("error")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                    });
                Err(match error {
                    Some(error) => format!("Host rejected request: {error}"),
                    None => format!("Host returned HTTP {status}"),
                })
            }
            Err(ureq::Error::Transport(error)) if connection_refused(&error) => {
                Err("Machine is unreachable. Check the host and SSH tunnel, then reconnect.".into())
            }
            Err(ureq::Error::Transport(error)) if !slow && error.kind() == ureq::ErrorKind::Io => {
                slow = true;
                continue;
            }
            Err(_) => Err("The host event stream did not open".into()),
        };
    }
}

/// Opens the host's live session events for `streamId`. Frames arrive as
/// `irgat:remote-events` with that ID; the credential stays in this process.
/// An `end` frame follows only a stream that stopped on its own.
#[tauri::command(async)]
pub fn remote_events_open(
    app: AppHandle,
    window: tauri::Window,
    state: State<'_, RemoteConnections>,
    machine_id: String,
    stream_id: String,
    session_id: Option<String>,
    after_rev: Option<u64>,
) -> Result<(), String> {
    if stream_id.is_empty()
        || stream_id.len() > 64
        || !stream_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("Invalid event stream ID".into());
    }
    let machine = stored_machine(&app, &state, &machine_id)?;
    let lease = match &machine.ssh {
        Some(target) => Some(state.tunnels.endpoint(&machine.id, target)?),
        None => None,
    };
    let endpoint = lease
        .as_ref()
        .map(|lease| lease.endpoint.as_str())
        .unwrap_or(&machine.endpoint);
    let url = events_url(
        endpoint,
        &machine.environment_id,
        session_id.as_deref(),
        after_rev,
    )?;
    let response = open_events(&url, &machine.token);
    if let (Err(error), Some(lease)) = (&response, &lease) {
        if error.starts_with("Machine is unreachable") {
            state.tunnels.invalidate(&machine.id, lease);
        }
    }
    let reader = response?.into_reader();
    let owner = window.label().to_string();
    let stop = Arc::new(AtomicBool::new(false));
    let generation = state.stream_generation.fetch_add(1, Ordering::SeqCst) + 1;
    {
        let mut streams = state
            .streams
            .lock()
            .map_err(|_| "Event streams are unavailable")?;
        // `window_closed` holds this lock too: a window that closed while the
        // stream was connecting gets no reader.
        if !app.webview_windows().contains_key(&owner) {
            return Err("The window that opened this stream has closed".into());
        }
        if let Some(old) = streams.insert(
            stream_id.clone(),
            EventStream {
                generation,
                stop: stop.clone(),
                owner: owner.clone(),
            },
        ) {
            old.stop.store(true, Ordering::SeqCst);
        }
    }
    std::thread::spawn(move || {
        let target = EventTarget::webview_window(owner);
        let result = pump_events(reader, &stop, EVENTS_IDLE_LIMIT, |event, data| {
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
        let state = app.state::<RemoteConnections>();
        let Ok(mut streams) = state.streams.lock() else {
            return;
        };
        if streams.get(&stream_id).map(|s| s.generation) != Some(generation) {
            return;
        }
        streams.remove(&stream_id);
        if stop.load(Ordering::SeqCst) {
            return;
        }
        let _ = app.emit_to(
            target,
            EVENTS,
            StreamMessage {
                stream_id: &stream_id,
                event: "end",
                data: None,
                error: result.err().as_deref(),
            },
        );
    });
    Ok(())
}

/// Stops the streams a closed window opened. A destroyed webview never runs
/// its React cleanup, which would otherwise close them.
pub fn window_closed(app: &AppHandle, label: &str) {
    let state = app.state::<RemoteConnections>();
    let Ok(mut streams) = state.streams.lock() else {
        return;
    };
    streams.retain(|_, stream| {
        let owned = stream.owner == label;
        if owned {
            stream.stop.store(true, Ordering::SeqCst);
        }
        !owned
    });
}

/// Stops a stream; its reader exits within one short read timeout and sends
/// no `end` frame.
#[tauri::command]
pub fn remote_events_close(
    state: State<'_, RemoteConnections>,
    stream_id: String,
) -> Result<(), String> {
    if let Some(stream) = state
        .streams
        .lock()
        .map_err(|_| "Event streams are unavailable")?
        .remove(&stream_id)
    {
        stream.stop.store(true, Ordering::SeqCst);
    }
    Ok(())
}

/// Paths on a connected machine, as the desktop addresses them.
pub(crate) const REMOTE_PREFIX: &str = "remote://";

/// The machine and host path behind a `remote://<environment>/<path>` path.
pub(crate) fn split_remote_path(path: &str) -> Option<(String, String)> {
    let rest = path.strip_prefix(REMOTE_PREFIX)?.replace('\\', "/");
    let (environment, host) = rest.split_once('/')?;
    let host = host.trim_end_matches('/');
    if environment.is_empty() || host.is_empty() {
        return None;
    }
    // Windows hosts keep their drive letter and UNC prefix; POSIX paths regain their root.
    let bytes = host.as_bytes();
    let drive = bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes.len() == 2 || bytes[2] == b'/');
    let host = if drive || host.starts_with('/') {
        host.to_string()
    } else {
        format!("/{host}")
    };
    Some((environment.to_string(), host))
}

/// A project folder on a connected machine, for work the desktop does there
/// on its own (the semantic index reads and searches its files).
#[derive(Clone)]
pub(crate) struct RemoteProject {
    app: AppHandle,
    machine_id: String,
    project_id: String,
}

impl RemoteProject {
    /// A host request scoped to this project.
    pub(crate) fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        let mut params = match params {
            Value::Object(map) => map,
            _ => serde_json::Map::new(),
        };
        params.insert("projectId".into(), Value::String(self.project_id.clone()));
        let state = self.app.state::<RemoteConnections>();
        request(
            &self.app,
            &state,
            &self.machine_id,
            method,
            Value::Object(params),
        )
    }
}

fn same_host_path(a: &str, b: &str) -> bool {
    let norm = |p: &str| p.replace('\\', "/").trim_end_matches('/').to_string();
    norm(a) == norm(b)
}

/// The host project for a `remote://` folder; the host adds it if it has
/// not seen the folder yet, as opening it from the desktop would.
pub(crate) fn open_remote_project(app: &AppHandle, path: &str) -> Result<RemoteProject, String> {
    let (environment, host_path) =
        split_remote_path(path).ok_or_else(|| format!("{path} is not a path on a machine"))?;
    let state = app.state::<RemoteConnections>();
    let machine = {
        let _guard = state
            .store
            .lock()
            .map_err(|_| "Connection store is locked")?;
        read(&store_path(app)?)?
            .into_iter()
            .find(|m| m.environment_id == environment)
            .ok_or("The machine this project is on is not connected")?
    };
    let listed = request(app, &state, &machine.id, "projects.list", json!({}))?;
    let found = listed.as_array().and_then(|projects| {
        projects.iter().find(|project| {
            project
                .get("cwd")
                .and_then(Value::as_str)
                .is_some_and(|cwd| same_host_path(cwd, &host_path))
        })
    });
    let project = match found {
        Some(project) => project.clone(),
        None => request(
            app,
            &state,
            &machine.id,
            "projects.open",
            json!({"cwd": host_path}),
        )?,
    };
    let project_id = project
        .get("id")
        .and_then(Value::as_str)
        .ok_or("Invalid host response")?
        .to_string();
    Ok(RemoteProject {
        app: app.clone(),
        machine_id: machine.id,
        project_id,
    })
}

pub(crate) fn supported_remote_method(method: &str) -> bool {
    matches!(
        method,
        "environment.describe"
            | "projects.list"
            | "projects.browse"
            | "projects.open"
            | "projects.copyGit"
            | "projects.copyArchiveBegin"
            | "projects.copyArchiveChunk"
            | "projects.copyArchiveFinish"
            | "projects.gitSync"
            | "deploy.instructions"
            | "deploy.resolve"
            | "browser.instructions"
            | "models.list"
            | "providers.refresh"
            | "sessions.list"
            | "sessions.update"
            | "sessions.delete"
            | "sessions.sync"
            | "sessions.syncChunk"
            | "commands.dispatch"
            | "attachments.upload"
            | "attachments.read"
            | "devices.revokeSelf"
            | "git.diff"
            | "git.branches"
            | "git.switch"
            | "git.createBranch"
            | "git.worktrees"
            | "git.worktreeCreate"
            | "git.worktreeRemove"
            | "files.read"
            | "files.list"
            | "files.index"
            | "workspace.run"
            | "files.search"
            | "files.searchContent"
            | "files.create"
            | "files.write"
            | "git.index"
            | "git.fileDiff"
            | "git.action"
            | "usage.read"
    )
}

fn start_ssh_job(
    app: AppHandle,
    target: SshTarget,
    name: String,
    existing: Option<StoredMachine>,
    upgrade: bool,
) -> Result<String, String> {
    let job = Job::new();
    let id = job.view().id;
    {
        let state = app.state::<RemoteConnections>();
        let mut jobs = state
            .jobs
            .lock()
            .map_err(|_| "Connection setup is unavailable")?;
        if jobs.values().any(|job| !job.view().done) {
            return Err(
                "Another SSH connection is being set up. Finish or cancel it first.".into(),
            );
        }
        jobs.retain(|_, job| !job.view().done);
        jobs.insert(id.clone(), job.clone());
    }
    std::thread::spawn(move || {
        let prepared = (|| -> Result<(StoredMachine, Tunnel), String> {
            let askpass = job.askpass()?;
            let mut target = target;
            let mut machine = if let Some(mut existing) = existing {
                if upgrade {
                    let platform = remote_ssh::detect_platform(&target, &job, &askpass)?;
                    job.message("Updating Irgatos Host on the machine…");
                    let output = remote_ssh::run_script(
                        &target,
                        platform,
                        remote_ssh::upgrade_script(platform, target.remote_port)?,
                        &job,
                        &askpass,
                    )?;
                    let info: Value = serde_json::from_str(output.lines().last().unwrap_or(""))
                        .map_err(|_| "Host update returned an invalid response")?;
                    target.remote_port = info
                        .get("port")
                        .and_then(Value::as_u64)
                        .and_then(|v| u16::try_from(v).ok())
                        .filter(|p| *p > 0)
                        .ok_or("Host did not report a valid port")?;
                    existing.ssh = Some(target.clone());
                } else {
                    job.message("Reconnecting to the machine…");
                }
                existing
            } else {
                let platform = remote_ssh::detect_platform(&target, &job, &askpass)?;
                job.message("Installing or starting Irgatos Host…");
                let output = remote_ssh::run_script(
                    &target,
                    platform,
                    remote_ssh::bootstrap_script(platform)?,
                    &job,
                    &askpass,
                )?;
                let info: Value = serde_json::from_str(output.lines().last().unwrap_or(""))
                    .map_err(|_| "Host setup returned an invalid response")?;
                target.remote_port = info
                    .get("port")
                    .and_then(Value::as_u64)
                    .and_then(|v| u16::try_from(v).ok())
                    .filter(|p| *p > 0)
                    .ok_or("Host did not report a valid port")?;
                job.message("Pairing this desktop with the host…");
                let pair = remote_ssh::run_script(
                    &target,
                    platform,
                    remote_ssh::pairing_script(platform, &remote_ssh::device_name()),
                    &job,
                    &askpass,
                )?;
                let pair: Value = serde_json::from_str(pair.lines().last().unwrap_or(""))
                    .map_err(|_| "Host pairing returned an invalid response")?;
                let token = pair
                    .get("token")
                    .and_then(Value::as_str)
                    .filter(|s| {
                        s.len() == 43
                            && s.bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
                    })
                    .ok_or("Host returned an invalid device credential")?
                    .to_string();
                let environment_id = pair
                    .get("environmentId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or("Host identity is missing")?
                    .to_string();
                StoredMachine {
                    id: uuid::Uuid::new_v4().to_string(),
                    name,
                    endpoint: format!("ssh://{}", target.target),
                    environment_id,
                    token,
                    ssh: Some(target.clone()),
                }
            };
            job.message("Opening the secure connection…");
            let tunnel = Tunnel::start(&target, Some(&job), Some(&askpass))?;
            let descriptor = rpc(
                &format!("http://127.0.0.1:{}", tunnel.port),
                &machine.token,
                Some(&machine.environment_id),
                "environment.describe",
                json!({}),
            )?;
            if descriptor.get("protocolVersion").and_then(Value::as_u64) != Some(1) {
                return Err("This host uses an incompatible protocol version".into());
            }
            if descriptor.get("environmentId").and_then(Value::as_str)
                != Some(&machine.environment_id)
            {
                return Err(
                    "Host identity changed. Remove this connection and add the machine again."
                        .into(),
                );
            }
            if upgrade {
                let capabilities = descriptor.get("capabilities").and_then(Value::as_array);
                let supports = |name: &str| {
                    capabilities.is_some_and(|entries| {
                        entries.iter().any(|entry| entry.as_str() == Some(name))
                    })
                };
                if !supports("git.index")
                    || !supports("files.list")
                    || !supports("files.create")
                    || !supports("files.searchContent")
                {
                    return Err("The installed host package still lacks Explorer and Changes. Install a newer Irgatos release with updated host packages.".into());
                }
            }
            if machine.name.trim().is_empty() {
                // The SSH address names the machine the way the user knows it;
                // a container's hostname is often just its random ID.
                machine.name = remote_ssh::default_machine_name(&target.target);
            }
            Ok((machine, tunnel))
        })();
        job.complete(|| {
            let (mut machine, tunnel) = prepared?;
            let state = app.state::<RemoteConnections>();
            let _guard = state
                .store
                .lock()
                .map_err(|_| "Connection store is locked")?;
            let path = store_path(&app)?;
            let mut machines = read(&path)?;
            if let Some(old) = machines
                .iter()
                .find(|m| m.environment_id == machine.environment_id)
            {
                machine.id = old.id.clone();
            }
            machines.retain(|m| m.id != machine.id);
            machines.push(machine.clone());
            write(&path, &machines)?;
            state.tunnels.insert(machine.id.clone(), tunnel);
            Ok(machine.public())
        });
    });
    Ok(id)
}

#[tauri::command(async)]
pub fn remote_ssh_begin(
    app: AppHandle,
    target: String,
    name: String,
    port: Option<u16>,
) -> Result<String, String> {
    let target = remote_ssh::validate_target(&target, port)?;
    start_ssh_job(
        app,
        SshTarget {
            target,
            port,
            remote_port: 3774,
        },
        name.trim().chars().take(100).collect(),
        None,
        false,
    )
}

#[tauri::command(async)]
pub fn remote_ssh_reconnect(
    app: AppHandle,
    state: State<'_, RemoteConnections>,
    machine_id: String,
    upgrade: Option<bool>,
) -> Result<String, String> {
    let machine = {
        let _guard = state
            .store
            .lock()
            .map_err(|_| "Connection store is locked")?;
        read(&store_path(&app)?)?
            .into_iter()
            .find(|m| m.id == machine_id)
            .ok_or("Machine is no longer connected")?
    };
    let target = machine
        .ssh
        .clone()
        .ok_or("This connection does not use SSH")?;
    start_ssh_job(
        app,
        target,
        machine.name.clone(),
        Some(machine),
        upgrade.unwrap_or(false),
    )
}

#[tauri::command]
pub fn remote_ssh_poll(
    state: State<'_, RemoteConnections>,
    job_id: String,
) -> Result<JobView, String> {
    Ok(state.job(&job_id)?.view())
}

#[tauri::command]
pub fn remote_ssh_answer(
    state: State<'_, RemoteConnections>,
    job_id: String,
    prompt_id: String,
    answer: String,
) -> Result<(), String> {
    state.job(&job_id)?.answer(&prompt_id, answer)
}

#[tauri::command]
pub fn remote_ssh_cancel(
    state: State<'_, RemoteConnections>,
    job_id: String,
) -> Result<(), String> {
    state.job(&job_id)?.cancel();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_slow_host_does_not_look_like_a_dead_tunnel() {
        use std::{net::TcpListener, thread, time::Duration};
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = thread::spawn(move || {
            let (_stream, _) = listener.accept().unwrap();
            thread::sleep(Duration::from_millis(200));
        });
        let error = ureq::get(&url)
            .timeout(Duration::from_millis(50))
            .call()
            .unwrap_err();
        let ureq::Error::Transport(error) = error else {
            panic!("Expected a timeout")
        };
        assert!(!connection_refused(&error));
        server.join().unwrap();
        // A freed ephemeral port can be claimed by another parallel fixture.
        // Exercise ureq's actual wrapped I/O source without that port race.
        let error = ureq::Error::from(std::io::Error::from(std::io::ErrorKind::ConnectionRefused));
        let ureq::Error::Transport(error) = error else {
            panic!("Expected a refused connection")
        };
        assert!(connection_refused(&error));
    }

    #[test]
    fn remote_paths_split_into_machine_and_host_path() {
        assert_eq!(
            split_remote_path("remote://env/home/boss/Documents/GitHub/penduses/"),
            Some(("env".into(), "/home/boss/Documents/GitHub/penduses".into()))
        );
        assert_eq!(
            split_remote_path("remote://env/C:/code/app"),
            Some(("env".into(), "C:/code/app".into()))
        );
        assert_eq!(split_remote_path("remote://env/"), None);
        assert_eq!(split_remote_path("/home/boss/app"), None);
        assert!(same_host_path("/home/boss/app/", "/home/boss/app"));
    }

    #[test]
    fn desktop_forwards_supported_host_operations() {
        for method in [
            "git.branches",
            "git.switch",
            "git.createBranch",
            "git.worktrees",
            "git.worktreeCreate",
            "git.worktreeRemove",
            "attachments.upload",
            "attachments.read",
            "providers.refresh",
        ] {
            assert!(supported_remote_method(method), "{method}");
        }
        assert!(!supported_remote_method("git.arbitrary"));
    }
    #[test]
    fn endpoints_require_an_encrypted_route_and_no_embedded_secrets() {
        assert_eq!(
            endpoint("http://127.0.0.1:3774/").unwrap(),
            "http://127.0.0.1:3774"
        );
        assert!(endpoint("http://[::1]:3774").is_ok());
        assert!(endpoint("https://host.example").is_ok());
        for url in [
            "http://192.168.1.5:3774",
            "file:///tmp/socket",
            "https://user:secret@host.example",
            "https://host.example/rpc",
            "https://host.example?token=secret",
            "https://host.example#secret",
        ] {
            assert!(endpoint(url).is_err(), "{url}");
        }
    }
    #[test]
    fn a_malformed_connection_store_restores_its_last_good_copy() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("remote-machines.json");
        let machine = |name: &str| StoredMachine {
            id: name.into(),
            name: name.into(),
            endpoint: "https://host.example".into(),
            environment_id: "env".into(),
            token: "secret".into(),
            ssh: None,
        };
        write(&path, &[machine("one")]).unwrap();
        write(&path, &[machine("one"), machine("two")]).unwrap();
        std::fs::write(&path, b"[{\"id\":").unwrap();

        let machines = read(&path).unwrap();
        assert_eq!(machines.len(), 1);
        assert_eq!(machines[0].name, "one");
        assert_eq!(state_file::corrupt_copies(&path).len(), 1);

        std::fs::write(&path, b"garbage").unwrap();
        std::fs::remove_file(state_file::backup_path(&path)).unwrap();
        assert!(read(&path).unwrap().is_empty());
        assert_eq!(state_file::corrupt_copies(&path).len(), 2);
    }

    #[test]
    fn sse_frames_split_across_reads_and_skip_keepalives() {
        let mut parser = SseParser::default();
        let mut out = Vec::new();
        parser
            .push(
                b": keepalive\n\nid: 3\nevent: session\ndata: {\"rev\"",
                &mut out,
            )
            .unwrap();
        assert!(out.is_empty());
        parser
            .push(b":3}\n\nevent: resync\r\ndata: {}\r\n\r\n", &mut out)
            .unwrap();
        assert_eq!(
            out,
            vec![
                ("session".to_string(), "{\"rev\":3}".to_string()),
                ("resync".to_string(), "{}".to_string()),
            ]
        );
        let mut huge = SseParser::default();
        assert!(huge
            .push(&vec![b'x'; MAX_EVENT_FRAME_BYTES + 1], &mut out)
            .is_err());
    }

    /// Yields its chunks, then read timeouts until `stop` is set.
    struct Scripted<'a> {
        chunks: std::collections::VecDeque<&'static [u8]>,
        stop_after: Option<&'a AtomicBool>,
        timeouts: usize,
    }
    impl Read for Scripted<'_> {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if let Some(chunk) = self.chunks.pop_front() {
                buf[..chunk.len()].copy_from_slice(chunk);
                return Ok(chunk.len());
            }
            self.timeouts += 1;
            if self.timeouts == 3 {
                if let Some(stop) = self.stop_after {
                    stop.store(true, Ordering::SeqCst);
                }
            }
            if self.timeouts > 10 {
                return Ok(0);
            }
            Err(std::io::ErrorKind::WouldBlock.into())
        }
    }

    #[test]
    fn a_stopped_reader_exits_after_a_read_timeout_without_ending_in_error() {
        let stop = AtomicBool::new(false);
        let mut seen = Vec::new();
        let reader = Scripted {
            chunks: [&b"event: session\ndata: 1\n\n"[..]].into(),
            stop_after: Some(&stop),
            timeouts: 0,
        };
        let result = pump_events(reader, &stop, EVENTS_IDLE_LIMIT, |event, data| {
            seen.push(format!("{event}:{data}"))
        });
        assert_eq!(result, Ok(()));
        assert_eq!(seen, ["session:1"]);

        // Without a stop, timeouts are waited through and a close is an error.
        let idle = AtomicBool::new(false);
        let reader = Scripted {
            chunks: Default::default(),
            stop_after: None,
            timeouts: 0,
        };
        assert_eq!(
            pump_events(reader, &idle, EVENTS_IDLE_LIMIT, |_, _| {}),
            Err("The host closed the event stream".into())
        );

        // A socket that goes silent past the idle limit is given up on.
        let reader = Scripted {
            chunks: [&b": keepalive\n\n"[..]].into(),
            stop_after: None,
            timeouts: 0,
        };
        assert_eq!(
            pump_events(reader, &idle, Duration::ZERO, |_, _| {}),
            Err("The host stopped responding".into())
        );
    }

    #[test]
    fn event_urls_carry_the_cursor_but_never_the_credential() {
        assert_eq!(
            events_url("http://127.0.0.1:4000", "env", Some("a b"), Some(7)).unwrap(),
            "http://127.0.0.1:4000/events?environmentId=env&sessionId=a+b&afterRev=7"
        );
        assert_eq!(
            events_url("https://host.example", "env", None, None).unwrap(),
            "https://host.example/events?environmentId=env"
        );
    }

    #[test]
    fn event_streams_follow_no_redirects_and_report_host_errors() {
        use std::io::Write;
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/events", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            for response in [
                "HTTP/1.1 302 Found\r\nLocation: http://example.com/\r\nContent-Length: 0\r\n\r\n",
                "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: 17\r\n\r\n{\"error\":\"nope\"}\n",
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\nevent: ready\ndata: {}\n\n",
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = [0; 4096];
                let read = stream.read(&mut request).unwrap();
                let request = String::from_utf8_lossy(&request[..read]).to_string();
                assert!(request.starts_with("GET /events "));
                assert!(request.contains("Authorization: Bearer token"));
                stream.write_all(response.as_bytes()).unwrap();
                if response.contains("event: ready") {
                    // Idle past several read timeouts, as between keepalives.
                    std::thread::sleep(Duration::from_millis(1_600));
                    stream.write_all(b"event: session\ndata: {}\n\n").unwrap();
                }
            }
        });
        assert_eq!(
            open_events(&url, "token").unwrap_err(),
            "Host returned HTTP 302"
        );
        assert_eq!(
            open_events(&url, "token").unwrap_err(),
            "Host rejected request: nope"
        );
        let reader = open_events(&url, "token").unwrap().into_reader();
        let mut seen = Vec::new();
        let stop = AtomicBool::new(false);
        let result = pump_events(reader, &stop, EVENTS_IDLE_LIMIT, |event, _| {
            seen.push(event.to_string())
        });
        assert!(result.is_err());
        assert_eq!(seen, ["ready", "session"]);
        server.join().unwrap();
    }

    #[test]
    fn public_machine_metadata_never_contains_the_token() {
        let stored = StoredMachine {
            id: "id".into(),
            name: "server".into(),
            endpoint: "https://host.example".into(),
            environment_id: "env".into(),
            token: "secret".into(),
            ssh: None,
        };
        let value = serde_json::to_string(&stored.public()).unwrap();
        assert!(!value.contains("secret"));
        assert!(!value.contains("token"));
    }
}
