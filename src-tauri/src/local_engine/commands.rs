//! App startup, window hooks and the Tauri commands.

use super::*;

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

pub(super) fn local_method(method: &str) -> bool {
    // The token is this process's, not a paired device's.
    // Copying a project onto this Mac's own host is never needed.
    method != "devices.revokeSelf"
        && !method.starts_with("projects.copy")
        && remote::supported_remote_method(method)
}

pub(super) fn require_enabled(app: &AppHandle) -> Result<(), String> {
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

pub(super) fn valid_stream_id(stream_id: &str) -> bool {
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
