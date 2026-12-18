//! Authenticated loopback transport. App windows own execution; callers never
//! receive arbitrary Tauri command access or direct database write access.
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

const APP_TURN_INACTIVE: &str = "Irgatos app access is inactive. Use /operator once in this thread to enable it, then call the CLI during an active agent turn. Retrying this request now will not enable access.";

#[derive(Clone)]
struct Grant {
    window: String,
    session: String,
    cwd: String,
    token: String,
}
struct Pending {
    window: String,
    reply: mpsc::Sender<Value>,
}
#[derive(Clone)]
struct ActiveTurn {
    window: String,
    cwd: String,
    app_allowed: bool,
}
#[derive(Default)]
struct Inner {
    grants: HashMap<String, Grant>,
    app_grants: HashMap<String, Grant>,
    pending: HashMap<String, Pending>,
    workers: HashMap<String, String>,
    scratch: HashMap<String, PathBuf>,
    active: HashMap<String, ActiveTurn>,
}
impl Inner {
    // Provider processes can stay alive between turns, so install the token
    // before their first spawn. request_grant still requires an opted-in turn.
    fn prepare_app_grant(&mut self, session: &str, window: &str, cwd: &str) -> bool {
        if self.workers.contains_key(session) || self.grants.contains_key(session) {
            return false;
        }
        let token = self
            .app_grants
            .get(session)
            .map(|grant| grant.token.clone())
            .unwrap_or_else(|| {
                format!(
                    "{}{}",
                    uuid::Uuid::new_v4().simple(),
                    uuid::Uuid::new_v4().simple()
                )
            });
        self.app_grants.insert(
            session.to_string(),
            Grant {
                window: window.to_string(),
                session: session.to_string(),
                cwd: cwd.to_string(),
                token,
            },
        );
        true
    }

    fn window_sessions(&self, label: &str) -> Vec<String> {
        let leads: Vec<String> = self
            .grants
            .values()
            .filter(|grant| grant.window == label)
            .map(|grant| grant.session.clone())
            .collect();
        let mut ids = leads.clone();
        ids.extend(
            self.app_grants
                .values()
                .filter(|grant| grant.window == label)
                .map(|grant| grant.session.clone()),
        );
        ids.extend(
            self.workers
                .iter()
                .filter(|(_, lead)| leads.contains(lead))
                .map(|(id, _)| id.clone()),
        );
        ids.extend(
            self.active
                .iter()
                .filter(|(_, turn)| turn.window == label)
                .map(|(id, _)| id.clone()),
        );
        ids.sort();
        ids.dedup();
        ids
    }
    /// Everything held for a session that is gone (deleted, or an ephemeral
    /// run that ended), so no map grows with every chat ever run.
    fn release_session(&mut self, session: &str) {
        self.grants.remove(session);
        self.app_grants.remove(session);
        self.active.remove(session);
        self.workers.remove(session);
        self.workers.retain(|_, lead| lead != session);
        let workers = &self.workers;
        self.scratch.retain(|id, path| {
            let keep = workers.contains_key(id);
            if !keep {
                remove_worker_scratch(path);
            }
            keep
        });
    }
    fn close_window(&mut self, label: &str) -> Vec<String> {
        let ids = self.window_sessions(label);
        self.grants.retain(|id, _| !ids.contains(id));
        self.app_grants.retain(|id, _| !ids.contains(id));
        self.workers.retain(|id, _| !ids.contains(id));
        self.scratch.retain(|id, path| {
            let keep = !ids.contains(id);
            if !keep {
                remove_worker_scratch(path);
            }
            keep
        });
        self.active.retain(|id, _| !ids.contains(id));
        self.pending.retain(|_, pending| {
            if pending.window != label {
                return true;
            }
            let _ = pending
                .reply
                .send(json!({"ok":false,"error":"Irgatos window closed"}));
            false
        });
        ids
    }
}
pub struct ControlHost {
    endpoint: String,
    inner: Arc<Mutex<Inner>>,
}

/// Checked under `inner`'s lock. Tauri forgets a window before
/// `window_closed` sweeps its grants, so a command that finishes after the
/// window closed cannot leave a claim nothing will clear.
fn ensure_window_open(window: &WebviewWindow) -> Result<(), String> {
    window
        .app_handle()
        .get_webview_window(window.label())
        .map(|_| ())
        .ok_or_else(|| "This window has closed".into())
}

fn paths_overlap(a: &str, b: &str) -> bool {
    a == b || a.starts_with(&format!("{b}/")) || b.starts_with(&format!("{a}/"))
}

/** Windows paths compare case-insensitively; POSIX paths must retain case. */
fn comparison_path(path: &Path) -> String {
    let value = path.to_string_lossy().replace('\\', "/");
    if cfg!(windows) {
        value.to_lowercase()
    } else {
        value
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    token: String,
    namespace: String,
    action: String,
    input: Value,
    request_id: String,
    session_id: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Event {
    id: String,
    namespace: String,
    session_id: String,
    request_id: String,
    action: String,
    input: Value,
}

fn local_engine_grant_scope(
    host: &Inner,
    token: &str,
    session_id: Option<&str>,
) -> Option<(Grant, bool)> {
    // An Antigravity child (`<id>#0`) runs the turn of its owning session.
    let session_id = owning_session(session_id?);
    let grant = host.app_grants.get(session_id)?;
    if grant.token != token || !grant.window.is_empty() {
        return None;
    }
    let turn = host.active.get(session_id)?;
    if !turn.window.is_empty() {
        return None;
    }
    Some((grant.clone(), turn.app_allowed))
}

fn request_grant(
    host: &Inner,
    namespace: &str,
    token: &str,
    session_id: Option<&str>,
) -> Result<Grant, String> {
    if !matches!(namespace, "control" | "app") {
        return Err("Unknown control namespace".into());
    }
    if let Some((grant, app_allowed)) = local_engine_grant_scope(host, token, session_id) {
        if !app_allowed {
            return Err(APP_TURN_INACTIVE.into());
        }
        return Ok(grant);
    }
    let grant = match namespace {
        "control" => host.grants.values().find(|grant| grant.token == token),
        "app" => host.app_grants.values().find(|grant| grant.token == token),
        _ => unreachable!(),
    }
    .cloned()
    .ok_or("Connection revoked or unauthorized")?;
    if grant.window.is_empty() && !host.active.contains_key(&grant.session) {
        return Err(APP_TURN_INACTIVE.into());
    }
    if namespace == "app"
        && (host.grants.contains_key(&grant.session)
            || host.workers.contains_key(&grant.session)
            || !host
                .active
                .get(&grant.session)
                .is_some_and(|turn| turn.window == grant.window && turn.app_allowed))
    {
        return Err(APP_TURN_INACTIVE.into());
    }
    Ok(grant)
}

/// Read-only actions the app answers itself, without the webview executor.
/// They need a live turn but not the /operator opt-in: they only read the
/// checkout the agent is already working in. `mail.*` actions are answered
/// the same way, scoped to the thread the chat was started for, and so are
/// `feed.*`, which only read the user's interests and add posts to the Feed,
/// and `browser.*`, which work in the browser of the turn's own window, and
/// `secrets.*`, which never hand a value to the agent, and `tools.*` and
/// `servers.*`, which only read with the user's own command-line tools.
/// `notes.*`, `kanban.*`, `ideas.*` and `reminders.*` (Apple Reminders) answer
/// in Rust too, against SQLite and EventKit: a 24/7
/// background or habit run has no window to wait on, so neither may ever be
/// relayed to one — and neither needs a checkout, which is what lets an ops
/// Irgat with no project keep the board.
const READ_ONLY_APP_ACTIONS: [&str; 1] = ["code.search"];

/// The session and folder an app action answered by the app itself is scoped
/// to: the caller's active turn.
fn turn_scope(
    host: &Inner,
    token: &str,
    session_id: Option<&str>,
    action: &str,
) -> Result<(String, String, String), String> {
    if let Some((grant, _)) = local_engine_grant_scope(host, token, session_id) {
        return Ok((grant.session, grant.cwd, grant.window));
    }
    let grant = host
        .app_grants
        .values()
        .find(|grant| grant.token == token)
        .ok_or("Connection revoked or unauthorized")?;
    if host.grants.contains_key(&grant.session) || host.workers.contains_key(&grant.session) {
        return Err("Connection revoked or unauthorized".into());
    }
    host.active
        .get(&grant.session)
        .filter(|turn| turn.window == grant.window)
        .map(|turn| (grant.session.clone(), turn.cwd.clone(), turn.window.clone()))
        .ok_or_else(|| format!("{action} works only while an agent turn is running in Irgatos."))
}

/// Kept agents (see `kept`) read the app's current address here when the
/// one they were started with no longer answers.
pub const ENDPOINT_FILE_ENV: &str = "IRGAT_APP_ENDPOINT_FILE";

pub fn endpoint_file(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join("control-endpoint"))
}

/// The address the previous app listened on, so agents it left running keep
/// reaching this one without even rereading it. Any free port otherwise.
fn bind_listener(app: &AppHandle) -> Result<TcpListener, String> {
    let previous = endpoint_file(app)
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|text| text.trim().parse::<std::net::SocketAddr>().ok())
        .filter(|address| address.ip().is_loopback());
    if let Some(address) = previous {
        if let Ok(listener) = TcpListener::bind(address) {
            return Ok(listener);
        }
    }
    TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())
}

/// The app-access token a chat's agent is started with, if it has one.
pub fn app_token(app: &AppHandle, session_id: &str) -> Option<String> {
    let host = app.try_state::<ControlHost>()?;
    let inner = host.inner.lock().ok()?;
    inner
        .app_grants
        .get(owning_session(session_id))
        .map(|grant| grant.token.clone())
}

/// The synthetic session the desktop's local engine host holds a grant for.
pub const LOCAL_ENGINE_SESSION: &str = "local-engine";

/// The endpoint and a credential for the local engine host to hand its
/// provider children. The grant belongs to no window and no turn, so every
/// request with it is refused (fail closed) until the request names a turn
/// this app runs; it only points the agents' CLI at this app.
pub fn local_engine_grant(app: &AppHandle) -> Option<(String, String)> {
    let host = app.try_state::<ControlHost>()?;
    let mut inner = host.inner.lock().ok()?;
    let token = inner
        .app_grants
        .entry(LOCAL_ENGINE_SESSION.to_string())
        .or_insert_with(|| Grant {
            window: String::new(),
            session: LOCAL_ENGINE_SESSION.to_string(),
            cwd: String::new(),
            token: format!(
                "{}{}",
                uuid::Uuid::new_v4().simple(),
                uuid::Uuid::new_v4().simple()
            ),
        })
        .token
        .clone();
    Some((host.endpoint.clone(), token))
}

/// Authorizes one engine session, never the host as a whole. The provider
/// child proves which session it belongs to with `IRGAT_SESSION_ID`.
pub(crate) fn local_engine_turn_started(
    app: &AppHandle,
    session_id: &str,
    cwd: &str,
    app_allowed: bool,
) {
    let Some(host) = app.try_state::<ControlHost>() else {
        return;
    };
    if let Ok(mut inner) = host.inner.lock() {
        inner.active.insert(
            session_id.to_string(),
            ActiveTurn {
                window: String::new(),
                cwd: cwd.to_string(),
                app_allowed,
            },
        );
    };
}

pub(crate) fn local_engine_turn_finished(app: &AppHandle, session_id: &str) {
    let Some(host) = app.try_state::<ControlHost>() else {
        return;
    };
    if let Ok(mut inner) = host.inner.lock() {
        if inner
            .active
            .get(session_id)
            .is_some_and(|turn| turn.window.is_empty())
        {
            inner.active.remove(session_id);
            inner.grants.remove(session_id);
        }
    };
}

pub(crate) fn local_engine_stopped(app: &AppHandle) {
    let Some(host) = app.try_state::<ControlHost>() else {
        return;
    };
    if let Ok(mut inner) = host.inner.lock() {
        inner.active.retain(|_, turn| !turn.window.is_empty());
        inner.grants.retain(|_, grant| !grant.window.is_empty());
    };
}

/// Reconciles a turn after its host event. Uncertain state fails closed.
pub(crate) fn local_engine_event(app: &AppHandle, session_id: &str, running: Option<bool>) {
    let active = app
        .try_state::<ControlHost>()
        .and_then(|host| {
            host.inner
                .lock()
                .ok()
                .and_then(|inner| inner.active.get(session_id).cloned())
        })
        .map(|turn| (turn.cwd, turn.app_allowed));
    let Some((cwd, app_allowed)) = active else {
        return;
    };
    let running = running.unwrap_or_else(|| {
        crate::web_access::local_session_snapshot(app, session_id)
            .ok()
            .is_some_and(|snapshot| {
                snapshot.get("status").and_then(Value::as_str) == Some("running")
            })
    });
    if running {
        local_engine_turn_started(app, session_id, &cwd, app_allowed);
    } else {
        local_engine_turn_finished(app, session_id);
    }
}

/// Chats with a turn running right now.
pub fn active_sessions(app: &AppHandle) -> HashSet<String> {
    app.try_state::<ControlHost>()
        .and_then(|host| {
            host.inner
                .lock()
                .ok()
                .map(|inner| inner.active.keys().cloned().collect())
        })
        .unwrap_or_default()
}

pub fn init(app: &AppHandle) -> Result<(), String> {
    let listener = bind_listener(app)?;
    let endpoint = listener
        .local_addr()
        .map_err(|e| e.to_string())?
        .to_string();
    if let Some(path) = endpoint_file(app) {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(path, &endpoint);
    }
    let mut restored = Inner::default();
    // Agents a previous app left running hold these tokens; they become
    // usable again once their chat's turn is taken over in this app.
    for (session, token) in crate::kept::saved_tokens(app) {
        restored.app_grants.insert(
            session.clone(),
            Grant {
                window: String::new(),
                session,
                cwd: String::new(),
                token,
            },
        );
    }
    let inner = Arc::new(Mutex::new(restored));
    app.manage(ControlHost {
        endpoint,
        inner: inner.clone(),
    });
    let app = app.clone();
    std::thread::spawn(move || {
        // Limit concurrent readers, including unauthenticated sockets.
        let (tx, rx) = mpsc::sync_channel::<TcpStream>(32);
        let rx = Arc::new(Mutex::new(rx));
        for _ in 0..8 {
            let rx = rx.clone();
            let app = app.clone();
            let inner = inner.clone();
            std::thread::spawn(move || loop {
                let stream = match rx.lock() {
                    Ok(rx) => rx.recv(),
                    Err(_) => return,
                };
                let Ok(stream) = stream else { return };
                serve(stream, &app, &inner);
            });
        }
        for stream in listener.incoming().flatten() {
            let _ = tx.try_send(stream);
        }
    });
    Ok(())
}

fn issue_local_engine_grant(
    app: &AppHandle,
    inner: &Arc<Mutex<Inner>>,
    request: &Request,
) -> Result<Value, String> {
    if request.action != "session.grant" {
        return Err("Unsupported engine grant action".into());
    }
    let session_id = request
        .session_id
        .as_deref()
        .filter(|id| !id.is_empty() && id.len() <= 256)
        .map(owning_session)
        .ok_or("A session is required")?;
    let token = {
        let mut host = inner.lock().map_err(|_| "Control service unavailable")?;
        let bootstrap = host
            .app_grants
            .get(LOCAL_ENGINE_SESSION)
            .filter(|grant| grant.token == request.token)
            .ok_or("Connection revoked or unauthorized")?;
        let _ = bootstrap;
        let (cwd, app_allowed) = host
            .active
            .get(session_id)
            .filter(|turn| turn.window.is_empty())
            .map(|turn| (turn.cwd.clone(), turn.app_allowed))
            .or_else(|| {
                request
                    .input
                    .get("cwd")
                    .and_then(Value::as_str)
                    .filter(|cwd| !cwd.is_empty() && cwd.len() <= 4096)
                    .map(|cwd| (cwd.to_string(), false))
            })
            .ok_or(APP_TURN_INACTIVE)?;
        let token = host
            .app_grants
            .get(session_id)
            .map(|grant| grant.token.clone())
            .unwrap_or_else(|| {
                format!(
                    "{}{}",
                    uuid::Uuid::new_v4().simple(),
                    uuid::Uuid::new_v4().simple()
                )
            });
        let grant = Grant {
            window: String::new(),
            session: session_id.to_string(),
            cwd,
            token: token.clone(),
        };
        host.app_grants
            .insert(session_id.to_string(), grant.clone());
        if app_allowed {
            host.grants.insert(session_id.to_string(), grant);
        }
        token
    };
    let endpoint = app
        .try_state::<ControlHost>()
        .map(|host| host.endpoint.clone())
        .ok_or("Control service unavailable")?;
    Ok(json!({"ok":true,"result":{"endpoint":endpoint,"token":token}}))
}

fn serve(mut stream: TcpStream, app: &AppHandle, inner: &Arc<Mutex<Inner>>) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
    let mut host_grant = false;
    let result = (|| -> Result<Value, String> {
        let mut raw = String::new();
        BufReader::new(&mut stream)
            .take(262_145)
            .read_line(&mut raw)
            .map_err(|e| e.to_string())?;
        if raw.len() > 262_144 {
            return Err("Request exceeds 256 KiB".into());
        }
        let request: Request = serde_json::from_str(&raw).map_err(|_| "Invalid control request")?;
        if !request.input.is_object()
            || request.request_id.is_empty()
            || request.request_id.len() > 128
        {
            return Err("Invalid input or request ID".into());
        }
        if request.namespace == "engine" {
            host_grant = true;
            return issue_local_engine_grant(app, inner, &request);
        }
        let action = request.action.as_str();
        let engine_session = inner.lock().ok().and_then(|host| {
            local_engine_grant_scope(&host, &request.token, request.session_id.as_deref())
                .map(|(grant, _)| grant.session)
        });
        if let Some(session_id) = engine_session {
            let running = crate::web_access::local_session_snapshot(app, &session_id)
                .ok()
                .is_some_and(|snapshot| {
                    snapshot.get("status").and_then(Value::as_str) == Some("running")
                });
            if !running {
                local_engine_turn_finished(app, &session_id);
                return Err(APP_TURN_INACTIVE.into());
            }
        }
        if request.namespace == "app"
            && (READ_ONLY_APP_ACTIONS.contains(&action)
                || crate::mail::AGENT_ACTIONS.contains(&action)
                || crate::feed::AGENT_ACTIONS.contains(&action)
                || crate::browser_agent::AGENT_ACTIONS.contains(&action)
                || crate::secrets::AGENT_ACTIONS.contains(&action)
                || crate::mac_tools::AGENT_ACTIONS.contains(&action)
                || crate::notes::AGENT_ACTIONS.contains(&action)
                || crate::kanban::AGENT_ACTIONS.contains(&action)
                || crate::ideas::AGENT_ACTIONS.contains(&action)
                || crate::apple_reminders::AGENT_ACTIONS.contains(&action)
                || crate::data_backup::AGENT_ACTIONS.contains(&action))
        {
            let (session, cwd, window) = {
                let host = inner.lock().map_err(|_| "Control service unavailable")?;
                turn_scope(&host, &request.token, request.session_id.as_deref(), action)?
            };
            crate::irgat_scope::staff_gate(app, &session, "app", action)?;
            let result = if action == "code.search" {
                crate::semantic_index::agent_search(app, &session, Path::new(&cwd), &request.input)?
            } else if action.starts_with("browser.") {
                crate::browser_agent::agent_action(app, &session, &window, action, &request.input)?
            } else if action.starts_with("secrets.") {
                crate::secrets::agent_action(app, &session, &window, &cwd, action, &request.input)?
            } else if action.starts_with("tools.") || action.starts_with("servers.") {
                crate::mac_tools::agent_action(
                    app,
                    &session,
                    &window,
                    &cwd,
                    action,
                    &request.input,
                )?
            } else if action.starts_with("backups.") {
                crate::data_backup::agent_action(app, action)?
            } else if action.starts_with("feed.") {
                crate::feed::agent_action(app, &session, action, &request.input)?
            } else if action.starts_with("notes.") {
                crate::notes::agent_action(
                    app,
                    &session,
                    &cwd,
                    &request.request_id,
                    action,
                    &request.input,
                )?
            } else if action.starts_with("kanban.") {
                crate::kanban::agent_action(
                    app,
                    &session,
                    &cwd,
                    &request.request_id,
                    action,
                    &request.input,
                )?
            } else if action.starts_with("reminders.") {
                crate::apple_reminders::agent_action(app, &session, action, &request.input)?
            } else if action.starts_with("ideas.") {
                crate::ideas::agent_action(
                    app,
                    &session,
                    &cwd,
                    &request.request_id,
                    action,
                    &request.input,
                )?
            } else {
                crate::mail::agent_action(app, &session, action, &request.input)?
            };
            return Ok(json!({"ok": true, "result": result}));
        }
        let id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = mpsc::channel();
        let grant = {
            let mut host = inner.lock().map_err(|_| "Control service unavailable")?;
            let grant = request_grant(
                &host,
                &request.namespace,
                &request.token,
                request.session_id.as_deref(),
            )?;
            crate::irgat_scope::staff_gate(app, &grant.session, &request.namespace, action)?;
            if host.pending.len() >= 24 {
                return Err("Too many pending control requests".into());
            }
            host.pending.insert(
                id.clone(),
                Pending {
                    window: grant.window.clone(),
                    reply: tx,
                },
            );
            grant
        };
        let event = Event {
            id: id.clone(),
            namespace: request.namespace,
            session_id: grant.session,
            request_id: request.request_id,
            action: request.action,
            input: request.input,
        };
        let delivered = app.emit_to(grant.window.as_str(), "irgat-control-request", event);
        let result = if delivered.is_err() {
            Err("Irgatos executor is unavailable".into())
        } else {
            rx.recv_timeout(Duration::from_secs(35))
                .map_err(|_| "Control request timed out. Retry with the same request ID.".into())
        };
        if let Ok(mut host) = inner.lock() {
            host.pending.remove(&id);
        }
        result
    })();
    let mut response = result.unwrap_or_else(|error| {
        if error == APP_TURN_INACTIVE {
            json!({"ok": false, "error": error, "retryable": false})
        } else {
            json!({"ok": false, "error": error})
        }
    });
    // Everything an agent reads back, errors included, is scrubbed of saved
    // secret values and well-known secret formats first. A grant response is
    // for the trusted host process, never a provider child.
    if !host_grant {
        crate::secrets::scrub_for_model(app, &mut response);
    }
    let _ = writeln!(stream, "{response}");
}

#[tauri::command(async)]
pub fn control_enable(
    window: WebviewWindow,
    host: State<'_, ControlHost>,
    session_id: String,
    cwd: String,
) -> Result<String, String> {
    let cwd = std::fs::canonicalize(crate::fs::expand_home(&cwd)).map_err(|e| e.to_string())?;
    if !cwd.is_dir() {
        return Err("Choose a project folder first".into());
    }
    let cwd = comparison_path(&cwd);
    let mut inner = host
        .inner
        .lock()
        .map_err(|_| "Control service unavailable")?;
    ensure_window_open(&window)?;
    if let Some((id, _)) = inner
        .active
        .iter()
        .find(|(id, turn)| *id != &session_id && paths_overlap(&turn.cwd, &cwd))
    {
        return Err(format!(
            "Another session ({id}) is running in this checkout. Stop it before enabling orchestration."
        ));
    }
    if inner.grants.values().any(|g| {
        paths_overlap(&g.cwd, &cwd) && (g.session != session_id || g.window != window.label())
    }) {
        return Err("This checkout already has an orchestrator in another session".into());
    }
    // A lead may return to ordinary chat without respawning its provider.
    // Keep its app token installed but unusable until a later opted-in turn.
    inner.prepare_app_grant(&session_id, window.label(), &cwd);
    inner.grants.insert(
        session_id.clone(),
        Grant {
            window: window.label().into(),
            session: session_id.clone(),
            cwd,
            token: format!(
                "{}{}",
                uuid::Uuid::new_v4().simple(),
                uuid::Uuid::new_v4().simple()
            ),
        },
    );
    let executable = std::env::current_exe().map_err(|e| e.to_string())?;
    Ok(executable.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn control_disable(
    window: WebviewWindow,
    host: State<'_, ControlHost>,
    session_id: String,
) -> Result<(), String> {
    let mut inner = host
        .inner
        .lock()
        .map_err(|_| "Control service unavailable")?;
    if inner
        .grants
        .get(&session_id)
        .is_some_and(|g| g.window == window.label())
    {
        inner.grants.remove(&session_id);
        inner.workers.retain(|_, parent| parent != &session_id);
        let workers = inner.workers.clone();
        inner.scratch.retain(|id, path| {
            let keep = workers.contains_key(id);
            if !keep {
                remove_worker_scratch(path);
            }
            keep
        });
    }
    Ok(())
}

#[tauri::command]
pub fn control_attach_worker(
    window: WebviewWindow,
    host: State<'_, ControlHost>,
    lead_id: String,
    session_id: String,
) -> Result<String, String> {
    let mut inner = host
        .inner
        .lock()
        .map_err(|_| "Control service unavailable")?;
    if inner
        .grants
        .get(&lead_id)
        .is_none_or(|grant| grant.window != window.label())
    {
        return Err("Lead connection is inactive".into());
    }
    let scratch = match inner.scratch.get(&session_id) {
        Some(path) if path.is_dir() => path.clone(),
        _ => create_worker_scratch()?,
    };
    inner.workers.insert(session_id.clone(), lead_id);
    inner.app_grants.remove(&session_id);
    inner.scratch.insert(session_id, scratch.clone());
    Ok(scratch.to_string_lossy().into_owned())
}

/// Only folders this app made for a worker, so a bad entry never deletes more.
fn remove_worker_scratch(path: &Path) {
    let ours = path
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.starts_with("irgat-worker-"));
    if ours {
        let _ = std::fs::remove_dir_all(path);
    }
}

fn create_worker_scratch() -> Result<PathBuf, String> {
    let path = std::env::temp_dir().join(format!("irgat-worker-{}", uuid::Uuid::new_v4()));
    let builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    let builder = {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = builder;
        builder.mode(0o700);
        builder
    };
    builder.create(&path).map_err(|e| e.to_string())?;
    std::fs::canonicalize(path).map_err(|e| e.to_string())
}

fn configure_worker_scratch(cmd: &mut Command, path: &Path) {
    // Native temp-file helpers and shell mktemp use the same private scope
    // that is named in the worker's assignment prompt.
    cmd.env("TMPDIR", path).env("TMP", path).env("TEMP", path);
}

#[tauri::command(async)]
pub fn control_authorize_turn(
    window: WebviewWindow,
    host: State<'_, ControlHost>,
    session_id: String,
    cwd: String,
    app_access: bool,
    reattach: Option<bool>,
) -> Result<(), String> {
    let cwd = std::fs::canonicalize(crate::fs::expand_home(&cwd)).map_err(|e| e.to_string())?;
    let cwd = comparison_path(&cwd);
    let mut inner = host
        .inner
        .lock()
        .map_err(|_| "Control service unavailable")?;
    ensure_window_open(&window)?;
    if let Some(lead) = inner
        .grants
        .values()
        .find(|grant| paths_overlap(&grant.cwd, &cwd))
    {
        if lead.window != window.label()
            || (lead.session != session_id && inner.workers.get(&session_id) != Some(&lead.session))
        {
            return Err("This checkout is controlled by an orchestrator. Stop that run before starting independent work.".into());
        }
    }
    let eligible = inner.prepare_app_grant(&session_id, window.label(), &cwd);
    let reattach = reattach == Some(true);
    // A taken-over turn keeps where it began and the access it was given;
    // a new one starts here.
    let app_allowed = eligible
        && if reattach {
            crate::kept::turn_had_access(window.app_handle(), &session_id)
        } else {
            app_access
        };
    if !reattach {
        crate::kept::mark_turn(window.app_handle(), &session_id, app_allowed);
    }
    inner.active.insert(
        session_id,
        ActiveTurn {
            window: window.label().to_string(),
            cwd,
            app_allowed,
        },
    );
    Ok(())
}

#[tauri::command]
pub fn control_turn_finished(host: State<'_, ControlHost>, session_id: String) {
    if let Ok(mut inner) = host.inner.lock() {
        inner.active.remove(&session_id);
    }
}

/// Called when a session is deleted or an ephemeral run is closed.
#[tauri::command]
pub fn control_release_session(host: State<'_, ControlHost>, session_id: String) {
    if session_id == LOCAL_ENGINE_SESSION {
        return;
    }
    if let Ok(mut inner) = host.inner.lock() {
        inner.release_session(&session_id);
    }
}

pub fn window_closed(app: &AppHandle, label: &str) {
    let host = app.state::<ControlHost>();
    let (ids, active) = {
        let Ok(inner) = host.inner.lock() else { return };
        (
            inner.window_sessions(label),
            inner.active.keys().cloned().collect::<HashSet<_>>(),
        )
    };
    for id in &ids {
        // A quit leaves kept chats mid-turn to the next app (see `kept`).
        if crate::window::allow_exit() && active.contains(id) {
            continue;
        }
        let _ = crate::harness::harness_kill(app.state(), id.clone());
    }
    if let Ok(mut inner) = host.inner.lock() {
        inner.close_window(label);
    };
}

/// Some providers run several processes for one thread and spawn each under
/// `<session>#<n>` (Antigravity recycles its transport this way). Grants are
/// keyed by the thread's session, so look them up under that part.
fn owning_session(child_id: &str) -> &str {
    child_id
        .split_once('#')
        .map_or(child_id, |(session, _)| session)
}

pub fn configure_child(app: &AppHandle, child_id: &str, cmd: &mut Command) {
    let session_id = owning_session(child_id);
    cmd.env_remove("IRGAT_CONTROL_ENDPOINT")
        .env_remove("IRGAT_CONTROL_TOKEN")
        .env_remove("IRGAT_APP_ENDPOINT")
        .env_remove("IRGAT_APP_TOKEN");
    let Some(host) = app.try_state::<ControlHost>() else {
        return;
    };
    if let Ok(inner) = host.inner.lock() {
        if let Some(grant) = inner.grants.get(session_id) {
            cmd.env("IRGAT_CONTROL_ENDPOINT", &host.endpoint)
                .env("IRGAT_CONTROL_TOKEN", &grant.token);
        }
        if let Some(grant) = inner.app_grants.get(session_id) {
            cmd.env("IRGAT_APP_ENDPOINT", &host.endpoint)
                .env("IRGAT_APP_TOKEN", &grant.token);
        }
        if let Some(scratch) = inner.scratch.get(session_id) {
            configure_worker_scratch(cmd, scratch);
        }
    };
}

#[tauri::command]
pub fn app_cli_path() -> Result<String, String> {
    std::env::current_exe()
        .map(|path| path.to_string_lossy().into_owned())
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn control_reply(
    window: WebviewWindow,
    host: State<'_, ControlHost>,
    id: String,
    response: Value,
) -> Result<(), String> {
    let mut inner = host
        .inner
        .lock()
        .map_err(|_| "Control service unavailable")?;
    if inner
        .pending
        .get(&id)
        .is_some_and(|p| p.window == window.label())
    {
        if let Some(pending) = inner.pending.remove(&id) {
            let _ = pending.reply.send(response);
        }
    }
    Ok(())
}

/// Parsing up to 8 MB of run state and writing it to SQLite must not run on
/// the main thread: orchestration saves on every state change, and the write
/// holds the same mutex every transcript save uses.
#[tauri::command(async)]
pub fn control_save(
    store: State<'_, crate::session_store::SessionStore>,
    lead_id: String,
    state: String,
) -> Result<(), String> {
    if state.len() > 8_000_000 {
        return Err("Orchestration history is too large".into());
    }
    let run: Value = serde_json::from_str(&state).map_err(|_| "Invalid run state")?;
    let conn = store.lock_conn()?;
    crate::session_store::save_orchestration(&conn, &lead_id, &run).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command(async)]
pub fn control_load(
    store: State<'_, crate::session_store::SessionStore>,
    lead_id: String,
) -> Result<Option<String>, String> {
    use rusqlite::OptionalExtension;
    store
        .lock_conn()?
        .query_row(
            "SELECT state FROM orchestration_runs WHERE lead_id=?1",
            [lead_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())
}

fn resolve_scope(root: &Path, value: &str) -> Result<String, String> {
    let path = Path::new(value);
    if value.is_empty()
        || path.is_absolute()
        || path
            .components()
            .any(|c| matches!(c, Component::ParentDir | Component::Prefix(_)))
    {
        return Err("Write scopes must be project-relative paths without '..'".into());
    }
    let root = std::fs::canonicalize(root).map_err(|e| e.to_string())?;
    let mut existing = root.join(path);
    let mut missing = Vec::new();
    while !existing.exists() {
        // A dangling symlink would let the scope name a file outside the
        // project once something creates its target.
        if std::fs::symlink_metadata(&existing).is_ok() {
            return Err("Write scope contains a dangling symlink".into());
        }
        missing.push(existing.file_name().ok_or("Invalid scope")?.to_os_string());
        if !existing.pop() {
            return Err("Invalid scope".into());
        }
    }
    existing = std::fs::canonicalize(existing).map_err(|e| e.to_string())?;
    if !existing.starts_with(&root) {
        return Err("Write scope points outside the project".into());
    }
    for part in missing.into_iter().rev() {
        existing.push(part);
    }
    Ok(comparison_path(&existing))
}

/// Resolve reported writes as well as scopes: aliases and symlinks must not
/// turn a private scratch directory into an exemption for another worker's files.
#[tauri::command(async)]
pub fn control_write_path(path: String) -> Result<String, String> {
    let path = Path::new(&path);
    if !path.is_absolute() {
        return Err("Reported write paths must be absolute".into());
    }
    let mut existing = path;
    let mut missing = Vec::new();
    while !existing.exists() {
        // A dangling symlink cannot be treated as a new ordinary file.
        if std::fs::symlink_metadata(existing).is_ok() {
            return Err("Reported write path contains a dangling symlink".into());
        }
        missing.push(
            existing
                .file_name()
                .ok_or("Invalid write path")?
                .to_os_string(),
        );
        existing = existing.parent().ok_or("Invalid write path")?;
    }
    let mut resolved = std::fs::canonicalize(existing).map_err(|e| e.to_string())?;
    for part in missing.into_iter().rev() {
        resolved.push(part);
    }
    Ok(resolved.to_string_lossy().replace('\\', "/"))
}

#[tauri::command(async)]
pub fn control_scopes(cwd: String, files: Vec<String>) -> Result<Vec<String>, String> {
    if files.len() > 64 {
        return Err("At most 64 write scopes per task".into());
    }
    files
        .iter()
        .map(|file| {
            resolve_scope(&crate::fs::expand_home(&cwd), file)
                .map_err(|error| format!("Invalid write scope \"{file}\": {error}"))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn write_scopes_refuse_dangling_symlinks_out_of_the_project() {
        let project = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(project.path().join("src")).unwrap();
        std::os::unix::fs::symlink(
            outside.path().join("missing"),
            project.path().join("escape"),
        )
        .unwrap();
        std::os::unix::fs::symlink(
            outside.path().join("gone/dir"),
            project.path().join("src/link"),
        )
        .unwrap();
        for scope in ["escape", "escape/new.txt", "src/link/deep/file.rs"] {
            let error = resolve_scope(project.path(), scope).unwrap_err();
            assert!(error.contains("dangling symlink"), "{scope}: {error}");
        }
        // Ordinary new paths inside the project still resolve.
        let root = project.path().canonicalize().unwrap();
        assert_eq!(
            resolve_scope(project.path(), "src/new/file.rs").unwrap(),
            comparison_path(&root.join("src/new/file.rs"))
        );
    }

    #[test]
    fn suffixed_child_ids_resolve_to_their_session() {
        assert_eq!(owning_session("abc#0"), "abc");
        assert_eq!(owning_session("abc#12"), "abc");
        assert_eq!(owning_session("abc"), "abc");
    }
    #[test]
    fn app_tokens_are_bound_to_active_turns_and_cannot_control_orchestration() {
        let mut inner = Inner::default();
        inner.app_grants.insert(
            "ordinary".into(),
            Grant {
                window: "main".into(),
                session: "ordinary".into(),
                cwd: "/repo".into(),
                token: "app-token".into(),
            },
        );
        assert!(matches!(
            request_grant(&inner, "app", "app-token", None),
            Err(error) if error == APP_TURN_INACTIVE
        ));
        inner.active.insert(
            "ordinary".into(),
            ActiveTurn {
                window: "main".into(),
                cwd: "/repo".into(),
                app_allowed: true,
            },
        );
        assert!(request_grant(&inner, "app", "app-token", None).is_ok());
        assert!(request_grant(&inner, "control", "app-token", None).is_err());
        inner.active.get_mut("ordinary").unwrap().app_allowed = false;
        assert!(request_grant(&inner, "app", "app-token", None).is_err());
        inner.active.remove("ordinary");
        assert!(request_grant(&inner, "app", "app-token", None).is_err());
    }
    #[test]
    fn releasing_a_session_drops_its_grants_turn_and_workers() {
        let mut inner = Inner::default();
        assert!(inner.prepare_app_grant("gone", "main", "/a"));
        assert!(inner.prepare_app_grant("kept", "main", "/b"));
        inner.active.insert(
            "gone".into(),
            ActiveTurn {
                window: "main".into(),
                cwd: "/a".into(),
                app_allowed: false,
            },
        );
        inner.workers.insert("worker".into(), "gone".into());
        inner
            .scratch
            .insert("worker".into(), PathBuf::from("/tmp/x"));
        inner.release_session("gone");
        assert!(!inner.app_grants.contains_key("gone"));
        assert!(inner.app_grants.contains_key("kept"));
        assert!(inner.active.is_empty());
        assert!(inner.workers.is_empty());
        assert!(inner.scratch.is_empty());
    }
    #[test]
    fn releasing_a_lead_removes_its_workers_scratch_folders_only() {
        let scratch = create_worker_scratch().unwrap();
        let foreign = std::env::temp_dir().join(format!("keep-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&foreign).unwrap();
        let mut inner = Inner::default();
        inner.workers.insert("w1".into(), "lead".into());
        inner.workers.insert("w2".into(), "lead".into());
        inner.scratch.insert("w1".into(), scratch.clone());
        inner.scratch.insert("w2".into(), foreign.clone());
        inner.release_session("lead");
        assert!(!scratch.exists());
        assert!(foreign.exists());
        std::fs::remove_dir_all(foreign).unwrap();
    }
    #[test]
    fn local_engine_tokens_are_scoped_to_the_named_active_session() {
        let mut inner = Inner::default();
        inner.app_grants.insert(
            LOCAL_ENGINE_SESSION.into(),
            Grant {
                window: String::new(),
                session: LOCAL_ENGINE_SESSION.into(),
                cwd: String::new(),
                token: "engine-token".into(),
            },
        );
        for (id, cwd, allowed) in [("one", "/one", false), ("two", "/two", true)] {
            inner.active.insert(
                id.into(),
                ActiveTurn {
                    window: String::new(),
                    cwd: cwd.into(),
                    app_allowed: allowed,
                },
            );
            let grant = Grant {
                window: String::new(),
                session: id.into(),
                cwd: cwd.into(),
                token: format!("{id}-token"),
            };
            inner.app_grants.insert(id.into(), grant.clone());
            if allowed {
                inner.grants.insert(id.into(), grant);
            }
        }
        assert!(request_grant(&inner, "app", "engine-token", Some("two")).is_err());
        assert!(local_engine_grant_scope(&inner, "one-token", Some("two")).is_none());
        assert!(local_engine_grant_scope(&inner, "one-token", Some("missing")).is_none());
        assert_eq!(
            turn_scope(&inner, "one-token", Some("one"), "code.search").unwrap(),
            ("one".into(), "/one".into(), String::new())
        );
        assert!(matches!(
            request_grant(&inner, "app", "one-token", Some("one")),
            Err(error) if error == APP_TURN_INACTIVE
        ));
        assert!(request_grant(&inner, "control", "two-token", Some("two")).is_ok());
        assert!(request_grant(&inner, "app", "two-token", Some("two")).is_ok());
        inner.active.remove("two");
        assert!(request_grant(&inner, "app", "two-token", Some("two")).is_err());
        assert!(request_grant(&inner, "control", "two-token", Some("two")).is_err());
    }

    #[test]
    fn local_engine_child_keys_resolve_to_their_owning_turn() {
        let mut inner = Inner::default();
        inner.active.insert(
            "agy".into(),
            ActiveTurn {
                window: String::new(),
                cwd: "/agy".into(),
                app_allowed: true,
            },
        );
        let grant = Grant {
            window: String::new(),
            session: "agy".into(),
            cwd: "/agy".into(),
            token: "agy-token".into(),
        };
        inner.app_grants.insert("agy".into(), grant.clone());
        inner.grants.insert("agy".into(), grant);
        assert!(local_engine_grant_scope(&inner, "agy-token", Some("agy#0")).is_some());
        assert!(request_grant(&inner, "app", "agy-token", Some("agy#0")).is_ok());
        assert!(request_grant(&inner, "app", "agy-token", Some("agy#3")).is_ok());
        assert_eq!(
            turn_scope(&inner, "agy-token", Some("agy#0"), "code.search").unwrap(),
            ("agy".into(), "/agy".into(), String::new())
        );
        // The suffix never lends another session's turn.
        assert!(local_engine_grant_scope(&inner, "agy-token", Some("other#0")).is_none());
    }

    #[test]
    fn read_only_search_needs_a_live_turn_but_not_the_operator_opt_in() {
        let mut inner = Inner::default();
        assert!(inner.prepare_app_grant("ordinary", "main", "/repo"));
        let token = inner.app_grants["ordinary"].token.clone();
        assert!(turn_scope(&inner, &token, None, "code.search").is_err());
        inner.active.insert(
            "ordinary".into(),
            ActiveTurn {
                window: "main".into(),
                cwd: "/repo/sub".into(),
                app_allowed: false,
            },
        );
        assert_eq!(
            turn_scope(&inner, &token, None, "code.search").unwrap(),
            (
                "ordinary".to_string(),
                "/repo/sub".to_string(),
                "main".to_string()
            )
        );
        assert!(turn_scope(&inner, "forged", None, "mail.read").is_err());
        // A turn in another window does not lend its scope.
        inner.active.get_mut("ordinary").unwrap().window = "other".into();
        assert!(turn_scope(&inner, &token, None, "code.search").is_err());
        inner.active.get_mut("ordinary").unwrap().window = "main".into();
        // Orchestration sessions never answer to an app token.
        inner.workers.insert("ordinary".into(), "lead".into());
        assert!(turn_scope(&inner, &token, None, "code.search").is_err());
    }
    #[test]
    fn app_token_survives_normal_turns_but_only_works_when_opted_in() {
        let mut inner = Inner::default();
        assert!(inner.prepare_app_grant("ordinary", "main", "/repo"));
        let token = inner.app_grants["ordinary"].token.clone();
        inner.active.insert(
            "ordinary".into(),
            ActiveTurn {
                window: "main".into(),
                cwd: "/repo".into(),
                app_allowed: false,
            },
        );
        assert!(request_grant(&inner, "app", &token, None).is_err());
        assert!(inner.prepare_app_grant("ordinary", "main", "/repo"));
        assert_eq!(inner.app_grants["ordinary"].token, token);
        inner.grants.insert(
            "ordinary".into(),
            Grant {
                window: "main".into(),
                session: "ordinary".into(),
                cwd: "/repo".into(),
                token: "control-token".into(),
            },
        );
        assert!(!inner.prepare_app_grant("ordinary", "main", "/repo"));
        inner.active.get_mut("ordinary").unwrap().app_allowed = true;
        assert!(request_grant(&inner, "app", &token, None).is_err());
        inner.grants.remove("ordinary");
        assert!(inner.prepare_app_grant("ordinary", "main", "/repo"));
        assert_eq!(inner.app_grants["ordinary"].token, token);
        inner.active.get_mut("ordinary").unwrap().app_allowed = true;
        assert!(request_grant(&inner, "app", &token, None).is_ok());
        inner.active.remove("ordinary");
        assert!(request_grant(&inner, "app", &token, None).is_err());
    }
    #[cfg(not(windows))]
    #[test]
    fn comparison_keys_preserve_posix_case() {
        assert_eq!(comparison_path(Path::new("/tmp/Foo")), "/tmp/Foo");
        assert_ne!(
            comparison_path(Path::new("/tmp/Foo")),
            comparison_path(Path::new("/tmp/foo"))
        );
    }

    #[test]
    fn workers_get_distinct_private_scratch_and_matching_temp_environment() {
        let first = create_worker_scratch().unwrap();
        let second = create_worker_scratch().unwrap();
        assert_ne!(first, second);
        assert!(first.is_absolute());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&first).unwrap().permissions().mode() & 0o777,
                0o700
            );
        }
        let mut cmd = Command::new("unused");
        configure_worker_scratch(&mut cmd, &first);
        for key in ["TMPDIR", "TMP", "TEMP"] {
            assert!(cmd
                .get_envs()
                .any(|(name, value)| name == key && value == Some(first.as_os_str())));
        }
        let new_file = first.join("new/helper.py");
        assert_eq!(
            control_write_path(new_file.to_string_lossy().into_owned()).unwrap(),
            new_file.to_string_lossy().replace('\\', "/")
        );
        assert!(control_write_path("relative.py".into()).is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&second, first.join("escape")).unwrap();
            let resolved = control_write_path(
                first
                    .join("escape/helper.py")
                    .to_string_lossy()
                    .into_owned(),
            )
            .unwrap();
            assert_eq!(resolved, second.join("helper.py").to_string_lossy());
            std::os::unix::fs::symlink(first.join("missing"), first.join("dangling")).unwrap();
            assert!(control_write_path(
                first
                    .join("dangling/helper.py")
                    .to_string_lossy()
                    .into_owned()
            )
            .is_err());
        }
        std::fs::remove_dir_all(first).unwrap();
        std::fs::remove_dir_all(second).unwrap();
    }

    #[test]
    fn closing_a_window_releases_ordinary_turns_and_owned_orchestration() {
        let mut inner = Inner::default();
        for (id, window) in [
            ("ordinary", "closing"),
            ("lead", "closing"),
            ("other", "open"),
        ] {
            inner.active.insert(
                id.into(),
                ActiveTurn {
                    window: window.into(),
                    cwd: format!("/{id}"),
                    app_allowed: false,
                },
            );
        }
        for (id, window) in [("lead", "closing"), ("other", "open")] {
            inner.grants.insert(
                id.into(),
                Grant {
                    window: window.into(),
                    session: id.into(),
                    cwd: format!("/{id}"),
                    token: id.into(),
                },
            );
        }
        inner.workers.insert("worker".into(), "lead".into());
        inner.workers.insert("other-worker".into(), "other".into());
        let (reply, response) = mpsc::channel();
        inner.pending.insert(
            "pending".into(),
            Pending {
                window: "closing".into(),
                reply,
            },
        );
        let (reply, other_response) = mpsc::channel();
        inner.pending.insert(
            "other-pending".into(),
            Pending {
                window: "open".into(),
                reply,
            },
        );

        assert_eq!(
            inner.close_window("closing"),
            ["lead", "ordinary", "worker"]
        );
        assert_eq!(inner.active.len(), 1);
        assert_eq!(inner.active["other"].window, "open");
        assert_eq!(inner.grants.len(), 1);
        assert!(inner.grants.contains_key("other"));
        assert_eq!(inner.workers.len(), 1);
        assert_eq!(inner.workers["other-worker"], "other");
        assert_eq!(response.try_recv().unwrap()["ok"], false);
        assert!(other_response.try_recv().is_err());
        assert!(inner.pending.contains_key("other-pending"));
        assert!(inner.close_window("closing").is_empty());
    }

    #[test]
    fn scopes_reject_escape_and_resolve_new_files() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&root).unwrap();
        assert!(resolve_scope(&root, "../escape").is_err());
        assert!(resolve_scope(&root, "/absolute").is_err());
        assert!(control_scopes(
            root.to_string_lossy().into_owned(),
            vec!["../escape".into()]
        )
        .unwrap_err()
        .contains("Invalid write scope \"../escape\""));
        assert!(resolve_scope(&root, "src/new.ts")
            .unwrap()
            .ends_with("/src/new.ts"));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(std::env::temp_dir(), root.join("outside")).unwrap();
            assert!(resolve_scope(&root, "outside/file").is_err());
        }
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn checkout_reservations_include_nested_folders() {
        assert!(paths_overlap("/repo", "/repo/src"));
        assert!(paths_overlap("/repo/src", "/repo"));
        assert!(!paths_overlap("/repo", "/repo2"));
    }
}
