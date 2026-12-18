//! Team Portal (Personel Erişim Kapısı): a staff web page, apart from Boss's
//! own Web Access, that shows each staff member only the Irgats Boss gave
//! them, behind a per-member access code.
//!
//! It serves on 127.0.0.1 only and is published through Boss's permanent
//! Cloudflare Tunnel. Every call is checked here (session, member still
//! active, Irgat allowed, chat owned, daily quota) before it is relayed to
//! the main window as a `team-portal:request` event, answered with
//! `team_portal_reply`. The server and tunnel run on their own threads and
//! process, so nothing here can stall the 24/7 agent core.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

mod api;
mod config;
mod http;
#[cfg(test)]
mod http_tests;
mod limiter;
mod portal;
mod store;
#[cfg(test)]
mod store_tests;
#[cfg(test)]
mod tests;
mod tunnel;

use config::{config_view, save_config, ConfigInput, ConfigView};
use portal::{lock, Portal, Refusal};
use store::{MemberInput, MemberView};

const EVENT: &str = "team-portal:request";
const WINDOW: &str = "main";
const REPLY_TIMEOUT: Duration = Duration::from_secs(20);
/// A new chat answers once its first turn is accepted.
const CREATE_REPLY_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_KIND: usize = 64;

type Pending = Arc<Mutex<HashMap<String, mpsc::Sender<Value>>>>;

pub struct TeamPortal {
    portal: Arc<Portal>,
    server: Mutex<Option<http::Running>>,
    error: Mutex<Option<String>>,
    /// Held across a whole start or stop, so two cannot interleave.
    lifecycle: Mutex<()>,
    tunnel: tunnel::Tunnel,
    pending: Pending,
}

/// Relays to the main window and waits, at most a bounded time, for its reply.
struct AppBridge {
    app: AppHandle,
    pending: Pending,
}

impl api::Bridge for AppBridge {
    fn relay(&self, action: &str, input: Value) -> Result<Value, Refusal> {
        let id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = mpsc::channel();
        lock(&self.pending).insert(id.clone(), tx);
        let delivered = self.app.get_webview_window(WINDOW).is_some()
            && self
                .app
                .emit_to(
                    WINDOW,
                    EVENT,
                    json!({"id": id, "action": action, "input": input}),
                )
                .is_ok();
        let timeout = if action == "team.createChat" {
            CREATE_REPLY_TIMEOUT
        } else {
            REPLY_TIMEOUT
        };
        let reply = if delivered {
            rx.recv_timeout(timeout).ok()
        } else {
            None
        };
        lock(&self.pending).remove(&id);
        let reply = reply.ok_or_else(|| {
            Refusal::new(
                503,
                "Irgatos is not answering right now. Try again shortly.",
            )
        })?;
        if reply.get("ok").and_then(Value::as_bool) == Some(true) {
            return Ok(reply.get("result").cloned().unwrap_or(Value::Null));
        }
        let error = reply
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Request failed");
        Err(Refusal::new(
            422,
            error.chars().take(300).collect::<String>(),
        ))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamPortalStatus {
    enabled: bool,
    running: bool,
    port: u16,
    local_url: String,
    public_url: String,
    error: Option<String>,
    has_tunnel_token: bool,
    /// Where the tunnel's ingress in Cloudflare must point.
    tunnel_service: String,
    tunnel: tunnel::TunnelStatus,
    members: usize,
    active_sessions: usize,
    open_streams: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberWithCode {
    member: MemberView,
    /// Shown once; only its hash is kept.
    code: String,
}

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

impl TeamPortal {
    fn status(&self) -> TeamPortalStatus {
        let config = store::read_config(&self.portal.dir);
        let running = lock(&self.server).as_ref().map(|server| server.port);
        TeamPortalStatus {
            enabled: config.enabled,
            running: running.is_some(),
            port: config.port,
            local_url: format!("http://127.0.0.1:{}/", running.unwrap_or(config.port)),
            public_url: config.public_url,
            error: lock(&self.error).clone(),
            has_tunnel_token: store::has_tunnel_token(&self.portal.dir),
            tunnel_service: format!("http://127.0.0.1:{}", config.port),
            tunnel: self.tunnel.status(),
            members: self.portal.list().len(),
            active_sessions: self.portal.session_count(),
            open_streams: self.portal.events.open(),
        }
    }

    /// Starts the server on the saved port, restarting it if the port changed.
    fn start_server(&self, app: &AppHandle) {
        let _lifecycle = lock(&self.lifecycle);
        let port = store::read_config(&self.portal.dir).port;
        // The server lock is never held across a stop or listen, which wait
        // up to two seconds: status reads stay quick during a restart.
        let old = {
            let mut server = lock(&self.server);
            if server.as_ref().is_some_and(|running| running.port == port) {
                return;
            }
            server.take()
        };
        if let Some(running) = old {
            running.stop();
        }
        let portal = Arc::clone(&self.portal);
        let assets = http::app_assets(app.clone());
        let bridge = AppBridge {
            app: app.clone(),
            pending: Arc::clone(&self.pending),
        };
        let started = http::listen(port, move |request, stop| {
            http::serve(request, &assets, &portal, &bridge, stop)
        });
        match started {
            Ok(running) => {
                *lock(&self.server) = Some(running);
                *lock(&self.error) = None;
            }
            Err(message) => *lock(&self.error) = Some(message),
        }
    }

    fn stop_server(&self) {
        let _lifecycle = lock(&self.lifecycle);
        let running = lock(&self.server).take();
        if let Some(running) = running {
            running.stop();
        }
        *lock(&self.error) = None;
    }

    fn start_tunnel(&self) -> Result<(), String> {
        let token = crate::voice::read_secret(&store::token_path(&self.portal.dir))?
            .ok_or("Add the Cloudflare Tunnel token first")?;
        self.tunnel.start(&token)
    }

    /// Ends the tunnel and the server; called when the app exits.
    pub fn shutdown(&self) {
        self.tunnel.stop();
        self.stop_server();
    }
}

/// Never fails setup: a portal that cannot start records why and waits.
pub fn init(app: &AppHandle) {
    let dir = match data_dir(app) {
        Ok(dir) => dir,
        Err(error) => {
            eprintln!("[team-portal] no data folder: {error}");
            return;
        }
    };
    let host = TeamPortal {
        portal: Arc::new(Portal::open(dir.clone())),
        server: Mutex::default(),
        error: Mutex::default(),
        lifecycle: Mutex::default(),
        tunnel: tunnel::Tunnel::default(),
        pending: Pending::default(),
    };
    app.manage(host);
    let config = store::read_config(&dir);
    if !config.enabled {
        return;
    }
    let app = app.clone();
    let _ = std::thread::Builder::new()
        .name("team-portal-start".into())
        .spawn(move || {
            // The same gate as Start: nothing serves before the page is built.
            let host = app.state::<TeamPortal>();
            if let Err(error) = page_ready(&app) {
                *lock(&host.error) = Some(error);
                return;
            }
            host.start_server(&app);
            if config.auto_start_tunnel && store::has_tunnel_token(&dir) {
                if let Err(error) = host.start_tunnel() {
                    eprintln!("[team-portal] tunnel did not start: {error}");
                }
            }
        });
}

/// Refuses to publish the portal before its page is part of the build:
/// without it the app answers no staff request.
fn page_ready(app: &AppHandle) -> Result<(), String> {
    if http::bundled(app, http::PAGE) {
        Ok(())
    } else {
        Err("The Team Portal page is not built yet. Update Irgatos first.".into())
    }
}

pub fn shutdown(app: &AppHandle) {
    if let Some(host) = app.try_state::<TeamPortal>() {
        host.shutdown();
    }
}

#[tauri::command(async)]
pub fn team_portal_status(host: State<'_, TeamPortal>) -> TeamPortalStatus {
    host.status()
}

#[tauri::command(async)]
pub fn team_portal_config_get(host: State<'_, TeamPortal>) -> ConfigView {
    config_view(&host.portal.dir)
}

#[tauri::command(async)]
pub fn team_portal_config_save(
    app: AppHandle,
    host: State<'_, TeamPortal>,
    input: ConfigInput,
) -> Result<ConfigView, String> {
    if input.enabled == Some(true) {
        page_ready(&app)?;
    }
    let old_port = store::read_config(&host.portal.dir).port;
    let config = save_config(&host.portal.dir, input)?;
    if !config.enabled {
        // Off means off: nothing listens and nothing is published.
        host.tunnel.stop();
        host.stop_server();
        return Ok(config_view(&host.portal.dir));
    }
    let running = lock(&host.server).is_some();
    if running || page_ready(&app).is_ok() {
        // Starts it when on but not running, or picks up a new port.
        host.start_server(&app);
        if let Some(error) = lock(&host.error).clone() {
            return Err(error);
        }
    }
    if config.auto_start_tunnel
        && !host.tunnel.active()
        && lock(&host.server).is_some()
        && store::has_tunnel_token(&host.portal.dir)
    {
        host.start_tunnel()?;
    } else if config.port != old_port && host.tunnel.active() {
        // Reconnects so its status reflects the new port; Boss points the
        // Cloudflare ingress at `tunnelService`.
        host.start_tunnel()?;
    }
    Ok(config_view(&host.portal.dir))
}

#[tauri::command(async)]
pub fn team_portal_start(
    app: AppHandle,
    host: State<'_, TeamPortal>,
) -> Result<TeamPortalStatus, String> {
    page_ready(&app)?;
    save_config(
        &host.portal.dir,
        ConfigInput {
            enabled: Some(true),
            ..ConfigInput::default()
        },
    )?;
    host.start_server(&app);
    if let Some(error) = lock(&host.error).clone() {
        return Err(error);
    }
    if store::has_tunnel_token(&host.portal.dir) {
        host.start_tunnel()?;
    }
    Ok(host.status())
}

#[tauri::command(async)]
pub fn team_portal_stop(host: State<'_, TeamPortal>) -> Result<TeamPortalStatus, String> {
    save_config(
        &host.portal.dir,
        ConfigInput {
            enabled: Some(false),
            ..ConfigInput::default()
        },
    )?;
    host.tunnel.stop();
    host.stop_server();
    Ok(host.status())
}

#[tauri::command(async)]
pub fn team_portal_tunnel_start(
    app: AppHandle,
    host: State<'_, TeamPortal>,
) -> Result<TeamPortalStatus, String> {
    page_ready(&app)?;
    host.start_tunnel()?;
    Ok(host.status())
}

#[tauri::command(async)]
pub fn team_portal_tunnel_stop(host: State<'_, TeamPortal>) -> TeamPortalStatus {
    host.tunnel.stop();
    host.status()
}

#[tauri::command(async)]
pub fn team_portal_members_list(host: State<'_, TeamPortal>) -> Vec<MemberView> {
    host.portal.list()
}

#[tauri::command(async)]
pub fn team_portal_member_create(
    host: State<'_, TeamPortal>,
    input: MemberInput,
) -> Result<MemberWithCode, String> {
    let (member, code) = host.portal.create(input)?;
    Ok(MemberWithCode { member, code })
}

#[tauri::command(async)]
pub fn team_portal_member_update(
    host: State<'_, TeamPortal>,
    id: String,
    input: MemberInput,
) -> Result<MemberView, String> {
    host.portal.update(&id, input)
}

#[tauri::command(async)]
pub fn team_portal_member_rotate_code(
    host: State<'_, TeamPortal>,
    id: String,
) -> Result<MemberWithCode, String> {
    let (member, code) = host.portal.rotate(&id)?;
    Ok(MemberWithCode { member, code })
}

#[tauri::command(async)]
pub fn team_portal_member_revoke(
    host: State<'_, TeamPortal>,
    id: String,
) -> Result<MemberView, String> {
    host.portal.revoke(&id)
}

#[tauri::command(async)]
pub fn team_portal_member_delete(host: State<'_, TeamPortal>, id: String) -> Result<(), String> {
    host.portal.delete(&id)
}

#[tauri::command]
pub fn team_portal_reply(
    window: WebviewWindow,
    host: State<'_, TeamPortal>,
    id: String,
    response: Value,
) {
    if window.label() != WINDOW {
        return;
    }
    if let Some(reply) = lock(&host.pending).remove(&id) {
        let _ = reply.send(response);
    }
}

pub(crate) fn valid_kind(kind: &str) -> bool {
    !kind.is_empty()
        && kind.len() <= MAX_KIND
        && kind
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// Tells only `member_ids`' open pages that `kind` changed; how many heard.
#[tauri::command]
pub fn team_portal_notify(
    window: WebviewWindow,
    host: State<'_, TeamPortal>,
    member_ids: Vec<String>,
    kind: String,
) -> Result<usize, String> {
    if window.label() != WINDOW {
        return Ok(0);
    }
    if !valid_kind(&kind) {
        return Err("Invalid event kind".into());
    }
    Ok(host
        .portal
        .events
        .notify(&member_ids, &json!({"type": kind}).to_string()))
}

/// The local path of `upload_id`, only if `member_id` uploaded it.
#[tauri::command(async)]
pub fn team_portal_read_upload(
    host: State<'_, TeamPortal>,
    member_id: String,
    upload_id: String,
) -> Result<String, String> {
    api::find_upload(&host.portal.uploads, &member_id, &upload_id)
        .map(|path| path.to_string_lossy().into_owned())
        .ok_or_else(|| "Upload not found".into())
}
