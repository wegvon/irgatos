//! The Mac side of the remote Browser bridge: an agent on a connected host
//! asks for a `browser.*` action, the host pushes it over the open chat's
//! event stream, and the chat runs it here through `browser_agent` (with all
//! of its guards) before answering the host with `browser.resolve`.
//!
//! Nothing but the Browser's own agent actions is ever run for a host.
use base64::Engine as _;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{AppHandle, Manager, WebviewWindow};

use crate::remote::RemoteConnections;

const MAX_INPUT_BYTES: usize = 64 * 1024;
const RESOLVE_TIMEOUT: Duration = Duration::from_secs(30);

/// Only the Browser's agent actions, checked before anything runs.
fn check(action: &str, request_id: &str, input: &Value) -> Result<(), String> {
    if !action.starts_with("browser.") || !crate::browser_agent::AGENT_ACTIONS.contains(&action) {
        return Err(format!("{action} is not a browser action"));
    }
    if request_id.is_empty()
        || request_id.len() > 64
        || !request_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err("Invalid browser request ID".into());
    }
    if !input.is_object() || input.to_string().len() > MAX_INPUT_BYTES {
        return Err("Browser input must be a JSON object up to 64 KiB".into());
    }
    Ok(())
}

/// The agent on the host cannot open a path on this Mac: a screenshot goes
/// back as PNG bytes, and the local file is removed once read.
fn portable(action: &str, result: Value, shots: &Path) -> Result<Value, String> {
    if action != "browser.screenshot" {
        return Ok(result);
    }
    let Value::Object(mut map) = result else {
        return Ok(result);
    };
    let Some(path) = map.remove("path") else {
        return Ok(Value::Object(map));
    };
    let path = PathBuf::from(path.as_str().ok_or("Invalid screenshot path")?);
    if path.parent() != Some(shots) {
        return Err("Invalid screenshot path".into());
    }
    let png = std::fs::read(&path).map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(&path);
    map.insert(
        "pngBase64".into(),
        base64::engine::general_purpose::STANDARD.encode(png).into(),
    );
    Ok(Value::Object(map))
}

/// Runs one host browser request in this chat's window and reports the
/// outcome to the host. Errors of the action go to the agent, not here.
#[tauri::command]
pub async fn remote_browser_run(
    app: AppHandle,
    window: WebviewWindow,
    machine_id: String,
    session_id: String,
    request_id: String,
    action: String,
    input: Value,
) -> Result<(), String> {
    let label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let outcome = check(&action, &request_id, &input).and_then(|()| {
            // One driver key per remote chat, so two chats never share a page.
            let driver = format!("remote:{machine_id}:{session_id}");
            let result =
                crate::browser_agent::agent_action(&app, &driver, &label, &action, &input)?;
            portable(
                &action,
                result,
                &std::env::temp_dir().join("irgatos-browser-shots"),
            )
        });
        let mut params = json!({ "sessionId": session_id, "requestId": request_id });
        match outcome {
            Ok(result) => params["result"] = result,
            Err(error) => params["error"] = error.into(),
        }
        let state = app.state::<RemoteConnections>();
        crate::remote::request_timeout(
            &app,
            &state,
            &machine_id,
            "browser.resolve",
            params,
            RESOLVE_TIMEOUT,
        )
        .map(|_| ())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_browser_actions_run_for_a_host() {
        let input = json!({});
        assert!(check("browser.read", "a-1", &input).is_ok());
        assert!(check("browser.eval", "a-1", &input).is_ok());
        for action in [
            "secrets.list",
            "secrets.login",
            "computer.click",
            "tools.run",
            "browser.nope",
            "browser",
        ] {
            assert!(check(action, "a-1", &input).is_err(), "{action}");
        }
        assert!(check("browser.read", "", &input).is_err());
        assert!(check("browser.read", "../x", &input).is_err());
        assert!(check("browser.read", "a-1", &json!([])).is_err());
        let big = json!({ "text": "x".repeat(MAX_INPUT_BYTES) });
        assert!(check("browser.type", "a-1", &big).is_err());
    }

    #[test]
    fn a_screenshot_travels_as_bytes_and_leaves_no_file() {
        let dir = std::env::temp_dir().join(format!("irgat-remote-shot-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("page-1.png");
        std::fs::write(&file, b"png").unwrap();
        let result = json!({ "path": file.to_string_lossy(), "width": 3 });
        let out = portable("browser.screenshot", result, &dir).unwrap();
        assert_eq!(out, json!({ "pngBase64": "cG5n", "width": 3 }));
        assert!(!file.exists());
        // A path outside the screenshot folder is never read.
        let outside = json!({ "path": "/etc/hosts" });
        assert!(portable("browser.screenshot", outside, &dir).is_err());
        // Other actions pass through untouched.
        let read = json!({ "path": "/etc/hosts" });
        assert_eq!(portable("browser.read", read.clone(), &dir).unwrap(), read);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
