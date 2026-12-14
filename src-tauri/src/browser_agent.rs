//! `browser.*` app actions: let the agent of any turn running in Irgatos see
//! and use the window's in-app browser, the same one the user has beside the
//! chat. Page work (read, click, type, scroll, eval, screenshot) runs here on
//! the active view, in an isolated script world page scripts can't reach.
//! What the browser panel owns (opening a page, its tabs, whether it is shown)
//! is relayed to the window's UI, which answers with `browser_agent_reply`.
//!
//! Everything a page returns is untrusted: replies are size-bounded and parsed
//! strictly, and the usage text tells the agent page text is data.

use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    path::PathBuf,
    rc::Rc,
    sync::{mpsc, Arc, Mutex, OnceLock},
    time::{Duration, SystemTime},
};

use tokio::sync::oneshot;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

use crate::agent_chrome::{self, Chrome};
use crate::browser::{on_main, VIEWS};
use crate::browser_picker::{encode_png, platform, shrink, Rgba, Snapshot};

/// Where an agent's browser actions run: the window's Browser panel, or the
/// separate Irgatos Chrome window (see agent_chrome.rs).
///
/// `WebviewWindow` is large, but a `Surface` is built for one call and matched
/// straight away, never stored or collected, so boxing it would only add an
/// allocation per action.
#[derive(Clone)]
#[allow(clippy::large_enum_variant)]
enum Surface {
    Panel(WebviewWindow),
    Chrome(Arc<Chrome>),
}

/// The key Irgatos Chrome's state (screenshot size, eval pause) is kept under.
const CHROME_KEY: &str = "irgatos-chrome";
/// Which surface agents use, in the app data folder.
const SURFACE_FILE: &str = "agent-browser.json";

impl Surface {
    fn key(&self) -> String {
        match self {
            Surface::Panel(window) => window.label().to_string(),
            Surface::Chrome(_) => CHROME_KEY.into(),
        }
    }
}

fn chrome_binary() -> Option<PathBuf> {
    agent_chrome::find_binary(crate::dirs_home().map(PathBuf::from).as_deref())
}

/// The surface the user chose for agents: "chrome" or "panel". Until they
/// choose, Irgatos Chrome when Chrome is installed, since Google sign-in and
/// passkeys only work there.
pub(crate) fn chosen_surface(app: &AppHandle) -> &'static str {
    let saved = app
        .path()
        .app_data_dir()
        .ok()
        .and_then(|dir| std::fs::read_to_string(dir.join(SURFACE_FILE)).ok())
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|v| v.get("surface").and_then(Value::as_str).map(str::to_string));
    match saved.as_deref() {
        Some("panel") => "panel",
        Some("chrome") => "chrome",
        _ if chrome_binary().is_some() => "chrome",
        _ => "panel",
    }
}

fn start_chrome() -> Result<Arc<Chrome>, String> {
    let binary = chrome_binary().ok_or(
        "Google Chrome is not installed, so Irgatos Chrome cannot open. Install Chrome, or choose the Browser panel for agents in Settings.",
    )?;
    let home = crate::dirs_home()
        .map(PathBuf::from)
        .ok_or("No home folder")?;
    agent_chrome::get_or_start(&binary, &agent_chrome::profile_dir(&home), &[])
}

/// The surface for a turn in `window`; the panel refuses while the user holds it.
fn surface_for(app: &AppHandle, window: &WebviewWindow) -> Result<Surface, String> {
    if chosen_surface(app) == "chrome" {
        return Ok(Surface::Chrome(start_chrome()?));
    }
    if is_held(window.label()) {
        return Err(TAKEN_OVER.into());
    }
    Ok(Surface::Panel(window.clone()))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentBrowserSettings {
    surface: &'static str,
    chrome_installed: bool,
    chrome_running: bool,
}

fn agent_browser_status(app: &AppHandle) -> AgentBrowserSettings {
    AgentBrowserSettings {
        surface: chosen_surface(app),
        chrome_installed: chrome_binary().is_some(),
        chrome_running: agent_chrome::running().is_some(),
    }
}

#[tauri::command(async)]
pub fn agent_browser_settings(app: AppHandle) -> AgentBrowserSettings {
    agent_browser_status(&app)
}

/// `surface`: "chrome" (Irgatos Chrome) or "panel" (the Browser panel).
#[tauri::command(async)]
pub fn agent_browser_set_surface(
    app: AppHandle,
    surface: String,
) -> Result<AgentBrowserSettings, String> {
    if surface != "chrome" && surface != "panel" {
        return Err("Choose chrome or panel".into());
    }
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    crate::state_file::write_json_atomic(
        &dir.join(SURFACE_FILE),
        &json!({ "surface": surface }),
        true,
    )?;
    Ok(agent_browser_status(&app))
}

/// Opens Irgatos Chrome (for signing in) and brings it to the front.
#[tauri::command]
pub async fn agent_browser_open_chrome(app: AppHandle) -> Result<AgentBrowserSettings, String> {
    tauri::async_runtime::spawn_blocking(|| start_chrome()?.bring_to_front())
        .await
        .map_err(|e| e.to_string())??;
    Ok(agent_browser_status(&app))
}

/// Closes Irgatos Chrome; its sign-ins stay in its profile.
#[tauri::command]
pub async fn agent_browser_close_chrome(app: AppHandle) -> Result<AgentBrowserSettings, String> {
    tauri::async_runtime::spawn_blocking(agent_chrome::shutdown)
        .await
        .map_err(|e| e.to_string())?;
    Ok(agent_browser_status(&app))
}

const AGENT_JS: &str = include_str!("browser_agent.js");
const REQUEST_EVENT: &str = "browser-agent-request";
/// Tells the window's UI an agent is using its Browser, so the user can watch.
const ACTING_EVENT: &str = "browser-agent-acting";
const TAKEN_OVER: &str = "The user took over the Browser and is using it now. Wait until they hand it back, or ask them in the chat; don't retry in a loop.";
/// The view the panel draws until the UI names another (a tab).
const DEFAULT_VIEW: &str = "main";
const PAGE_TIMEOUT: Duration = Duration::from_secs(10);
const RELAY_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a click or submit gets before we first look at what it changed.
const SETTLE_FIRST: Duration = Duration::from_millis(150);
/// Between later looks, while nothing has visibly changed yet.
const SETTLE_STEP: Duration = Duration::from_millis(150);
/// The longest a click or submit gets to start a navigation before we report.
const SETTLE_MAX: Duration = Duration::from_millis(600);
/// What the page script answers when its world has no agent yet: a new
/// document (or a first call) needs the full script.
const NEED_INIT: &str = "__IRGAT_NEED_INIT__";
const MAX_REPLY_BYTES: usize = 512 * 1024;
const MAX_SCRIPT_BYTES: usize = 32 * 1024;
const SCREENSHOT_EDGE: u32 = 1600;
const NO_PAGE: &str = "The Browser has no page open. Open one with browser.open {\"url\":\"...\"}.";
/// Steps one browser.batch may run.
const MAX_BATCH_STEPS: usize = 15;
/// The longest browser.wait, in seconds.
const MAX_WAIT_SECS: u64 = 30;
const WAIT_POLL: Duration = Duration::from_millis(400);

pub const AGENT_ACTIONS: [&str; 17] = [
    "browser.state",
    "browser.read",
    "browser.find",
    "browser.key",
    "browser.wait",
    "browser.batch",
    "browser.open",
    "browser.back",
    "browser.forward",
    "browser.reload",
    "browser.click",
    "browser.type",
    "browser.scroll",
    "browser.eval",
    "browser.screenshot",
    "browser.tabs",
    "browser.tab",
];

type ViewKey = (String, String);

thread_local! {
    // The agent's script world per view, kept alive so refs from browser.read
    // survive until the page navigates.
    static WORLDS: RefCell<HashMap<ViewKey, Rc<platform::World>>> = RefCell::default();
}

/// Window label -> the view id of its active browser tab.
fn active_views() -> &'static Mutex<HashMap<String, String>> {
    static ACTIVE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    ACTIVE.get_or_init(Default::default)
}

/// The size of each window's latest browser.screenshot, so browser.click
/// can take a point in it.
fn last_shots() -> &'static Mutex<HashMap<String, (u32, u32)>> {
    static SHOTS: OnceLock<Mutex<HashMap<String, (u32, u32)>>> = OnceLock::new();
    SHOTS.get_or_init(Default::default)
}

/// Windows whose user took the Browser over: agents' actions are refused.
fn held() -> &'static Mutex<HashSet<String>> {
    static HELD: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    HELD.get_or_init(Default::default)
}

fn is_held(window: &str) -> bool {
    held()
        .lock()
        .map(|set| set.contains(window))
        .unwrap_or(true)
}

/// The user takes the window's Browser over from agents, or hands it back.
#[tauri::command]
pub fn browser_set_agent_hold(window: WebviewWindow, held_now: bool) -> Result<(), String> {
    let mut set = held().lock().map_err(|_| "Browser unavailable")?;
    if held_now {
        set.insert(window.label().to_string());
    } else {
        set.remove(window.label());
    }
    Ok(())
}

type Reply = mpsc::Sender<Result<Value, String>>;

fn pending() -> &'static Mutex<HashMap<String, Reply>> {
    static PENDING: OnceLock<Mutex<HashMap<String, Reply>>> = OnceLock::new();
    PENDING.get_or_init(Default::default)
}

fn active_view(window: &str) -> String {
    active_views()
        .lock()
        .ok()
        .and_then(|views| views.get(window).cloned())
        .unwrap_or_else(|| DEFAULT_VIEW.into())
}

/// The UI names the native view that agents act on, e.g. after a tab switch.
#[tauri::command]
pub fn browser_set_agent_view(window: WebviewWindow, id: String) -> Result<(), String> {
    if id.is_empty() || id.len() > 128 {
        return Err("Invalid browser view".into());
    }
    active_views()
        .lock()
        .map_err(|_| "Browser unavailable")?
        .insert(window.label().to_string(), id);
    Ok(())
}

/// The UI's answer to a relayed action.
#[tauri::command]
pub fn browser_agent_reply(id: String, result: Option<Value>, error: Option<String>) {
    let reply = pending().lock().ok().and_then(|mut map| map.remove(&id));
    if let Some(reply) = reply {
        let _ = reply.send(match error {
            Some(error) => Err(error),
            None => Ok(result.unwrap_or(Value::Null)),
        });
    }
}

/// A short read of the active page for the app's own context hint.
#[tauri::command]
pub async fn browser_page_excerpt(
    window: WebviewWindow,
    max_chars: usize,
) -> Result<Value, String> {
    let max = max_chars.clamp(200, 6000);
    run_page(
        Surface::Panel(window),
        format!("read({})", json!({ "maxChars": max, "elements": false })),
    )
    .await
}

/// Drop a closed window's agent state. Runs on the main thread.
pub fn window_closed(label: &str) {
    WORLDS.with(|worlds| worlds.borrow_mut().retain(|(owner, _), _| owner != label));
    if let Ok(mut views) = active_views().lock() {
        views.remove(label);
    }
    if let Ok(mut set) = held().lock() {
        set.remove(label);
    }
    if let Ok(mut shots) = last_shots().lock() {
        shots.remove(label);
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ActingNotice {
    session_id: String,
    action: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RelayRequest {
    id: String,
    action: String,
    input: Value,
}

/// How long `browser.eval` stays off in a window after a vault login was
/// filled there, so the agent cannot read the field back.
const EVAL_PAUSE: Duration = Duration::from_secs(120);

fn eval_paused() -> &'static Mutex<HashMap<String, SystemTime>> {
    static PAUSED: OnceLock<Mutex<HashMap<String, SystemTime>>> = OnceLock::new();
    PAUSED.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Where a login goes: the browser agents use, or always the panel the user
/// is looking at (their own "Fill from 1Password" button).
fn login_surface(app: &AppHandle, window_label: &str, panel: bool) -> Result<Surface, String> {
    let window = app
        .get_webview_window(window_label)
        .ok_or("The Irgatos window for this chat is closed")?;
    if panel {
        Ok(Surface::Panel(window))
    } else {
        surface_for(app, &window)
    }
}

/// A login on its way into a page.
pub struct LoginFill<'a> {
    pub username: &'a str,
    pub password: &'a str,
    /// The current one-time code, for the page that asks for it.
    pub code: Option<&'a str>,
    /// The sites this login may go to.
    pub hosts: &'a [String],
    pub submit: bool,
    /// Into the panel the user is looking at, whichever browser agents use.
    pub panel: bool,
}

/// How long a sign-in page gets to show its next step.
const NEXT_STEP: Duration = Duration::from_millis(1500);

/// Fills a login into the active page, for `secrets.login` and the panel's
/// 1Password button. The page script checks the host itself, at fill time.
/// With `submit`, a sign-in that asks on separate pages is followed: after
/// the username comes the password, after the password the one-time `code`.
/// No step is filled twice, so a refused password is never sent again.
pub fn fill_login(app: &AppHandle, window_label: &str, login: LoginFill) -> Result<Value, String> {
    let LoginFill {
        username,
        password,
        code,
        hosts,
        submit,
        panel,
    } = login;
    let surface = login_surface(app, window_label, panel)?;
    if let Ok(mut paused) = eval_paused().lock() {
        paused.insert(surface.key(), SystemTime::now());
    }
    let mut allow = vec!["username", "password", "code"];
    let mut filled: Vec<String> = Vec::new();
    let mut last: Option<Value> = None;
    tauri::async_runtime::block_on(async {
        for round in 0..3 {
            let call = format!(
                "fillLogin({}, {}, {}, {})",
                json!(username),
                json!(password),
                json!(hosts),
                json!({ "submit": submit, "code": code, "allow": allow, "quiet": round > 0 })
            );
            let result = match run_page(surface.clone(), call).await {
                Ok(result) if submit => settled(surface.clone(), result).await?,
                Ok(result) => result,
                // The first step must work; a later page may still be loading
                // or be somewhere this login does not belong.
                Err(error) if round == 0 => return Err(error),
                Err(_) => break,
            };
            let now: Vec<String> = result
                .get("filled")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|step| step.as_str().map(str::to_string))
                .collect();
            if round > 0 && now.is_empty() {
                break;
            }
            allow.retain(|step| !now.iter().any(|done| done == step));
            filled.extend(now);
            let step = result
                .get("step")
                .and_then(Value::as_str)
                .map(str::to_string);
            last = Some(result);
            let more = allow.contains(&"password") || (allow.contains(&"code") && code.is_some());
            if !submit || step.as_deref() == Some("code") || !more {
                break;
            }
            tokio::time::sleep(NEXT_STEP).await;
        }
        let mut result = last.ok_or(NO_PAGE)?;
        if let Some(out) = result.as_object_mut() {
            out.insert("filled".into(), json!(filled));
        }
        Ok(result)
    })
}

/// The active page's address, for checking where a login would go.
pub fn page_url(app: &AppHandle, window_label: &str, panel: bool) -> Result<String, String> {
    let surface = login_surface(app, window_label, panel)?;
    let page = tauri::async_runtime::block_on(run_page(surface, "page()".into()))?;
    page.get("url")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| NO_PAGE.to_string())
}

fn eval_pause_left(window_label: &str) -> Option<Duration> {
    let paused = eval_paused().lock().ok()?;
    let since = paused.get(window_label)?.elapsed().ok()?;
    EVAL_PAUSE.checked_sub(since).filter(|left| !left.is_zero())
}

pub fn agent_action(
    app: &AppHandle,
    session: &str,
    window_label: &str,
    action: &str,
    input: &Value,
) -> Result<Value, String> {
    let window = app
        .get_webview_window(window_label)
        .ok_or("The Irgatos window for this chat is closed")?;
    // Looking does not open Irgatos Chrome; acting does.
    if action == "browser.state"
        && chosen_surface(app) == "chrome"
        && agent_chrome::running().is_none()
    {
        return Ok(json!({
            "surface": "Irgatos Chrome, a separate Chrome window",
            "open": false,
            "note": "Irgatos Chrome is closed. browser.open opens it with the user's sign-ins there.",
        }));
    }
    let surface = surface_for(app, &window)?;
    claim_driver(&surface.key(), session, action)?;
    if let Surface::Panel(_) = surface {
        let notice = ActingNotice {
            session_id: session.into(),
            action: action.into(),
        };
        let _ = window.emit_to(window_label, ACTING_EVENT, notice);
    }
    tauri::async_runtime::block_on(dispatch(surface, action, input))
}

/// How long one agent keeps a browser to itself after its last action.
const DRIVER_HOLD: Duration = Duration::from_secs(120);

/// Which agent drives each browser now, and when it last acted.
fn drivers() -> &'static Mutex<HashMap<String, (String, SystemTime)>> {
    static DRIVERS: OnceLock<Mutex<HashMap<String, (String, SystemTime)>>> = OnceLock::new();
    DRIVERS.get_or_init(Default::default)
}

/// One agent at a time per browser: another one acting within two minutes
/// of the last action gets told to wait, so two agents never type into the
/// same page. Reading (browser.state) never waits.
fn claim_driver(surface: &str, session: &str, action: &str) -> Result<(), String> {
    claim_driver_at(surface, session, action, SystemTime::now())
}

fn claim_driver_at(
    surface: &str,
    session: &str,
    action: &str,
    now: SystemTime,
) -> Result<(), String> {
    if action == "browser.state" {
        return Ok(());
    }
    let mut drivers = drivers().lock().map_err(|e| e.to_string())?;
    if let Some((owner, at)) = drivers.get(surface) {
        let recent = now
            .duration_since(*at)
            .map(|since| since < DRIVER_HOLD)
            .unwrap_or(true);
        if owner != session && recent {
            return Err("Another agent is using this browser right now. Wait a minute and try again, or tell the user you are waiting for it.".into());
        }
    }
    drivers.insert(surface.to_string(), (session.to_string(), now));
    Ok(())
}

async fn dispatch(surface: Surface, action: &str, input: &Value) -> Result<Value, String> {
    let field = |key: &str| input.get(key).cloned().unwrap_or(Value::Null);
    match action {
        "browser.state" | "browser.open" | "browser.tabs" | "browser.tab" => {
            relay(&surface, action, input)
        }
        "browser.read" => {
            let options = json!({
                "offset": field("offset"),
                "maxChars": field("maxChars"),
                "elements": input.get("elements").and_then(Value::as_bool).unwrap_or(true),
            });
            run_page(surface, format!("read({options})")).await
        }
        "browser.find" => {
            let query = input
                .get("query")
                .or_else(|| input.get("text"))
                .and_then(Value::as_str)
                .filter(|q| !q.trim().is_empty())
                .ok_or("browser.find takes {\"query\":\"Save\"}")?;
            run_page(surface, format!("search({})", json!(query))).await
        }
        "browser.click" => {
            let call = match point_of(input)? {
                Some((x, y)) => {
                    let shot = last_shots()
                        .lock()
                        .ok()
                        .and_then(|shots| shots.get(&surface.key()).copied());
                    let (fx, fy) = point_fraction(x, y, shot)?;
                    format!("clickAt({fx}, {fy})")
                }
                None => format!("click({})", target_of(input)?),
            };
            let result = run_page(surface.clone(), call).await?;
            settled(surface, result).await
        }
        "browser.key" => {
            let key = input
                .get("key")
                .and_then(Value::as_str)
                .filter(|k| !k.trim().is_empty() && k.len() <= 40)
                .ok_or("browser.key takes {\"key\":\"Escape\"} (optionally with a ref, selector or text to focus first)")?;
            let target = target_of(input).unwrap_or(Value::Null);
            let result =
                run_page(surface.clone(), format!("key({}, {target})", json!(key))).await?;
            settled(surface, result).await
        }
        "browser.wait" => wait(surface, input).await,
        "browser.batch" => batch(surface, input).await,
        "browser.type" => {
            let target = target_of(input)?;
            let text = input
                .get("text")
                .and_then(Value::as_str)
                .ok_or("browser.type takes {\"ref\":3,\"text\":\"...\",\"submit\":false}")?;
            let options = json!({
                "submit": input.get("submit").and_then(Value::as_bool).unwrap_or(false),
                "clear": input.get("clear").and_then(Value::as_bool).unwrap_or(true),
            });
            let call = format!("type({target}, {}, {options})", json!(text));
            let result = run_page(surface.clone(), call).await?;
            settled(surface, result).await
        }
        "browser.scroll" => {
            let options = json!({
                "direction": field("direction"),
                "amount": field("amount"),
                "ref": field("ref"),
                "selector": field("selector"),
                "text": field("text"),
            });
            run_page(surface, format!("scroll({options})")).await
        }
        "browser.eval" => {
            if let Some(left) = eval_pause_left(&surface.key()) {
                return Err(format!(
                    "browser.eval is paused for {} s: a password from the vault was just filled in this Browser. Use browser.read, click and type meanwhile.",
                    left.as_secs().max(1)
                ));
            }
            let script = input
                .get("script")
                .and_then(Value::as_str)
                .filter(|script| !script.trim().is_empty())
                .ok_or("browser.eval takes {\"script\":\"return document.title\"}")?;
            if script.len() > MAX_SCRIPT_BYTES {
                return Err("Scripts are limited to 32 KiB".into());
            }
            run_page(surface, format!("evaluate(() => {{\n{script}\n}})")).await
        }
        "browser.screenshot" => screenshot(surface).await,
        "browser.back" | "browser.forward" | "browser.reload" => {
            let script = match action {
                "browser.back" => "history.back()",
                "browser.forward" => "history.forward()",
                _ => "location.reload()",
            };
            history(surface.clone(), script).await?;
            // No snapshot was taken, so nothing would show as changed:
            // give the navigation the whole settle time to commit.
            tokio::time::sleep(SETTLE_MAX).await;
            report(surface, json!({})).await
        }
        _ => Err(format!("Unknown browser action {action}")),
    }
}

/// `x` and `y` when the input gives a point instead of an element.
fn point_of(input: &Value) -> Result<Option<(f64, f64)>, String> {
    match (input.get("x"), input.get("y")) {
        (None, None) => Ok(None),
        (Some(x), Some(y)) => match (x.as_f64(), y.as_f64()) {
            (Some(x), Some(y)) => Ok(Some((x, y))),
            _ => Err("x and y are numbers: pixels in the latest browser.screenshot".into()),
        },
        _ => Err("Give both x and y".into()),
    }
}

/// A screenshot pixel as fractions of the visible page.
fn point_fraction(x: f64, y: f64, shot: Option<(u32, u32)>) -> Result<(f64, f64), String> {
    let (width, height) = shot.ok_or(
        "Take browser.screenshot first: x and y are pixels in it. Prefer a ref from browser.read or browser.find.",
    )?;
    if x < 0.0 || y < 0.0 || x >= f64::from(width) || y >= f64::from(height) {
        return Err(format!(
            "That point is outside the latest screenshot ({width}x{height})"
        ));
    }
    Ok((x / f64::from(width), y / f64::from(height)))
}

/// Waits `seconds`, or until the page shows `text` (or stops showing it with
/// `gone`), then reports where the page is.
async fn wait(surface: Surface, input: &Value) -> Result<Value, String> {
    let text = input
        .get("text")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_string);
    let gone = input.get("gone").and_then(Value::as_bool).unwrap_or(false);
    let default = if text.is_some() { 10 } else { 2 };
    let seconds = input
        .get("seconds")
        .and_then(Value::as_f64)
        .map_or(default, |s| s.ceil().max(1.0) as u64)
        .min(MAX_WAIT_SECS);
    let started = std::time::Instant::now();
    let deadline = Duration::from_secs(seconds);
    let Some(text) = text else {
        tokio::time::sleep(deadline).await;
        return report(surface, json!({ "waited": seconds })).await;
    };
    loop {
        // A page mid-navigation may not answer; that is not the end of the wait.
        if let Ok(state) = run_page(surface.clone(), format!("has({})", json!(text))).await {
            let found = state.get("found").and_then(Value::as_bool).unwrap_or(false);
            if found != gone {
                let waited = (started.elapsed().as_millis() as f64 / 100.0).round() / 10.0;
                return settled(
                    surface,
                    json!({ "seen": !gone, "text": text, "waited": waited }),
                )
                .await;
            }
        }
        if started.elapsed() >= deadline {
            return Err(format!(
                "\"{text}\" {} within {seconds} s. Check the page with browser.read.",
                if gone {
                    "was still there"
                } else {
                    "did not appear"
                }
            ));
        }
        tokio::time::sleep(WAIT_POLL).await;
    }
}

/// The steps of a browser.batch: other browser actions, at most 15.
fn batch_steps(input: &Value) -> Result<Vec<(String, Value)>, String> {
    let steps = input
        .get("steps")
        .and_then(Value::as_array)
        .filter(|steps| !steps.is_empty())
        .ok_or("browser.batch takes {\"steps\":[{\"action\":\"browser.click\",\"input\":{\"ref\":3}}, ...]}")?;
    if steps.len() > MAX_BATCH_STEPS {
        return Err(format!("A batch runs at most {MAX_BATCH_STEPS} steps"));
    }
    steps
        .iter()
        .enumerate()
        .map(|(i, step)| {
            let action = step
                .get("action")
                .and_then(Value::as_str)
                .map(|a| {
                    if a.starts_with("browser.") {
                        a.to_string()
                    } else {
                        format!("browser.{a}")
                    }
                })
                .ok_or(format!("Step {} has no action", i + 1))?;
            if action == "browser.batch" || !AGENT_ACTIONS.contains(&action.as_str()) {
                return Err(format!("Step {}: {action} cannot run in a batch", i + 1));
            }
            let input = step.get("input").cloned().unwrap_or_else(|| json!({}));
            Ok((action, input))
        })
        .collect()
}

/// Runs browser actions one after another and stops at the first failure.
async fn batch(surface: Surface, input: &Value) -> Result<Value, String> {
    let steps = batch_steps(input)?;
    let mut results = Vec::new();
    for (i, (action, step_input)) in steps.iter().enumerate() {
        if matches!(&surface, Surface::Panel(window) if is_held(window.label())) {
            return Err(TAKEN_OVER.into());
        }
        match Box::pin(dispatch(surface.clone(), action, step_input)).await {
            Ok(result) => results.push(json!({ "action": action, "result": result })),
            Err(error) => {
                return Ok(json!({
                    "completed": i,
                    "failed": { "step": i + 1, "action": action, "error": error },
                    "results": results,
                    "note": "Later steps did not run. Check the page before going on.",
                }))
            }
        }
    }
    Ok(json!({ "completed": steps.len(), "results": results }))
}

/// `ref`, `selector` or `text` from the input, as the page script's target.
fn target_of(input: &Value) -> Result<Value, String> {
    let mut target = serde_json::Map::new();
    for key in ["ref", "selector", "text"] {
        if let Some(value) = input.get(key).filter(|v| !v.is_null()) {
            target.insert(key.into(), value.clone());
            break;
        }
    }
    if target.is_empty() {
        return Err("Give the element as ref (from browser.read), selector or text".into());
    }
    if input.get("confirm").and_then(Value::as_bool) == Some(true) {
        target.insert("confirm".into(), Value::Bool(true));
    }
    Ok(Value::Object(target))
}

/// Give a click or submit time to navigate, then report where the page is.
///
/// The page is looked at shortly after the action and then every
/// `SETTLE_STEP`: an update that shows straight away (most single-page apps)
/// is reported then, and only a page that shows no change yet, or doesn't
/// answer while it navigates, gets up to `SETTLE_MAX`.
async fn settled(surface: Surface, mut result: Value) -> Result<Value, String> {
    let started = std::time::Instant::now();
    tokio::time::sleep(SETTLE_FIRST).await;
    loop {
        let last = is_last_look(started.elapsed());
        // Until the last look, an unchanged page keeps what it looked like
        // before the action, so the next look can still compare with it.
        let call = if last {
            "changed()"
        } else {
            "changed({\"keep\":true})"
        };
        match run_page(surface.clone(), call.into()).await {
            Ok(page) if last || !is_unchanged(&page) => {
                merge(&mut result, &page);
                return Ok(result);
            }
            // A page mid-navigation may not answer yet; the action itself succeeded.
            Err(_) if last => return Ok(result),
            _ => tokio::time::sleep(until_next_look(started.elapsed())).await,
        }
    }
}

/// The look at `elapsed` after the action is the last once `SETTLE_MAX` is
/// reached, however long earlier looks took.
fn is_last_look(elapsed: Duration) -> bool {
    elapsed >= SETTLE_MAX
}

/// The wait before the next look: a step, cut short so the last look lands
/// on `SETTLE_MAX` rather than before it.
fn until_next_look(elapsed: Duration) -> Duration {
    SETTLE_STEP.min(SETTLE_MAX.saturating_sub(elapsed))
}

/// Where the page is now, added to `result`, when the page answers.
async fn report(surface: Surface, mut result: Value) -> Result<Value, String> {
    if let Ok(page) = run_page(surface, "changed()".into()).await {
        merge(&mut result, &page);
    }
    Ok(result)
}

fn is_unchanged(page: &Value) -> bool {
    page.get("unchanged").and_then(Value::as_bool) == Some(true)
}

fn merge(result: &mut Value, page: &Value) {
    if let (Some(out), Some(page)) = (result.as_object_mut(), page.as_object()) {
        out.extend(
            page.clone()
                .into_iter()
                .filter(|(key, _)| key != "unchanged"),
        );
    }
}

fn with_active_view<T>(
    window: &WebviewWindow,
    task: impl FnOnce(&wry::WebView) -> Result<T, String>,
) -> Result<T, String> {
    let key = (window.label().to_string(), active_view(window.label()));
    VIEWS.with(|views| task(views.borrow().get(&key).ok_or(NO_PAGE)?))
}

/// Call `__irgatAgent.<call>` on the surface's active page and unwrap its reply.
async fn run_page(surface: Surface, call: String) -> Result<Value, String> {
    match surface {
        Surface::Panel(window) => panel_run_page(window, call).await,
        Surface::Chrome(chrome) => {
            let raw = tauri::async_runtime::spawn_blocking(move || chrome.run_agent(&call))
                .await
                .map_err(|e| e.to_string())??;
            parse_reply(&raw)
        }
    }
}

/// Runs a history step (back, forward, reload) in the page's own world.
async fn history(surface: Surface, script: &'static str) -> Result<(), String> {
    match surface {
        Surface::Panel(window) => {
            on_main(window, move |window| {
                with_active_view(&window, |view| {
                    view.evaluate_script(script).map_err(|e| e.to_string())
                })
            })
            .await
        }
        Surface::Chrome(chrome) => {
            tauri::async_runtime::spawn_blocking(move || chrome.run_main(script))
                .await
                .map_err(|e| e.to_string())?
        }
    }
}

/// The agent script stays in the view's world until its document goes, so
/// a call first runs on its own; only when the world answers that it has
/// no agent (a new document) does the call go again with the script.
async fn panel_run_page(window: WebviewWindow, call: String) -> Result<Value, String> {
    let raw = panel_evaluate(window.clone(), quick_call(&call)).await?;
    let raw = if raw == NEED_INIT {
        panel_evaluate(
            window,
            format!("{AGENT_JS}\n;globalThis.__irgatAgent.{call}"),
        )
        .await?
    } else {
        raw
    };
    parse_reply(&raw)
}

/// `call` on the agent already in the world, or `NEED_INIT` without one.
fn quick_call(call: &str) -> String {
    format!("globalThis.__irgatAgent ? globalThis.__irgatAgent.{call} : {NEED_INIT:?}")
}

/// Evaluates `script` in the active view's agent world.
async fn panel_evaluate(window: WebviewWindow, script: String) -> Result<String, String> {
    let rx = on_main(window, move |window| {
        let key = (window.label().to_string(), active_view(window.label()));
        let (tx, rx) = oneshot::channel();
        VIEWS.with(|views| {
            let views = views.borrow();
            let view = views.get(&key).ok_or(NO_PAGE)?;
            let world = WORLDS.with(|worlds| -> Result<_, String> {
                let mut worlds = worlds.borrow_mut();
                if let Some(world) = worlds.get(&key) {
                    return Ok(world.clone());
                }
                let world = Rc::new(platform::World::new(view)?);
                worlds.insert(key.clone(), world.clone());
                Ok(world)
            })?;
            world.evaluate(view, &script, move |raw| {
                let _ = tx.send(raw);
            })
        })?;
        Ok(rx)
    })
    .await?;
    tokio::time::timeout(PAGE_TIMEOUT, rx)
        .await
        .ok()
        .and_then(Result::ok)
        .ok_or("The page didn't respond. It may still be loading; try again.")?
        .ok_or_else(|| "The page didn't answer. It may still be loading; try again.".into())
}

fn parse_reply(raw: &str) -> Result<Value, String> {
    if raw.len() > MAX_REPLY_BYTES {
        return Err("The page's answer was too large".into());
    }
    let reply: Value = serde_json::from_str(raw).map_err(|_| "The page's answer was unreadable")?;
    match reply.get("ok").and_then(Value::as_bool) {
        Some(true) => Ok(reply.get("result").cloned().unwrap_or(Value::Null)),
        _ => Err(reply
            .get("error")
            .and_then(Value::as_str)
            .map(|e| e.chars().take(500).collect())
            .unwrap_or_else(|| "The page action failed".into())),
    }
}

/// Tabs, opening pages and the overall state: the panel's UI owns them;
/// Irgatos Chrome answers them itself.
fn relay(surface: &Surface, action: &str, input: &Value) -> Result<Value, String> {
    let chrome = match surface {
        Surface::Panel(window) => return panel_relay(window, action, input),
        Surface::Chrome(chrome) => chrome,
    };
    let text = |key: &str| {
        input
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string()
    };
    match action {
        "browser.state" => chrome.state(),
        "browser.tabs" => chrome.tabs().map(Value::from),
        "browser.open" => {
            let url = agent_chrome::resolve_address(&text("url"))?;
            chrome.open(
                &url,
                input
                    .get("newTab")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            )
        }
        "browser.tab" => {
            let (activate, close) = (text("activate"), text("close"));
            if !activate.is_empty() {
                chrome.activate(&activate)
            } else if !close.is_empty() {
                chrome.close_tab(&close)
            } else {
                Err(
                    "browser.tab takes {\"activate\":\"<tab id>\"} or {\"close\":\"<tab id>\"}"
                        .into(),
                )
            }
        }
        _ => Err(format!("Unknown browser action {action}")),
    }
}

/// Ask the window's UI to do what the browser panel owns, and wait for it.
fn panel_relay(window: &WebviewWindow, action: &str, input: &Value) -> Result<Value, String> {
    let id = uuid::Uuid::new_v4().to_string();
    let (tx, rx) = mpsc::channel();
    pending()
        .lock()
        .map_err(|_| "Browser unavailable")?
        .insert(id.clone(), tx);
    let request = RelayRequest {
        id: id.clone(),
        action: action.into(),
        input: input.clone(),
    };
    let result = match window.emit_to(window.label(), REQUEST_EVENT, request) {
        Err(_) => Err("The Irgatos window didn't take the request".to_string()),
        Ok(()) => rx
            .recv_timeout(RELAY_TIMEOUT)
            .unwrap_or_else(|_| Err("The browser didn't answer in time".into())),
    };
    if let Ok(mut map) = pending().lock() {
        map.remove(&id);
    }
    result
}

/// A PNG of the visible page, written to a temp file the agent can open.
async fn screenshot(surface: Surface) -> Result<Value, String> {
    let key = surface.key();
    let snapshot = match surface {
        Surface::Panel(window) => {
            let rx = on_main(window, move |window| {
                let (tx, rx) = oneshot::channel();
                with_active_view(&window, move |view| {
                    platform::snapshot(view, move |image| {
                        let _ = tx.send(image);
                    })
                })?;
                Ok(rx)
            })
            .await?;
            tokio::time::timeout(PAGE_TIMEOUT, rx)
                .await
                .ok()
                .and_then(Result::ok)
                .ok_or("The browser didn't respond")??
        }
        Surface::Chrome(chrome) => tauri::async_runtime::spawn_blocking(move || {
            let png = chrome.screenshot_png()?;
            let (width, height, pixels) = agent_chrome::decode_png(&png)?;
            Ok::<_, String>(Snapshot::Rgba(Rgba::from_parts(width, height, pixels)))
        })
        .await
        .map_err(|e| e.to_string())??,
    };
    tauri::async_runtime::spawn_blocking(move || {
        let image = shrink(snapshot.into_rgba()?, SCREENSHOT_EDGE);
        let (width, height) = (image.width, image.height);
        if let Ok(mut shots) = last_shots().lock() {
            shots.insert(key, (width, height));
        }
        let png = encode_png(&image)?;
        let dir = std::env::temp_dir().join("irgatos-browser-shots");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        prune(&dir);
        let path = dir.join(format!("page-{}.png", uuid::Uuid::new_v4().simple()));
        std::fs::write(&path, &png).map_err(|e| e.to_string())?;
        Ok(json!({
            "path": path.to_string_lossy(),
            "width": width,
            "height": height,
            "note": "browser.click {\"x\":..,\"y\":..} takes a point in this image's pixels.",
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Screenshots are for the turn that took them; drop ones older than an hour.
fn prune(dir: &std::path::Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let cutoff = SystemTime::now() - Duration::from_secs(3600);
    for entry in entries.flatten() {
        let old = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .is_ok_and(|modified| modified < cutoff);
        if old {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_agent_drives_a_browser_at_a_time() {
        let start = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        let later = |secs| start + Duration::from_secs(secs);
        assert!(claim_driver_at("test-window", "a", "browser.click", start).is_ok());
        assert!(claim_driver_at("test-window", "b", "browser.state", later(5)).is_ok());
        assert!(claim_driver_at("test-window", "b", "browser.click", later(30)).is_err());
        assert!(claim_driver_at("test-window", "a", "browser.type", later(60)).is_ok());
        assert!(claim_driver_at("test-window", "b", "browser.click", later(200)).is_ok());
        assert!(claim_driver_at("other-window", "c", "browser.click", later(200)).is_ok());
    }

    #[test]
    fn unwraps_page_replies() {
        assert_eq!(
            parse_reply(r#"{"ok":true,"result":{"url":"https://a.test"}}"#).unwrap(),
            json!({"url": "https://a.test"})
        );
        assert_eq!(
            parse_reply(r#"{"ok":false,"error":"No element matches #x"}"#).unwrap_err(),
            "No element matches #x"
        );
        assert!(parse_reply("not json").is_err());
        assert!(parse_reply(&"x".repeat(MAX_REPLY_BYTES + 1)).is_err());
    }

    #[test]
    fn picks_one_target() {
        assert_eq!(
            target_of(&json!({"ref": 3, "text": "ignored"})).unwrap(),
            json!({"ref": 3})
        );
        assert_eq!(
            target_of(&json!({"selector": "#go"})).unwrap(),
            json!({"selector": "#go"})
        );
        assert!(target_of(&json!({"ref": null})).is_err());
        assert!(target_of(&json!({})).is_err());
    }

    #[test]
    fn a_taken_over_window_is_held_until_handed_back() {
        assert!(!is_held("hold-test"));
        held().lock().unwrap().insert("hold-test".into());
        assert!(is_held("hold-test"));
        assert!(!is_held("other-window"));
        held().lock().unwrap().remove("hold-test");
        assert!(!is_held("hold-test"));
    }

    #[test]
    fn points_are_fractions_of_the_latest_screenshot() {
        assert_eq!(point_of(&json!({"ref": 2})).unwrap(), None);
        assert_eq!(
            point_of(&json!({"x": 10, "y": 20.5})).unwrap(),
            Some((10.0, 20.5))
        );
        assert!(point_of(&json!({"x": 10})).is_err());
        assert!(point_of(&json!({"x": "a", "y": 1})).is_err());
        assert_eq!(
            point_fraction(400.0, 150.0, Some((800, 600))).unwrap(),
            (0.5, 0.25)
        );
        assert!(point_fraction(800.0, 10.0, Some((800, 600))).is_err());
        assert!(point_fraction(1.0, 1.0, None).is_err());
    }

    #[test]
    fn batches_take_other_browser_actions_only() {
        let steps = batch_steps(&json!({"steps": [
            {"action": "browser.click", "input": {"ref": 3}},
            {"action": "key", "input": {"key": "Escape"}},
            {"action": "browser.read"}
        ]}))
        .unwrap();
        assert_eq!(
            steps[1],
            ("browser.key".to_string(), json!({"key": "Escape"}))
        );
        assert_eq!(steps[2].1, json!({}));
        assert!(batch_steps(&json!({"steps": [{"action": "browser.batch"}]})).is_err());
        assert!(batch_steps(&json!({"steps": [{"action": "mail.read"}]})).is_err());
        assert!(batch_steps(&json!({"steps": []})).is_err());
        let many: Vec<Value> = (0..16).map(|_| json!({"action": "browser.read"})).collect();
        assert!(batch_steps(&json!({ "steps": many })).is_err());
    }

    #[test]
    fn calls_run_alone_until_the_world_needs_the_script() {
        let call = quick_call("page()");
        assert_eq!(
            call,
            "globalThis.__irgatAgent ? globalThis.__irgatAgent.page() : \"__IRGAT_NEED_INIT__\""
        );
        assert!(!call.contains("const MAX_REFS"));
        assert!(call.len() < 120);
    }

    #[test]
    fn the_last_settle_look_waits_for_the_deadline() {
        // Each look takes a few milliseconds of page work.
        let look = Duration::from_millis(7);
        let mut at = SETTLE_FIRST;
        let mut looks = Vec::new();
        loop {
            let last = is_last_look(at);
            looks.push((at, last));
            if last {
                break;
            }
            at += look + until_next_look(at + look);
        }
        let (final_at, _) = *looks.last().unwrap();
        assert!(
            final_at >= SETTLE_MAX && final_at < SETTLE_MAX + look * 2,
            "{looks:?}"
        );
        assert!(looks[..looks.len() - 1]
            .iter()
            .all(|&(at, last)| !last && at < SETTLE_MAX));
        assert!(looks.len() <= 5, "{looks:?}");
    }

    #[test]
    fn settling_reads_and_drops_the_unchanged_flag() {
        assert!(is_unchanged(&json!({"url": "a", "unchanged": true})));
        assert!(!is_unchanged(
            &json!({"url": "a", "changed": "went to a new address"})
        ));
        let mut result = json!({"clicked": 3});
        merge(&mut result, &json!({"url": "a", "unchanged": true}));
        assert_eq!(result, json!({"clicked": 3, "url": "a"}));
    }

    #[test]
    fn defaults_to_the_main_view() {
        assert_eq!(active_view("never-seen"), DEFAULT_VIEW);
    }
}
