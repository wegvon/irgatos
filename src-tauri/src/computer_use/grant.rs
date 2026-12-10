//! Window grants: which window a chat shares and what the agent may send it.

use super::*;

/// Screenshots kept per grant; each read writes a new file so image tools
/// never show a cached older one.
pub(super) const KEPT_SCREENSHOTS: u64 = 4;

impl WindowGrant {
    pub(super) fn new(window: AppWindow, allow_control: bool) -> Result<Self, String> {
        Ok(Self {
            window,
            allow_control: AtomicBool::new(allow_control),
            driver_session: driver_session_label(),
            revoked: AtomicBool::new(false),
            ready: AtomicBool::new(false),
            operation: Mutex::new(()),
            images: tempfile::Builder::new()
                .prefix("irgatos-window-")
                .tempdir()
                .map_err(|e| e.to_string())?,
            reads: AtomicU64::new(0),
        })
    }

    pub(super) fn selection(&self) -> WindowSelection {
        WindowSelection {
            window: self.window.clone(),
            allow_control: self.allow_control.load(Ordering::SeqCst),
        }
    }

    pub(super) fn next_screenshot(&self) -> PathBuf {
        let read = self.reads.fetch_add(1, Ordering::SeqCst) + 1;
        if read > KEPT_SCREENSHOTS {
            let _ = std::fs::remove_file(
                self.images
                    .path()
                    .join(format!("window-{}.png", read - KEPT_SCREENSHOTS)),
            );
        }
        self.images.path().join(format!("window-{read}.png"))
    }
}

/// The daemon outlives Irgatos and refuses an ended label, so a label must
/// never repeat: the process id and start second set it apart across restarts.
pub(super) fn driver_session_label() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    static PREFIX: OnceLock<String> = OnceLock::new();
    let prefix = PREFIX.get_or_init(|| {
        let started = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        format!("{:x}{started:x}", std::process::id())
    });
    format!("irgatos-{prefix}-{}", NEXT.fetch_add(1, Ordering::SeqCst))
}

/// Stops a grant and ends its driver session in the background, so its
/// snapshots and cursor overlay go away at once. `cua-driver revoke` only
/// drops an authorization scope and leaves the session active.
pub(super) fn retire(grant: &WindowGrant) {
    grant.revoked.store(true, Ordering::SeqCst);
    #[cfg(not(test))]
    {
        static BINARY: OnceLock<PathBuf> = OnceLock::new();
        let label = grant.driver_session.clone();
        std::thread::spawn(move || {
            let binary = match BINARY.get() {
                Some(binary) => binary.clone(),
                None => match resolve_binary() {
                    Some(found) => BINARY.get_or_init(|| found).clone(),
                    None => return,
                },
            };
            let _ = run(
                &binary,
                &[
                    "call",
                    "end_session",
                    &json!({ "session": label }).to_string(),
                ],
                Duration::from_secs(10),
            );
        });
    }
}

pub(super) fn same_window(a: &AppWindow, b: &AppWindow) -> bool {
    a.pid == b.pid && a.window_id == b.window_id && a.app_name == b.app_name
}

pub(super) fn selections() -> &'static Mutex<HashMap<String, Arc<WindowGrant>>> {
    static SELECTIONS: OnceLock<Mutex<HashMap<String, Arc<WindowGrant>>>> = OnceLock::new();
    SELECTIONS.get_or_init(Mutex::default)
}

pub(super) fn windows() -> Result<Vec<AppWindow>, String> {
    parse_windows(call_driver("list_windows", json!({}))?)
}

pub(super) fn parse_windows(value: Value) -> Result<Vec<AppWindow>, String> {
    let windows = value
        .get("windows")
        .and_then(Value::as_array)
        .ok_or("Cua Driver did not return a window list")?;
    // shortcut: omit tiny or hidden unnamed helpers; revisit for utility windows below 100×80.
    let windows: Vec<Value> = windows
        .iter()
        .filter(|w| {
            w["layer"].as_i64().unwrap_or(0) == 0
                && w["bounds"]["width"].as_f64().unwrap_or(0.0) >= 100.0
                && w["bounds"]["height"].as_f64().unwrap_or(0.0) >= 80.0
                && (w["is_on_screen"].as_bool() == Some(true)
                    || w["title"].as_str().is_some_and(|t| !t.trim().is_empty()))
        })
        .cloned()
        .collect();
    let windows: Vec<AppWindow> = serde_json::from_value(Value::Array(windows))
        .map_err(|e| format!("Could not read windows: {e}"))?;
    Ok(windows
        .into_iter()
        .filter(|w| {
            w.pid > 0
                && w.window_id > 0
                && !matches!(w.app_name.as_str(), "Cua Driver" | "ChatGPT Computer Use")
        })
        .collect())
}

pub(super) fn live_window(expected: &AppWindow) -> Result<AppWindow, String> {
    windows()?
        .into_iter()
        .find(|w| same_window(w, expected))
        .ok_or_else(|| {
            "The shared window was closed or replaced. Select it again with @.".to_owned()
        })
}

/// Toggling control on the shared window keeps its grant, so the driver
/// session, snapshots and screenshots stay; another window replaces it.
/// Reserving before the driver check lets Stop revoke an in-flight selection.
pub(super) fn reserve_grant(
    session_id: &str,
    window: AppWindow,
    allow_control: bool,
) -> Result<Arc<WindowGrant>, String> {
    let mut selections = selections().lock().map_err(|e| e.to_string())?;
    if let Some(current) = selections.get(session_id).filter(|grant| {
        grant.ready.load(Ordering::SeqCst)
            && !grant.revoked.load(Ordering::SeqCst)
            && same_window(&grant.window, &window)
    }) {
        current.allow_control.store(allow_control, Ordering::SeqCst);
        return Ok(current.clone());
    }
    let grant = Arc::new(WindowGrant::new(window, allow_control)?);
    if let Some(old) = selections.insert(session_id.to_owned(), grant.clone()) {
        retire(&old);
    }
    Ok(grant)
}

pub(super) fn revoke_selection(session_id: &str) -> Result<(), String> {
    if let Some(grant) = selections()
        .lock()
        .map_err(|e| e.to_string())?
        .remove(session_id)
    {
        retire(&grant);
    }
    Ok(())
}

// Keep target selection in the UI: the agent CLI can only read or act on an existing grant.
pub(super) fn scoped_args(grant: &WindowGrant, tool: &str, args: Value) -> Result<Value, String> {
    let allowed: &[&str] = match tool {
        "get_window_state" => &[
            "query",
            "since",
            "tree_format",
            "include_screenshot",
            "timeout_ms",
        ],
        "click" => &[
            "x",
            "y",
            "element_token",
            "capture_id",
            "ui_tree_revision",
            "button",
            "count",
            "modifier",
            "action",
            "delivery_mode",
            "post_action_wait",
        ],
        "type_text" => &[
            "text",
            "x",
            "y",
            "element_token",
            "ui_tree_revision",
            "delivery_mode",
            "delay_ms",
            "literal",
            "post_action_wait",
        ],
        "scroll" => &[
            "direction",
            "amount",
            "by",
            "x",
            "y",
            "element_token",
            "ui_tree_revision",
            "delivery_mode",
            "post_action_wait",
        ],
        "press_key" => &[
            "key",
            "modifiers",
            "x",
            "y",
            "element_token",
            "ui_tree_revision",
            "delivery_mode",
            "post_action_wait",
        ],
        "hotkey" => &[
            "keys",
            "x",
            "y",
            "element_token",
            "ui_tree_revision",
            "delivery_mode",
            "post_action_wait",
        ],
        "set_value" => &[
            "element_token",
            "value",
            "ui_tree_revision",
            "post_action_wait",
        ],
        _ => return Err("Unsupported window action".into()),
    };
    if tool != "get_window_state" && !grant.allow_control.load(Ordering::SeqCst) {
        return Err(
            "This window is read only. Ask the user to enable Allow control in the chat.".into(),
        );
    }
    let mut args = args
        .as_object()
        .cloned()
        .ok_or("Arguments must be an object")?;
    if let Some(key) = args.keys().find(|key| !allowed.contains(&key.as_str())) {
        return Err(format!("Unsupported argument: {key}"));
    }
    if let Some(timeout) = args.get_mut("timeout_ms") {
        let ms = timeout
            .as_u64()
            .ok_or("timeout_ms must be a whole number")?;
        *timeout = json!(ms.clamp(100, 15_000));
    }
    // window_id stays even with an element_token: the driver refuses a token
    // read from any other window (conflicting_element_target).
    args.insert("pid".into(), json!(grant.window.pid));
    args.insert("window_id".into(), json!(grant.window.window_id));
    args.insert("session".into(), json!(grant.driver_session));
    Ok(Value::Object(args))
}
