//! Native surfaces (browser, phone) and the host events they follow.

use super::*;

pub(super) fn surface_event(app: &AppHandle, event: &str, data: &str) {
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

pub(super) fn base_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join(DATA_DIR))
        .map_err(|_| "No app data folder".into())
}

pub(super) fn enabled(app: &AppHandle) -> bool {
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
