//! "Irgatos Chrome": a separate Chrome window that agents' `browser.*`
//! actions drive instead of the Browser panel, when the user picks it.
//! Google sign-in and passkeys refuse the panel's embedded WebKit but work in
//! real Chrome. Irgatos starts Chrome itself with `--remote-debugging-pipe`,
//! so only Irgatos can control it: no debugging port is opened for other
//! programs. The window keeps its own profile (sign-ins stay between runs)
//! and never touches the user's everyday Chrome profile.
//!
//! The page work reuses `browser_agent.js` in an isolated world, exactly as
//! the panel does, so refs, find, keys and the rest behave the same.

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use serde_json::{json, Value};

const AGENT_JS: &str = include_str!("browser_agent.js");
const WORLD: &str = "irgat-agent";
const CALL_TIMEOUT: Duration = Duration::from_secs(10);
const LOAD_TIMEOUT: Duration = Duration::from_secs(20);
const START_TIMEOUT: Duration = Duration::from_secs(15);
/// The name the window's profile folder has, next to the user's own apps' data.
pub const PROFILE_NAME: &str = "Irgatos Chrome";
/// Tests and unusual installs can name the Chrome binary.
pub const BINARY_ENV: &str = "IRGATOS_AGENT_CHROME";
const MAX_MESSAGE: usize = 64 * 1024 * 1024;

type Reply = mpsc::Sender<Result<Value, String>>;

/// The pipe to one running Chrome.
struct Conn {
    writer: Mutex<File>,
    pending: Mutex<HashMap<u64, Reply>>,
    next: AtomicU64,
    alive: AtomicBool,
    /// Sessions Chrome detached (tab closed, crashed): target id -> gone.
    detached: Mutex<Vec<String>>,
}

impl Conn {
    fn call(
        &self,
        method: &str,
        params: Value,
        session: Option<&str>,
        timeout: Duration,
    ) -> Result<Value, String> {
        if !self.alive.load(Ordering::SeqCst) {
            return Err(CLOSED.into());
        }
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = mpsc::channel();
        self.pending.lock().map_err(|_| CLOSED)?.insert(id, tx);
        let mut message = json!({ "id": id, "method": method, "params": params });
        if let Some(session) = session {
            message["sessionId"] = json!(session);
        }
        let mut bytes = serde_json::to_vec(&message).map_err(|e| e.to_string())?;
        bytes.push(0);
        let written = self
            .writer
            .lock()
            .map_err(|_| CLOSED.to_string())
            .and_then(|mut w| {
                w.write_all(&bytes)
                    .and_then(|_| w.flush())
                    .map_err(|_| CLOSED.to_string())
            });
        if let Err(error) = written {
            self.forget(id);
            return Err(error);
        }
        let answer = rx.recv_timeout(timeout).unwrap_or_else(|_| {
            Err(format!(
                "Chrome did not answer {method} in time. The page may still be loading; try again."
            ))
        });
        self.forget(id);
        answer
    }

    fn forget(&self, id: u64) {
        if let Ok(mut pending) = self.pending.lock() {
            pending.remove(&id);
        }
    }

    /// Reads Chrome's messages until the pipe closes.
    fn read_loop(self: Arc<Self>, mut reader: File) {
        let mut buffer: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 64 * 1024];
        loop {
            let n = match reader.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            buffer.extend_from_slice(&chunk[..n]);
            while let Some(end) = buffer.iter().position(|b| *b == 0) {
                let message: Vec<u8> = buffer.drain(..=end).collect();
                if let Ok(value) = serde_json::from_slice::<Value>(&message[..message.len() - 1]) {
                    self.handle(value);
                }
            }
            if buffer.len() > MAX_MESSAGE {
                break;
            }
        }
        self.alive.store(false, Ordering::SeqCst);
        if let Ok(mut pending) = self.pending.lock() {
            for (_, reply) in pending.drain() {
                let _ = reply.send(Err(CLOSED.into()));
            }
        }
    }

    fn handle(&self, value: Value) {
        if let Some(id) = value.get("id").and_then(Value::as_u64) {
            let reply = self.pending.lock().ok().and_then(|mut p| p.remove(&id));
            if let Some(reply) = reply {
                let result = match value.get("error") {
                    Some(error) => Err(error
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("Chrome refused the request")
                        .to_string()),
                    None => Ok(value.get("result").cloned().unwrap_or(Value::Null)),
                };
                let _ = reply.send(result);
            }
            return;
        }
        if value.get("method").and_then(Value::as_str) == Some("Target.detachedFromTarget") {
            if let Some(target) = value.pointer("/params/targetId").and_then(Value::as_str) {
                if let Ok(mut gone) = self.detached.lock() {
                    gone.push(target.to_string());
                }
            }
        }
    }
}

const CLOSED: &str = "The Irgatos Chrome window is closed. Any browser action opens it again.";

/// One running Irgatos Chrome.
pub struct Chrome {
    conn: Arc<Conn>,
    child: Mutex<Child>,
    /// The tab agents act on.
    active: Mutex<Option<String>>,
    /// Target id -> CDP session id.
    sessions: Mutex<HashMap<String, String>>,
    /// Session id -> the agent's isolated world.
    worlds: Mutex<HashMap<String, i64>>,
}

static RUNNING: Mutex<Option<Arc<Chrome>>> = Mutex::new(None);

/// Where Chrome is installed, if it is.
pub fn find_binary(home: Option<&Path>) -> Option<PathBuf> {
    if let Some(path) = std::env::var_os(BINARY_ENV).map(PathBuf::from) {
        return path.is_file().then_some(path);
    }
    let mut candidates = Vec::new();
    for app in ["Google Chrome", "Chromium"] {
        let inside = format!("{app}.app/Contents/MacOS/{app}");
        candidates.push(Path::new("/Applications").join(&inside));
        if let Some(home) = home {
            candidates.push(home.join("Applications").join(&inside));
        }
    }
    for linux in [
        "/usr/bin/google-chrome",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
    ] {
        candidates.push(PathBuf::from(linux));
    }
    candidates.into_iter().find(|p| p.is_file())
}

/// The window's own profile folder.
pub fn profile_dir(home: &Path) -> PathBuf {
    if cfg!(target_os = "macos") {
        home.join("Library/Application Support").join(PROFILE_NAME)
    } else {
        home.join(".irgatos").join("chrome-profile")
    }
}

/// The running window, or a new one.
pub fn get_or_start(
    binary: &Path,
    profile: &Path,
    extra_args: &[&str],
) -> Result<Arc<Chrome>, String> {
    let mut running = RUNNING.lock().map_err(|_| "Chrome is unavailable")?;
    if let Some(chrome) = running.as_ref() {
        if chrome.alive() {
            return Ok(chrome.clone());
        }
    }
    let chrome = Arc::new(Chrome::start(binary, profile, extra_args)?);
    *running = Some(chrome.clone());
    Ok(chrome)
}

/// Closes the window, if Irgatos started one (when Irgatos quits).
pub fn shutdown() {
    let chrome = RUNNING.lock().ok().and_then(|mut r| r.take());
    if let Some(chrome) = chrome {
        chrome.kill();
    }
}

/// The window if it is running; never starts one.
pub fn running() -> Option<Arc<Chrome>> {
    RUNNING.lock().ok()?.as_ref().filter(|c| c.alive()).cloned()
}

#[cfg(unix)]
fn cloexec_pipe() -> Result<(File, File), String> {
    use std::os::unix::io::FromRawFd;
    let mut fds = [0i32; 2];
    // SAFETY: plain pipe(2) with a valid two-slot array.
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err("Could not open a pipe to Chrome".into());
    }
    for fd in fds {
        // SAFETY: fd was just returned by pipe(2).
        unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
    }
    // SAFETY: both fds are open and owned by nothing else.
    Ok(unsafe { (File::from_raw_fd(fds[0]), File::from_raw_fd(fds[1])) })
}

impl Chrome {
    #[cfg(unix)]
    fn start(binary: &Path, profile: &Path, extra_args: &[&str]) -> Result<Self, String> {
        use std::os::unix::io::AsRawFd;
        use std::os::unix::process::CommandExt;

        std::fs::create_dir_all(profile).map_err(|e| e.to_string())?;
        // Chrome reads commands on fd 3 and writes answers on fd 4.
        let (to_chrome_read, to_chrome_write) = cloexec_pipe()?;
        let (from_chrome_read, from_chrome_write) = cloexec_pipe()?;
        let child_in = to_chrome_read.as_raw_fd();
        let child_out = from_chrome_write.as_raw_fd();
        let mut cmd = Command::new(binary);
        cmd.arg(format!("--user-data-dir={}", profile.display()))
            .args([
                "--remote-debugging-pipe",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-features=Translate",
            ])
            .args(extra_args)
            .arg("about:blank")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        // SAFETY: only async-signal-safe calls (fcntl, dup2) between fork and exec.
        unsafe {
            cmd.pre_exec(move || {
                // Move both ends above 4 first so neither dup2 clobbers the other.
                let high_in = libc::fcntl(child_in, libc::F_DUPFD, 10);
                let high_out = libc::fcntl(child_out, libc::F_DUPFD, 10);
                if high_in < 0
                    || high_out < 0
                    || libc::dup2(high_in, 3) < 0
                    || libc::dup2(high_out, 4) < 0
                {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let child = cmd
            .spawn()
            .map_err(|e| format!("Could not start Chrome: {e}"))?;
        drop(to_chrome_read);
        drop(from_chrome_write);
        let conn = Arc::new(Conn {
            writer: Mutex::new(to_chrome_write),
            pending: Mutex::new(HashMap::new()),
            next: AtomicU64::new(1),
            alive: AtomicBool::new(true),
            detached: Mutex::new(Vec::new()),
        });
        let reader = conn.clone();
        std::thread::spawn(move || reader.read_loop(from_chrome_read));
        let chrome = Chrome {
            conn,
            child: Mutex::new(child),
            active: Mutex::new(None),
            sessions: Mutex::new(HashMap::new()),
            worlds: Mutex::new(HashMap::new()),
        };
        if chrome
            .conn
            .call("Browser.getVersion", json!({}), None, START_TIMEOUT)
            .is_err()
        {
            chrome.kill();
            return Err(
                "Chrome did not start for Irgatos. If a Chrome window using the Irgatos Chrome profile is already open (for example one started from Terminal), close it and try again.".into(),
            );
        }
        Ok(chrome)
    }

    #[cfg(not(unix))]
    fn start(_: &Path, _: &Path, _: &[&str]) -> Result<Self, String> {
        Err("Irgatos Chrome is only available on macOS and Linux for now".into())
    }

    pub fn alive(&self) -> bool {
        self.conn.alive.load(Ordering::SeqCst)
            && self
                .child
                .lock()
                .map(|mut c| matches!(c.try_wait(), Ok(None)))
                .unwrap_or(false)
    }

    /// Closes Chrome, letting it save its profile (sign-ins) first.
    pub fn kill(&self) {
        let _ = self
            .conn
            .call("Browser.close", json!({}), None, Duration::from_secs(3));
        self.conn.alive.store(false, Ordering::SeqCst);
        if let Ok(mut child) = self.child.lock() {
            let started = Instant::now();
            while started.elapsed() < Duration::from_secs(5) {
                if !matches!(child.try_wait(), Ok(None)) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    fn call(&self, method: &str, params: Value, session: Option<&str>) -> Result<Value, String> {
        self.conn.call(method, params, session, CALL_TIMEOUT)
    }

    /// Page tabs as `{id, url, title}`, in Chrome's order.
    fn pages(&self) -> Result<Vec<Value>, String> {
        let targets = self.call("Target.getTargets", json!({}), None)?;
        Ok(targets
            .get("targetInfos")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|t| t.get("type").and_then(Value::as_str) == Some("page"))
            .filter(|t| {
                let url = t.get("url").and_then(Value::as_str).unwrap_or("");
                !url.starts_with("devtools://") && !url.starts_with("chrome-extension://")
            })
            .map(|t| json!({ "id": t["targetId"], "url": t["url"], "title": t["title"] }))
            .collect())
    }

    /// The tab agents act on: the one chosen last, else the first one, else a new one.
    fn active_target(&self) -> Result<String, String> {
        self.drop_detached();
        let pages = self.pages()?;
        let ids: Vec<String> = pages
            .iter()
            .filter_map(|p| p.get("id").and_then(Value::as_str).map(str::to_string))
            .collect();
        let mut active = self.active.lock().map_err(|_| "Chrome is unavailable")?;
        if let Some(id) = active.as_ref().filter(|id| ids.contains(id)) {
            return Ok(id.clone());
        }
        let id = match ids.first() {
            Some(id) => id.clone(),
            None => self
                .call("Target.createTarget", json!({ "url": "about:blank" }), None)?
                .get("targetId")
                .and_then(Value::as_str)
                .ok_or("Chrome did not open a tab")?
                .to_string(),
        };
        *active = Some(id.clone());
        Ok(id)
    }

    fn drop_detached(&self) {
        let gone: Vec<String> = self
            .conn
            .detached
            .lock()
            .map(|mut g| std::mem::take(&mut *g))
            .unwrap_or_default();
        for target in gone {
            self.forget_target(&target);
        }
    }

    fn forget_target(&self, target: &str) {
        let session = self.sessions.lock().ok().and_then(|mut s| s.remove(target));
        if let (Some(session), Ok(mut worlds)) = (session, self.worlds.lock()) {
            worlds.remove(&session);
        }
    }

    fn session(&self, target: &str) -> Result<String, String> {
        if let Some(session) = self
            .sessions
            .lock()
            .ok()
            .and_then(|s| s.get(target).cloned())
        {
            return Ok(session);
        }
        let attached = self.call(
            "Target.attachToTarget",
            json!({ "targetId": target, "flatten": true }),
            None,
        )?;
        let session = attached
            .get("sessionId")
            .and_then(Value::as_str)
            .ok_or("Chrome did not attach to the tab")?
            .to_string();
        if let Ok(mut sessions) = self.sessions.lock() {
            sessions.insert(target.to_string(), session.clone());
        }
        Ok(session)
    }

    /// The agent's isolated world in the tab's main frame: page scripts
    /// cannot see or call it, as in the panel.
    fn world(&self, session: &str) -> Result<i64, String> {
        if let Some(id) = self
            .worlds
            .lock()
            .ok()
            .and_then(|w| w.get(session).copied())
        {
            return Ok(id);
        }
        let tree = self.call("Page.getFrameTree", json!({}), Some(session))?;
        let frame = tree
            .pointer("/frameTree/frame/id")
            .and_then(Value::as_str)
            .ok_or("Chrome did not describe the page")?;
        let world = self.call(
            "Page.createIsolatedWorld",
            json!({ "frameId": frame, "worldName": WORLD, "grantUniveralAccess": false }),
            Some(session),
        )?;
        let id = world
            .get("executionContextId")
            .and_then(Value::as_i64)
            .ok_or("Chrome did not make the agent's world")?;
        if let Ok(mut worlds) = self.worlds.lock() {
            worlds.insert(session.to_string(), id);
        }
        Ok(id)
    }

    fn evaluate(
        &self,
        session: &str,
        expression: &str,
        context: Option<i64>,
    ) -> Result<Value, String> {
        let mut params = json!({ "expression": expression, "returnByValue": true });
        if let Some(context) = context {
            params["contextId"] = json!(context);
        }
        let answer = self.call("Runtime.evaluate", params, Some(session))?;
        if let Some(details) = answer.get("exceptionDetails") {
            let text = details
                .pointer("/exception/description")
                .or_else(|| details.get("text"))
                .and_then(Value::as_str)
                .unwrap_or("The page script failed");
            return Err(text.chars().take(500).collect());
        }
        Ok(answer
            .pointer("/result/value")
            .cloned()
            .unwrap_or(Value::Null))
    }

    /// Runs `__irgatAgent.<call>` in the active tab and returns its raw JSON
    /// string reply, like the panel's script world does.
    pub fn run_agent(&self, call: &str) -> Result<String, String> {
        let expression = format!("{AGENT_JS}\n;globalThis.__irgatAgent.{call}");
        let mut last = String::new();
        for _ in 0..2 {
            let target = self.active_target()?;
            let session = self.session(&target)?;
            let world = match self.world(&session) {
                Ok(world) => world,
                Err(error) => {
                    self.forget_target(&target);
                    last = error;
                    continue;
                }
            };
            match self.evaluate(&session, &expression, Some(world)) {
                Ok(Value::String(raw)) => return Ok(raw),
                Ok(_) => return Err("The page's answer was unreadable".into()),
                Err(error) => {
                    // A navigation drops the world, a closed tab the session.
                    self.forget_target(&target);
                    last = error;
                }
            }
        }
        Err(if last.is_empty() {
            "The page did not answer".into()
        } else {
            last
        })
    }

    /// Runs a script in the page's own world (history navigation).
    pub fn run_main(&self, script: &str) -> Result<(), String> {
        let target = self.active_target()?;
        let session = self.session(&target)?;
        self.evaluate(&session, script, None).map(|_| ())
    }

    /// Waits until the active tab finished loading, as far as it can tell.
    pub fn wait_loaded(&self, timeout: Duration) -> bool {
        let started = Instant::now();
        // Give a navigation a moment to begin before trusting readyState.
        std::thread::sleep(Duration::from_millis(300));
        while started.elapsed() < timeout {
            let state = self
                .active_target()
                .and_then(|t| self.session(&t))
                .and_then(|s| self.evaluate(&s, "document.readyState", None));
            if let Ok(Value::String(state)) = state {
                if state == "complete" {
                    return true;
                }
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        false
    }

    /// Brings the active tab's window to the front so the user sees it.
    fn show(&self, target: &str) {
        let _ = self.call("Target.activateTarget", json!({ "targetId": target }), None);
        if let Ok(session) = self.session(target) {
            let _ = self.call("Page.bringToFront", json!({}), Some(&session));
        }
    }

    /// Shows the window with its active tab in front (a new tab if none).
    pub fn bring_to_front(&self) -> Result<(), String> {
        let target = self.active_target()?;
        self.show(&target);
        Ok(())
    }

    pub fn open(&self, url: &str, new_tab: bool) -> Result<Value, String> {
        let target = if new_tab {
            let created = self.call("Target.createTarget", json!({ "url": url }), None)?;
            let id = created
                .get("targetId")
                .and_then(Value::as_str)
                .ok_or("Chrome did not open a tab")?
                .to_string();
            if let Ok(mut active) = self.active.lock() {
                *active = Some(id.clone());
            }
            id
        } else {
            let target = self.active_target()?;
            let session = self.session(&target)?;
            let navigated = self.call("Page.navigate", json!({ "url": url }), Some(&session))?;
            if let Some(error) = navigated.get("errorText").and_then(Value::as_str) {
                return Err(format!("Chrome could not open {url}: {error}"));
            }
            self.forget_world(&session);
            target
        };
        self.show(&target);
        let loaded = self.wait_loaded(LOAD_TIMEOUT);
        let mut state = self.state()?;
        if !loaded {
            state["note"] = json!("The page is still loading. Check again with browser.state.");
        }
        Ok(state)
    }

    fn forget_world(&self, session: &str) {
        if let Ok(mut worlds) = self.worlds.lock() {
            worlds.remove(session);
        }
    }

    pub fn tabs(&self) -> Result<Vec<Value>, String> {
        let active = self.active_target().ok();
        Ok(self
            .pages()?
            .into_iter()
            .map(|mut page| {
                let is_active = page.get("id").and_then(Value::as_str) == active.as_deref();
                page["active"] = json!(is_active);
                page
            })
            .collect())
    }

    pub fn state(&self) -> Result<Value, String> {
        let tabs = self.tabs()?;
        let active = tabs
            .iter()
            .find(|t| t["active"] == json!(true))
            .cloned()
            .unwrap_or(Value::Null);
        let loading = self
            .active_target()
            .and_then(|t| self.session(&t))
            .and_then(|s| self.evaluate(&s, "document.readyState", None))
            .map(|v| v != json!("complete"))
            .unwrap_or(true);
        Ok(json!({
            "surface": "Irgatos Chrome, a separate Chrome window",
            "open": true,
            "shown": true,
            "url": active.get("url").cloned().unwrap_or(Value::Null),
            "title": active.get("title").cloned().unwrap_or(Value::Null),
            "loading": loading,
            "tabs": tabs,
        }))
    }

    pub fn activate(&self, id: &str) -> Result<Value, String> {
        if !self.pages()?.iter().any(|p| p["id"] == json!(id)) {
            return Err(format!("No tab {id}. List them with browser.tabs."));
        }
        if let Ok(mut active) = self.active.lock() {
            *active = Some(id.to_string());
        }
        self.show(id);
        self.state()
    }

    pub fn close_tab(&self, id: &str) -> Result<Value, String> {
        if !self.pages()?.iter().any(|p| p["id"] == json!(id)) {
            return Err(format!("No tab {id}. List them with browser.tabs."));
        }
        self.call("Target.closeTarget", json!({ "targetId": id }), None)?;
        self.forget_target(id);
        if let Ok(mut active) = self.active.lock() {
            if active.as_deref() == Some(id) {
                *active = None;
            }
        }
        self.state()
    }

    /// A PNG of the active tab's visible area.
    pub fn screenshot_png(&self) -> Result<Vec<u8>, String> {
        let target = self.active_target()?;
        let session = self.session(&target)?;
        let shot = self.call(
            "Page.captureScreenshot",
            json!({ "format": "png" }),
            Some(&session),
        )?;
        let data = shot
            .get("data")
            .and_then(Value::as_str)
            .ok_or("Chrome returned no screenshot")?;
        base64::engine::general_purpose::STANDARD
            .decode(data)
            .map_err(|_| "Chrome returned an unreadable screenshot".into())
    }
}

/// An address as typed: a URL as is, a bare host with https, words as a search.
pub fn resolve_address(raw: &str) -> Result<String, String> {
    let text = raw.trim();
    if text.is_empty() {
        return Err("browser.open takes {\"url\":\"https://...\"}".into());
    }
    let lower = text.to_ascii_lowercase();
    if lower.starts_with("javascript:") || lower.starts_with("file:") || lower.starts_with("data:")
    {
        return Err("Only web addresses open in the browser".into());
    }
    if lower.starts_with("http://") || lower.starts_with("https://") || lower == "about:blank" {
        return Ok(text.to_string());
    }
    let looks_like_host = !text.contains(char::is_whitespace)
        && (text.contains('.') || lower.starts_with("localhost"));
    if looks_like_host {
        return Ok(format!("https://{text}"));
    }
    let query: String = url_encode(text);
    Ok(format!("https://www.google.com/search?q={query}"))
}

fn url_encode(text: &str) -> String {
    text.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            b' ' => "+".to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// RGBA pixels from a PNG, for shrinking screenshots like the panel's.
pub fn decode_png(bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), String> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info().map_err(|e| e.to_string())?;
    let mut buffer = vec![0; reader.output_buffer_size().ok_or("Screenshot too large")?];
    let info = reader.next_frame(&mut buffer).map_err(|e| e.to_string())?;
    let pixels = &buffer[..info.buffer_size()];
    let rgba = match info.color_type {
        png::ColorType::Rgba => pixels.to_vec(),
        png::ColorType::Rgb => pixels
            .chunks(3)
            .flat_map(|p| [p[0], p[1], p[2], 255])
            .collect(),
        png::ColorType::GrayscaleAlpha => pixels
            .chunks(2)
            .flat_map(|p| [p[0], p[0], p[0], p[1]])
            .collect(),
        png::ColorType::Grayscale => pixels.iter().flat_map(|g| [*g, *g, *g, 255]).collect(),
        png::ColorType::Indexed => return Err("Unexpected screenshot format".into()),
    };
    Ok((info.width, info.height, rgba))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_addresses_like_the_panel() {
        assert_eq!(
            resolve_address("https://a.test/x").unwrap(),
            "https://a.test/x"
        );
        assert_eq!(
            resolve_address("example.com").unwrap(),
            "https://example.com"
        );
        assert_eq!(
            resolve_address("irgatos mail ayarı").unwrap(),
            "https://www.google.com/search?q=irgatos+mail+ayar%C4%B1"
        );
        assert!(resolve_address("javascript:alert(1)").is_err());
        assert!(resolve_address("file:///etc/passwd").is_err());
        assert!(resolve_address(" ").is_err());
    }

    #[test]
    fn keeps_its_own_profile() {
        let dir = profile_dir(Path::new("/Users/t"));
        assert!(dir.ends_with(if cfg!(target_os = "macos") {
            "Irgatos Chrome"
        } else {
            "chrome-profile"
        }));
    }
}
