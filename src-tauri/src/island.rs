//! The island: a small panel above every app that says how many chats need
//! the user, are working or have finished, and lets them answer without
//! coming back to Irgatos.
//!
//! Each workspace window publishes its own chats; the island shows them
//! merged. An answer goes back to the window that owns the chat. The island
//! steps away while a workspace window is in front, where the same things
//! are already on screen.

use std::collections::{BTreeMap, HashSet};
use std::panic::AssertUnwindSafe;
use std::sync::Mutex;

use serde_json::{json, Value};
use tauri::{
    AppHandle, Emitter, EventTarget, LogicalSize, Manager, PhysicalPosition, State, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder,
};

use crate::window::{is_workspace_window, workspace_windows, ISLAND_LABEL};

/// To the island: the merged view changed.
const CHANGED: &str = "island_changed";
/// To a workspace window: the user answered one of its chats on the island.
const ACTION: &str = "island_action";
/// The island's size before its page has measured itself.
const WIDTH: f64 = 400.0;
const HEIGHT: f64 = 60.0;
/// Space between the menu bar and the island.
const TOP_GAP: f64 = 6.0;
const MAX_WIDTH: f64 = 720.0;
const MAX_HEIGHT: f64 = 720.0;

#[derive(Default)]
struct Inner {
    enabled: bool,
    /// What each workspace window last published, by its label.
    windows: BTreeMap<String, Value>,
    /// Where the user put the island. Kept here rather than read back from
    /// the window, whose size lags behind a resize and would move the spot a
    /// little each time.
    spot: Option<Spot>,
}

#[derive(Default)]
pub struct IslandState(Mutex<Inner>);

/// Where the island is pinned, in screen pixels. In the upper half of a
/// screen it hangs from its top edge and opens downwards; in the lower half
/// it stands on its bottom edge and opens upwards, so it never opens off the
/// screen.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Spot {
    /// The middle of the island, left to right.
    x: i32,
    /// Its top edge, or its bottom edge when `up`.
    y: i32,
    up: bool,
}

/// A screen as `(x, y, width, height)` in pixels.
type Area = (i32, i32, i32, i32);

/// The top-left corner of an island of this size pinned at `spot`, kept on
/// its screen when one is known.
fn origin(spot: Spot, width: i32, height: i32, area: Option<Area>) -> (i32, i32) {
    let mut x = spot.x - width / 2;
    let mut y = if spot.up { spot.y - height } else { spot.y };
    if let Some((left, top, wide, high)) = area {
        x = x.clamp(left, (left + wide - width).max(left));
        y = y.clamp(top, (top + high - height).max(top));
    }
    (x, y)
}

/// The pin for an island the user dropped at this frame on this screen.
fn spot_of(x: i32, y: i32, width: i32, height: i32, area: Area) -> Spot {
    let up = y + height / 2 > area.1 + area.3 / 2;
    Spot {
        x: x + width / 2,
        y: if up { y + height } else { y },
        up,
    }
}

fn count(snapshot: &Value, key: &str) -> u64 {
    snapshot.get(key).and_then(Value::as_u64).unwrap_or(0)
}

/// One view of every window's chats. A chat two windows both list (a run on
/// another machine) is shown once.
fn merged(windows: &BTreeMap<String, Value>) -> Value {
    let mut seen = HashSet::new();
    let mut items = Vec::new();
    for snapshot in windows.values() {
        for item in snapshot
            .get("items")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let id = item
                .get("sessionId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if !id.is_empty() && seen.insert(id.to_string()) {
                items.push(item.clone());
            }
        }
    }
    let total = |key: &str| {
        windows
            .values()
            .map(|snapshot| count(snapshot, key))
            .sum::<u64>()
    };
    json!({
        "needsYou": total("needsYou"),
        "working": total("working"),
        "finished": total("finished"),
        "items": items,
    })
}

/// The workspace window that listed this chat.
fn owner(windows: &BTreeMap<String, Value>, session_id: &str) -> Option<String> {
    windows
        .iter()
        .find(|(_, snapshot)| {
            snapshot
                .get("items")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .any(|item| item.get("sessionId").and_then(Value::as_str) == Some(session_id))
        })
        .map(|(label, _)| label.clone())
}

/// Whether the island belongs on screen: turned on, a workspace has
/// reported, and none of them is the window the user is looking at.
fn wanted(inner: &Inner) -> bool {
    inner.enabled
        && !inner.windows.is_empty()
        && !inner
            .windows
            .values()
            .any(|snapshot| snapshot.get("focused").and_then(Value::as_bool) == Some(true))
}

fn build(app: &AppHandle) -> Result<WebviewWindow, String> {
    let window =
        WebviewWindowBuilder::new(app, ISLAND_LABEL, WebviewUrl::App("island.html".into()))
            .title("Irgatos island")
            .inner_size(WIDTH, HEIGHT)
            .resizable(false)
            .maximizable(false)
            .minimizable(false)
            .decorations(false)
            .transparent(true)
            .background_color(tauri::window::Color(0, 0, 0, 0))
            // The page draws its own card and shadow on the clear window.
            .shadow(false)
            .always_on_top(true)
            .visible_on_all_workspaces(true)
            .skip_taskbar(true)
            .accept_first_mouse(true)
            .visible(false)
            .focused(false)
            .build()
            .map_err(|e| e.to_string())?;
    // An Objective-C exception must not unwind into Tauri's event loop.
    if let Err(exception) = objc2::exception::catch(AssertUnwindSafe(|| {
        crate::quick_composer::make_panel(&window)
    })) {
        let _ = window.destroy();
        return Err(format!("Could not prepare the island: {exception:?}"));
    }
    let spot = saved_spot(app);
    if let Ok(mut inner) = app.state::<IslandState>().0.lock() {
        inner.spot = spot;
    }
    match spot {
        Some(spot) => pin(app, &window, spot, WIDTH, HEIGHT),
        None => place(app, &window, WIDTH),
    }
    Ok(window)
}

/// Where the user dragged the island to: the middle of its top edge, in
/// screen pixels, kept across restarts.
const SPOT_FILE: &str = "island.json";

fn spot_path(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join(SPOT_FILE))
}

fn area_at(app: &AppHandle, spot: Spot) -> Option<Area> {
    // A bottom edge at the very bottom of a screen is just outside it.
    let y = if spot.up { spot.y - 1 } else { spot.y };
    let monitor = app
        .monitor_from_point(f64::from(spot.x), f64::from(y))
        .ok()
        .flatten()?;
    let (position, size) = (monitor.position(), monitor.size());
    Some((
        position.x,
        position.y,
        size.width as i32,
        size.height as i32,
    ))
}

/// The saved spot, if a screen still shows it (a display may be gone).
fn saved_spot(app: &AppHandle) -> Option<Spot> {
    let raw = std::fs::read_to_string(spot_path(app)?).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    let x = i32::try_from(value.get("x")?.as_i64()?).ok()?;
    let y = i32::try_from(value.get("y")?.as_i64()?).ok()?;
    let spot = match value.get("up").and_then(Value::as_bool) {
        Some(up) => Spot { x, y, up },
        // Saved before the island could open upwards: a top edge. Read it
        // as the small island's frame, to pin it the way it would be now.
        None => {
            let top = Spot { x, y, up: false };
            let area = area_at(app, top)?;
            let scale = app
                .monitor_from_point(f64::from(x), f64::from(y))
                .ok()
                .flatten()
                .map_or(1.0, |monitor| monitor.scale_factor());
            // The small island's window: its bar and the room for a shadow.
            let height = (68.0 * scale).round() as i32;
            let mut spot = spot_of(x, y, 0, height, area);
            spot.x = x;
            spot
        }
    };
    area_at(app, spot).map(|_| spot)
}

/// Puts the island, `width` by `height` points, at its pin. The size is
/// given because a resize just asked for has not reached the window yet.
fn pin(app: &AppHandle, window: &WebviewWindow, spot: Spot, width: f64, height: f64) {
    let scale = window.scale_factor().unwrap_or(1.0);
    let (x, y) = origin(
        spot,
        (width * scale).round() as i32,
        (height * scale).round() as i32,
        area_at(app, spot),
    );
    let _ = window.set_position(PhysicalPosition::new(x, y));
}

/// Top centre of the screen with the menu bar, just under it.
fn place(app: &AppHandle, window: &WebviewWindow, width: f64) {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else { return };
    let area = monitor.work_area();
    let scale = monitor.scale_factor();
    let x = area.position.x + ((f64::from(area.size.width) - width * scale) / 2.0).round() as i32;
    let y = area.position.y + (TOP_GAP * scale).round() as i32;
    let _ = window.set_position(PhysicalPosition::new(x, y));
}

/// Whether Irgatos is the app in front. Main thread only.
fn app_active() -> bool {
    objc2::MainThreadMarker::new()
        .is_some_and(|mtm| objc2_app_kit::NSApplication::sharedApplication(mtm).isActive())
}

/// Brings the island in line with what it should show. Main thread only.
///
/// Making a webview brings its app forward, so the island is made, hidden,
/// only while Irgatos is already in front; from then on it is just shown and
/// hidden. (`macos_background::without_activation` is not used for this: it
/// changes the application's class, and Tao's event dispatch then calls
/// itself instead of AppKit, which crashed the app.)
fn apply(app: &AppHandle) {
    let state = app.state::<IslandState>();
    let (enabled, show, view) = match state.0.lock() {
        Ok(inner) => (inner.enabled, wanted(&inner), merged(&inner.windows)),
        Err(_) => return,
    };
    let existing = app.get_webview_window(ISLAND_LABEL);
    if !enabled {
        if let Some(window) = existing {
            let _ = window.hide();
        }
        return;
    }
    let window = match existing {
        Some(window) => window,
        None if app_active() => match build(app) {
            Ok(window) => window,
            Err(error) => {
                eprintln!("irgat: island: {error}");
                return;
            }
        },
        // It appears the next time the user has been in Irgatos.
        None => return,
    };
    let _ = window.emit_to(EventTarget::webview_window(ISLAND_LABEL), CHANGED, view);
    if !show {
        let _ = window.hide();
        return;
    }
    // In front of other apps, without taking the keyboard from them.
    let _ = objc2::exception::catch(AssertUnwindSafe(|| {
        match crate::macos::ns_window(&window) {
            Some(native) => native.orderFrontRegardless(),
            None => {
                let _ = window.show();
            }
        }
    }));
}

fn refresh(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || apply(&handle));
}

/// A workspace window's chats: `{focused, needsYou, working, finished, items}`.
#[tauri::command]
pub fn island_publish(
    app: AppHandle,
    window: WebviewWindow,
    state: State<IslandState>,
    snapshot: Value,
) -> Result<(), String> {
    if !is_workspace_window(window.label()) {
        return Err("Only a workspace window reports its chats".into());
    }
    {
        let mut inner = state.0.lock().map_err(|_| "Island unavailable")?;
        if inner.windows.get(window.label()) == Some(&snapshot) {
            return Ok(());
        }
        inner.windows.insert(window.label().to_string(), snapshot);
    }
    refresh(&app);
    Ok(())
}

/// Turned on or off in Settings, or from the island itself.
#[tauri::command]
pub fn island_set_enabled(
    app: AppHandle,
    state: State<IslandState>,
    enabled: bool,
) -> Result<(), String> {
    state.0.lock().map_err(|_| "Island unavailable")?.enabled = enabled;
    refresh(&app);
    Ok(())
}

/// What the island shows, for when its page first loads.
#[tauri::command]
pub fn island_state(state: State<IslandState>) -> Result<Value, String> {
    let inner = state.0.lock().map_err(|_| "Island unavailable")?;
    Ok(merged(&inner.windows))
}

/// The island's page measured itself: resize around the top centre.
#[tauri::command]
pub fn island_fit(
    app: AppHandle,
    window: WebviewWindow,
    state: State<IslandState>,
    width: f64,
    height: f64,
) -> Result<(), String> {
    if window.label() != ISLAND_LABEL {
        return Err("Only the island resizes itself".into());
    }
    let width = width.clamp(120.0, MAX_WIDTH);
    let height = height.clamp(32.0, MAX_HEIGHT);
    // It grows and shrinks from its pin: downwards in the upper half of
    // the screen, upwards in the lower half.
    let spot = state.0.lock().map_err(|_| "Island unavailable")?.spot;
    window
        .set_size(LogicalSize::new(width, height))
        .map_err(|e| e.to_string())?;
    match spot {
        Some(spot) => pin(&app, &window, spot, width, height),
        None => place(&app, &window, width),
    }
    Ok(())
}

/// The user dragged the island: remember where to, or with `reset` put it
/// back at the top centre of the screen.
#[tauri::command]
pub fn island_moved(
    app: AppHandle,
    window: WebviewWindow,
    state: State<IslandState>,
    reset: Option<bool>,
) -> Result<(), String> {
    if window.label() != ISLAND_LABEL {
        return Err("Only the island reports its own place".into());
    }
    let path = spot_path(&app).ok_or("No app data folder")?;
    if reset == Some(true) {
        state.0.lock().map_err(|_| "Island unavailable")?.spot = None;
        let _ = std::fs::remove_file(path);
        let width = window
            .outer_size()
            .ok()
            .zip(window.scale_factor().ok())
            .map_or(WIDTH, |(size, scale)| f64::from(size.width) / scale);
        place(&app, &window, width);
        return Ok(());
    }
    let position = window.outer_position().map_err(|e| e.to_string())?;
    let size = window.outer_size().map_err(|e| e.to_string())?;
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .ok_or("The island is not on a screen")?;
    let area = (
        monitor.position().x,
        monitor.position().y,
        monitor.size().width as i32,
        monitor.size().height as i32,
    );
    let spot = spot_of(
        position.x,
        position.y,
        size.width as i32,
        size.height as i32,
        area,
    );
    state.0.lock().map_err(|_| "Island unavailable")?.spot = Some(spot);
    std::fs::write(
        path,
        json!({ "x": spot.x, "y": spot.y, "up": spot.up }).to_string(),
    )
    .map_err(|e| e.to_string())
}

/// Something the user did on the island: `{kind, sessionId, ...}` goes to the
/// window that owns the chat. `open` also brings that window forward, and
/// `app` brings Irgatos forward without choosing a chat.
#[tauri::command]
pub fn island_action(
    app: AppHandle,
    window: WebviewWindow,
    state: State<IslandState>,
    action: Value,
) -> Result<(), String> {
    if window.label() != ISLAND_LABEL {
        return Err("Only the island sends its actions".into());
    }
    let kind = action
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let kind = kind.as_str();
    if !matches!(kind, "open" | "approval" | "question" | "app") {
        return Err(format!("The island has no action {kind}"));
    }
    let target = if kind == "app" {
        workspace_windows(&app).into_iter().next()
    } else {
        let session_id = action
            .get("sessionId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let label = {
            let inner = state.0.lock().map_err(|_| "Island unavailable")?;
            owner(&inner.windows, session_id)
        }
        .ok_or("That chat is no longer open in Irgatos")?;
        app.get_webview_window(&label)
    }
    .ok_or("Irgatos has no window open")?;
    if kind != "app" {
        target
            .emit_to(EventTarget::webview_window(target.label()), ACTION, action)
            .map_err(|e| e.to_string())?;
    }
    if matches!(kind, "open" | "app") {
        let _ = target.unminimize();
        let _ = target.show();
        let _ = target.set_focus();
    }
    Ok(())
}

/// A closed workspace window's chats leave the island.
pub fn window_closed(app: &AppHandle, label: &str) {
    let state = app.state::<IslandState>();
    let removed = state
        .0
        .lock()
        .map(|mut inner| inner.windows.remove(label).is_some())
        .unwrap_or(false);
    if removed {
        refresh(app);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn windows(list: &[(&str, Value)]) -> BTreeMap<String, Value> {
        list.iter()
            .map(|(label, value)| (label.to_string(), value.clone()))
            .collect()
    }

    #[test]
    fn windows_are_merged_and_a_shared_chat_is_shown_once() {
        let all = windows(&[
            (
                "main",
                json!({"needsYou": 1, "working": 2, "finished": 0, "items": [{"sessionId": "a"}, {"sessionId": "r"}]}),
            ),
            (
                "w2",
                json!({"needsYou": 1, "working": 0, "finished": 3, "items": [{"sessionId": "r"}, {"sessionId": "b"}]}),
            ),
        ]);
        let view = merged(&all);
        assert_eq!(view["needsYou"], 2);
        assert_eq!(view["working"], 2);
        assert_eq!(view["finished"], 3);
        let ids: Vec<&str> = view["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["sessionId"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["a", "r", "b"]);
        assert_eq!(owner(&all, "b").as_deref(), Some("w2"));
        assert_eq!(owner(&all, "r").as_deref(), Some("main"));
        assert_eq!(owner(&all, "gone"), None);
    }

    #[test]
    fn it_opens_downwards_at_the_top_of_the_screen_and_upwards_at_the_bottom() {
        let screen: Area = (0, 0, 5120, 1440);
        // Dropped near the top: pinned by its top edge.
        let top = spot_of(2379, 36, 363, 68, screen);
        assert_eq!(
            top,
            Spot {
                x: 2560,
                y: 36,
                up: false
            }
        );
        assert_eq!(origin(top, 363, 68, Some(screen)), (2379, 36));
        assert_eq!(origin(top, 548, 400, Some(screen)).1, 36, "grows downwards");
        // Dropped near the bottom: pinned by its bottom edge.
        let bottom = spot_of(1442, 1365, 363, 68, screen);
        assert_eq!(
            bottom,
            Spot {
                x: 1623,
                y: 1433,
                up: true
            }
        );
        assert_eq!(origin(bottom, 363, 68, Some(screen)), (1442, 1365));
        assert_eq!(
            origin(bottom, 548, 400, Some(screen)),
            (1349, 1033),
            "grows upwards"
        );
        // It never leaves the screen, whatever its size.
        let corner = Spot {
            x: 20,
            y: 1440,
            up: true,
        };
        assert_eq!(origin(corner, 548, 400, Some(screen)), (0, 1040));
        assert_eq!(
            origin(
                Spot {
                    x: 5100,
                    y: 10,
                    up: false
                },
                548,
                2000,
                Some(screen)
            ),
            (4572, 0)
        );
        // A second screen to the left has negative coordinates.
        let left: Area = (-1920, 0, 1920, 1080);
        assert!(spot_of(-1000, 900, 363, 68, left).up);
    }

    #[test]
    fn it_steps_away_while_a_workspace_is_in_front() {
        let mut inner = Inner {
            enabled: true,
            ..Default::default()
        };
        assert!(!wanted(&inner), "nothing has reported yet");
        inner.windows = windows(&[
            ("main", json!({"focused": false})),
            ("w2", json!({"focused": false})),
        ]);
        assert!(wanted(&inner));
        inner.windows.insert("w2".into(), json!({"focused": true}));
        assert!(!wanted(&inner));
        inner.windows.insert("w2".into(), json!({"focused": false}));
        inner.enabled = false;
        assert!(!wanted(&inner));
    }
}
