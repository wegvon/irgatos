//! An in-app browser drawn as a native child view over a placeholder in the
//! workspace. It is a plain Wry webview rather than a Tauri webview, so pages
//! get no Tauri IPC, initialization scripts or app protocols, and existing
//! `WebviewWindow` handling stays valid for windows that host one.

use std::{
    cell::RefCell,
    collections::{BTreeSet, HashMap},
    path::{Path, PathBuf},
};

#[cfg(target_os = "macos")]
use std::{fs, time::Duration};

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager, Url, WebviewWindow};
use wry::{
    dpi::{PhysicalPosition, PhysicalSize},
    NewWindowResponse, PageLoadEvent, Rect, WebView, WebViewBuilder,
};

#[cfg(target_os = "macos")]
use rookie_cookies::{
    chrome_profiles,
    enums::{Cookie as ChromeCookie, DetailedCookie},
    read, ReadRequest,
};

mod certs;
#[cfg(target_os = "macos")]
mod chrome_profile;
#[cfg(any(target_os = "macos", test))]
mod cookies;
mod favicon;

use certs::{cert_trust_key, save_trusted_certs, with_trusted_certs};
#[cfg(target_os = "macos")]
use certs::{cert_trusted, space_key};
#[cfg(target_os = "macos")]
use chrome_profile::{import_error, read_chrome_profile, ChromeProfileContents};
#[cfg(target_os = "macos")]
use cookies::{keep_session_cookies, replace_site_cookies};
use favicon::{fetch_icon, FAVICON_SCRIPT, FAVICON_TIMEOUT};

const EVENT: &str = "inline-browser";

/// Stable id for the browser's WKWebsiteDataStore, so its cookies and storage
/// persist apart from the app UI's default store (macOS 14+; older systems
/// fall back to the default store).
#[cfg(target_os = "macos")]
// An opaque 16-byte namespace (WebKit reads it as a UUID). Keep it pinned:
// changing it would orphan the cookies and imported sign-ins stored under it.
const DATA_STORE_ID: [u8; 16] = [
    0x6d, 0x6f, 0x6e, 0x6f, 0x63, 0x6f, 0x64, 0x65, 0x2d, 0x62, 0x72, 0x6f, 0x77, 0x73, 0x65, 0x72,
];

type ViewKey = (String, String);

thread_local! {
    // Wry views must be created, used and dropped on the main thread.
    pub(crate) static VIEWS: RefCell<HashMap<ViewKey, WebView>> = RefCell::default();
    // The newest bounds update applied to each view, so one that IPC delivers
    // late never undoes a newer one (a hide landing after a show, say).
    static BOUNDS_SEQ: RefCell<HashMap<ViewKey, u64>> = RefCell::default();
    // Each view's address and loading observer, dropped before its view.
    #[cfg(target_os = "macos")]
    static WATCHES: RefCell<HashMap<ViewKey, watch::Watch>> = RefCell::default();
    #[cfg(not(target_os = "macos"))]
    static CONTEXT: RefCell<Option<wry::WebContext>> = const { RefCell::new(None) };
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowserEvent {
    id: String,
    kind: &'static str,
    url: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    /// `window.innerWidth`, so CSS pixels convert with the app's UI zoom.
    viewport_width: f64,
}

impl BrowserBounds {
    fn physical(&self, window_width: u32, window_height: u32) -> Result<Rect, String> {
        if ![self.x, self.y, self.width, self.height, self.viewport_width]
            .iter()
            .all(|n| n.is_finite())
            || self.x < 0.0
            || self.y < 0.0
            || self.width <= 0.0
            || self.height <= 0.0
            || self.viewport_width <= 0.0
        {
            return Err("Invalid browser bounds".into());
        }
        let (max_w, max_h) = (f64::from(window_width), f64::from(window_height));
        let scale = max_w / self.viewport_width;
        let x = (self.x * scale).min(max_w);
        let y = (self.y * scale).min(max_h);
        Ok(Rect {
            position: PhysicalPosition::new(x, y).into(),
            size: PhysicalSize::new(
                (self.width * scale).min(max_w - x),
                (self.height * scale).min(max_h - y),
            )
            .into(),
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BrowserAction {
    Navigate(String),
    Back,
    Forward,
    Reload,
    /// Gives the page keyboard focus, e.g. after switching tabs from it.
    Focus,
}

/// A Chrome profile the user may explicitly import from.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChromeProfile {
    id: String,
    name: String,
}

/// A bookmark read from Chrome's `Bookmarks` file.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserBookmark {
    name: String,
    url: String,
}

/// A recent history entry read from Chrome's copied `History` database.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserHistoryEntry {
    title: String,
    url: String,
    last_visited: Option<i64>,
}

/// Metadata and non-secret browser-library data returned after an import.
///
/// Cookie values deliberately never cross Tauri IPC. They go straight from the
/// local Chrome profile into the child webview's isolated website data store.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChromeImportResult {
    imported_cookies: usize,
    skipped_cookies: usize,
    bookmarks: Vec<BrowserBookmark>,
    history: Vec<BrowserHistoryEntry>,
}

/// Tauri serves the app and its custom protocols from `*.localhost` hosts on
/// Windows and Linux.
fn is_app_host(host: &str) -> bool {
    host.ends_with(".localhost")
}

/// Addresses the user or a page may open as the top-level document.
fn allowed_url(value: &str, app_origin: Option<&Url>) -> Result<Url, String> {
    let url = Url::parse(value).map_err(|_| "Enter an HTTP or HTTPS address")?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("Only HTTP and HTTPS addresses can be opened".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Addresses with credentials can't be opened".into());
    }
    if url.host_str().is_some_and(is_app_host)
        || app_origin.is_some_and(|origin| origin.origin() == url.origin())
    {
        return Err("Irgatos's own pages can't be opened in the browser".into());
    }
    Ok(url)
}

/// Navigations a loaded page may start, including subframes.
fn allowed_navigation(value: &str, app_origin: Option<&Url>) -> bool {
    match Url::parse(value) {
        Ok(url) if matches!(url.scheme(), "about" | "data" | "blob") => true,
        _ => allowed_url(value, app_origin).is_ok(),
    }
}

fn window_size(window: &WebviewWindow) -> Result<(u32, u32), String> {
    let size = window.inner_size().map_err(|e| e.to_string())?;
    Ok((size.width, size.height))
}

pub(crate) async fn on_main<T: Send + 'static>(
    window: WebviewWindow,
    task: impl FnOnce(WebviewWindow) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    // A oneshot is awaited in place: no blocking thread per hop, which
    // matters for the bounds updates a resize sends every frame.
    let (tx, rx) = tokio::sync::oneshot::channel();
    let owner = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = tx.send(task(owner));
        })
        .map_err(|e| e.to_string())?;
    rx.await
        .map_err(|_| "The browser didn't respond".to_string())?
}

/// Whether `seq` is newer than the last update recorded for `key`; records
/// it when it is. Updates without a sequence always apply.
fn newer(seqs: &mut HashMap<ViewKey, u64>, key: &ViewKey, seq: Option<u64>) -> bool {
    let Some(seq) = seq else { return true };
    if seqs.get(key).is_some_and(|&last| last >= seq) {
        return false;
    }
    seqs.insert(key.clone(), seq);
    true
}

fn fresh_bounds(key: &ViewKey, seq: Option<u64>) -> bool {
    BOUNDS_SEQ.with(|seqs| newer(&mut seqs.borrow_mut(), key, seq))
}

/// The view's top-level address, or `None` before it has loaded one.
///
/// Wry's `url()` unwraps WebKit's URL, which is nil for a view that has not
/// loaded anything yet; that panic on the main thread closes the app, so
/// macOS reads WebKit's URL without unwrapping.
pub(crate) fn current_url(view: &WebView) -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        use wry::WebViewExtMacOS;
        unsafe { view.webview().URL() }
            .and_then(|url| url.absoluteString())
            .map(|url| url.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        view.url().ok()
    }
}

fn emit(window: &WebviewWindow, id: &str, kind: &'static str, url: String) {
    let _ = window.emit_to(
        window.label(),
        EVENT,
        BrowserEvent {
            id: id.to_string(),
            kind,
            url,
        },
    );
}

/// Trusts the self-signed certificate of one `host:port`, after the user
/// clicked "Trust & Continue". Returns the normalized key.
#[tauri::command]
pub fn browser_trust_cert(app: tauri::AppHandle, origin_or_url: String) -> Result<String, String> {
    let key = cert_trust_key(&origin_or_url)?;
    with_trusted_certs(&app, |set, path| {
        if set.insert(key.clone()) {
            if let Err(error) = save_trusted_certs(set, path) {
                set.remove(&key);
                return Err(error);
            }
        }
        Ok(key)
    })
}

#[tauri::command]
pub fn browser_untrust_cert(app: tauri::AppHandle, origin_or_url: String) -> Result<(), String> {
    let key = cert_trust_key(&origin_or_url)?;
    with_trusted_certs(&app, |set, path| {
        if set.remove(&key) {
            if let Err(error) = save_trusted_certs(set, path) {
                set.insert(key);
                return Err(error);
            }
        }
        Ok(())
    })
}

/// The trusted `host:port` keys, sorted.
#[tauri::command]
pub fn browser_trusted_certs(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    with_trusted_certs(&app, |set, _| Ok(set.iter().cloned().collect()))
}

fn configure<'a>(
    builder: WebViewBuilder<'a>,
    window: &WebviewWindow,
    id: &str,
    url: &Url,
    rect: Rect,
    app_origin: Option<Url>,
) -> WebViewBuilder<'a> {
    let nav = (window.clone(), id.to_string(), app_origin.clone());
    let load = (window.clone(), id.to_string());
    let title = (window.clone(), id.to_string());
    let popup = (window.clone(), id.to_string(), app_origin);
    let download = (window.clone(), id.to_string());
    let downloaded = (window.clone(), id.to_string());
    let saving = std::sync::Arc::new(std::sync::Mutex::new(std::collections::HashMap::<
        String,
        std::path::PathBuf,
    >::new()));
    let started = saving.clone();
    builder
        .with_url(url.as_str())
        .with_bounds(rect)
        .with_focused(false)
        // Right-click > Inspect Element, to debug pages that misbehave here.
        .with_devtools(true)
        .with_navigation_handler(move |value| {
            let allowed = allowed_navigation(&value, nav.2.as_ref());
            if !allowed {
                emit(&nav.0, &nav.1, "blocked", value);
            }
            allowed
        })
        .with_on_page_load_handler(move |event, url| {
            let kind = match event {
                PageLoadEvent::Started => "loading",
                PageLoadEvent::Finished => {
                    #[cfg(target_os = "macos")]
                    keep_session_cookies(&load.0, &load.1, &url);
                    "loaded"
                }
            };
            emit(&load.0, &load.1, kind, url);
        })
        .with_document_title_changed_handler(move |value| {
            emit(&title.0, &title.1, "title", value);
        })
        // New windows open in the same view; the panel navigates to them.
        .with_new_window_req_handler(move |value, _| {
            if allowed_url(&value, popup.2.as_ref()).is_ok() {
                emit(&popup.0, &popup.1, "popup", value);
            }
            NewWindowResponse::Deny
        })
        // Files save to the user's Downloads folder, under the name the site
        // suggests (wry picks a free one). The panel says where each went.
        .with_download_started_handler(move |value, path| {
            emit(
                &download.0,
                &download.1,
                "download",
                path.to_string_lossy().into_owned(),
            );
            if let Ok(mut saving) = started.lock() {
                saving.insert(value, path.clone());
            }
            true
        })
        // macOS does not say where a finished download went, so the path is
        // remembered from its start.
        .with_download_completed_handler(move |value, path, success| {
            let path = saving
                .lock()
                .ok()
                .and_then(|mut saving| saving.remove(&value))
                .or(path)
                .map(|path| path.to_string_lossy().into_owned())
                .unwrap_or_default();
            let kind = if success {
                "downloaded"
            } else {
                "download-failed"
            };
            emit(&downloaded.0, &downloaded.1, kind, path);
        })
}

#[cfg(target_os = "macos")]
fn build_view(
    window: &WebviewWindow,
    id: &str,
    url: &Url,
    rect: Rect,
    app_origin: Option<Url>,
) -> Result<WebView, String> {
    use wry::{WebViewBuilderExtDarwin, WebViewExtMacOS};
    let view = configure(WebViewBuilder::new(), window, id, url, rect, app_origin)
        .with_data_store_identifier(DATA_STORE_ID)
        .with_user_agent(safari_user_agent(installed_safari_version().as_deref()))
        .build_as_child(window)
        .map_err(|e| e.to_string())?;
    let webview = objc2::rc::Retained::into_super(view.webview());
    let watch = watch::Watch::new(window.clone(), id.to_string(), webview);
    let key = (window.label().to_string(), id.to_string());
    WATCHES.with(|watches| watches.borrow_mut().insert(key, watch));
    Ok(view)
}

/// Reports what `PageLoadEvent` misses: address changes made by the page
/// itself (`history.pushState` in single-page apps) as `url`, and the end
/// of loading as `stopped`, which also comes when a navigation is cancelled
/// or fails and no `loaded` follows.
#[cfg(target_os = "macos")]
mod watch;

/// WKWebView's default user agent stops at "(KHTML, like Gecko)". Sites such as
/// x.com treat that as an unsupported embedded browser and fail their API
/// calls, so the browser presents itself as the Safari the system ships.
#[cfg(any(target_os = "macos", test))]
fn safari_user_agent(version: Option<&str>) -> String {
    let version = version
        .filter(|v| !v.is_empty() && v.chars().all(|c| c.is_ascii_digit() || c == '.'))
        .unwrap_or("18.0");
    format!(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 \
         (KHTML, like Gecko) Version/{version} Safari/605.1.15"
    )
}

#[cfg(target_os = "macos")]
fn installed_safari_version() -> Option<String> {
    use objc2_foundation::{NSBundle, NSString};
    let bundle = NSBundle::bundleWithPath(&NSString::from_str("/Applications/Safari.app"))?;
    let value =
        bundle.objectForInfoDictionaryKey(&NSString::from_str("CFBundleShortVersionString"))?;
    value
        .downcast_ref::<NSString>()
        .map(|value| value.to_string())
}

/// Linux supports child views on X11 only; Wayland sessions get an error.
#[cfg(not(target_os = "macos"))]
fn build_view(
    window: &WebviewWindow,
    id: &str,
    url: &Url,
    rect: Rect,
    app_origin: Option<Url>,
) -> Result<WebView, String> {
    let data_dir = window
        .app_handle()
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("browser");
    CONTEXT.with(|context| {
        let mut context = context.borrow_mut();
        let context = context.get_or_insert_with(|| wry::WebContext::new(Some(data_dir)));
        configure(
            WebViewBuilder::new_with_web_context(context),
            window,
            id,
            url,
            rect,
            app_origin,
        )
        .build_as_child(window)
        .map_err(|e| e.to_string())
    })
}

/// Creates the isolated browser data store without navigating to a website.
///
/// This lets an explicit Chrome import set cookies before the user opens the
/// first page. The view remains hidden until `browser_open` is called.
#[tauri::command]
pub async fn browser_prepare(
    window: WebviewWindow,
    id: String,
    bounds: BrowserBounds,
) -> Result<(), String> {
    on_main(window, move |window| {
        let (width, height) = window_size(&window)?;
        let rect = bounds.physical(width, height)?;
        let key = (window.label().to_string(), id.clone());
        VIEWS.with(|views| {
            if views.borrow().contains_key(&key) {
                return Ok(());
            }
            let blank = Url::parse("about:blank").map_err(|e| e.to_string())?;
            let view = build_view(
                &window,
                &id,
                &blank,
                rect,
                window.config().build.dev_url.clone(),
            )?;
            view.set_visible(false).map_err(|e| e.to_string())?;
            views.borrow_mut().insert(key, view);
            Ok(())
        })
    })
    .await
}

/// Lists the local Google Chrome profiles that can be selected for import.
#[tauri::command]
pub async fn browser_chrome_profiles() -> Result<Vec<ChromeProfile>, String> {
    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(move || {
            chrome_profiles()
                .map_err(|_| {
                    String::from(
                        "Chrome profiles could not be read. You can still sign in in Browser.",
                    )
                })
                .and_then(|profiles| {
                    if profiles.is_empty() {
                        return Err(chrome_profiles_access_error());
                    }
                    Ok(profiles
                        .into_iter()
                        .map(|profile| ChromeProfile {
                            id: profile.profile.profile_id.to_string(),
                            name: profile.profile.display_name,
                        })
                        .collect())
                })
        })
        .await
        .map_err(|_| {
            String::from("Chrome profiles could not be read. You can still sign in in Browser.")
        })?
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("Chrome import is currently available on macOS only.".into())
    }
}

#[cfg(target_os = "macos")]
fn chrome_profiles_access_error() -> String {
    let app = std::env::current_exe()
        .ok()
        .and_then(|path| {
            path.ancestors()
                .find(|ancestor| ancestor.extension().is_some_and(|ext| ext == "app"))
                .map(std::path::Path::to_path_buf)
        })
        .map(|path| path.display().to_string())
        .unwrap_or_else(|| "the Irgatos app bundle".into());
    format!(
        "No Chrome profiles are accessible. In System Settings > Privacy & Security > Full Disk Access, add and enable {app}. Then return here and choose Try again."
    )
}

/// Imports a selected Chrome profile into the isolated child webview.
///
/// This command is intentionally reachable only from the browser panel's
/// explicit import action. It never writes Chrome data or cookie values to
/// logs, app storage, or Tauri IPC.
#[tauri::command]
pub async fn browser_import_chrome_profile(
    window: WebviewWindow,
    id: String,
    profile_id: String,
) -> Result<ChromeImportResult, String> {
    #[cfg(target_os = "macos")]
    {
        let source = tauri::async_runtime::spawn_blocking(move || read_chrome_profile(&profile_id))
            .await
            .map_err(|_| import_error())??;

        let ChromeProfileContents {
            cookies,
            bookmarks,
            history,
        } = source;
        let (imported_cookies, skipped_cookies) = replace_site_cookies(window, id, cookies).await?;

        Ok(ChromeImportResult {
            imported_cookies,
            skipped_cookies,
            bookmarks,
            history,
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, id, profile_id);
        Err("Chrome import is currently available on macOS only.".into())
    }
}

/// Show the browser at `url`, creating its view on first use. `seq` orders
/// this against `browser_set_bounds`: when a newer update already applied,
/// the page still loads but the view keeps that update's placement.
#[tauri::command]
pub async fn browser_open(
    window: WebviewWindow,
    id: String,
    url: String,
    bounds: BrowserBounds,
    seq: Option<u64>,
) -> Result<(), String> {
    on_main(window, move |window| {
        let app_origin = window.config().build.dev_url.clone();
        let url = allowed_url(&url, app_origin.as_ref())?;
        let (width, height) = window_size(&window)?;
        let rect = bounds.physical(width, height)?;
        let key = (window.label().to_string(), id.clone());
        let fresh = fresh_bounds(&key, seq);
        VIEWS.with(|views| {
            if let Some(view) = views.borrow().get(&key) {
                if fresh {
                    view.set_bounds(rect).map_err(|e| e.to_string())?;
                    view.set_visible(true).map_err(|e| e.to_string())?;
                }
                return view.load_url(url.as_str()).map_err(|e| e.to_string());
            }
            let view = build_view(&window, &id, &url, rect, app_origin)?;
            if !fresh {
                view.set_visible(false).map_err(|e| e.to_string())?;
            }
            views.borrow_mut().insert(key, view);
            Ok(())
        })
    })
    .await
}

/// Move the view over its placeholder, or hide it when `bounds` is absent.
/// `seq` grows with every call the panel makes; an update older than one
/// already applied to the view is dropped.
#[tauri::command]
pub async fn browser_set_bounds(
    window: WebviewWindow,
    id: String,
    bounds: Option<BrowserBounds>,
    seq: Option<u64>,
) -> Result<(), String> {
    on_main(window, move |window| {
        let key = (window.label().to_string(), id);
        VIEWS.with(|views| {
            let views = views.borrow();
            let Some(view) = views.get(&key) else {
                return Ok(());
            };
            if !fresh_bounds(&key, seq) {
                return Ok(());
            }
            let size = window_size(&window)?;
            match bounds {
                Some(bounds) => {
                    view.set_bounds(bounds.physical(size.0, size.1)?)
                        .map_err(|e| e.to_string())?;
                    view.set_visible(true).map_err(|e| e.to_string())
                }
                None => view.set_visible(false).map_err(|e| e.to_string()),
            }
        })
    })
    .await
}

#[tauri::command]
pub async fn browser_action(
    window: WebviewWindow,
    id: String,
    action: BrowserAction,
) -> Result<(), String> {
    on_main(window, move |window| {
        VIEWS.with(|views| {
            let views = views.borrow();
            let view = views
                .get(&(window.label().to_string(), id))
                .ok_or("The browser is closed")?;
            let result = match action {
                BrowserAction::Navigate(value) => {
                    let url = allowed_url(&value, window.config().build.dev_url.as_ref())?;
                    view.load_url(url.as_str())
                }
                BrowserAction::Back => view.evaluate_script("history.back()"),
                BrowserAction::Forward => view.evaluate_script("history.forward()"),
                BrowserAction::Reload => view.reload(),
                BrowserAction::Focus => view.focus(),
            };
            result.map_err(|e| e.to_string())
        })
    })
    .await
}

#[tauri::command]
pub async fn browser_close(window: WebviewWindow, id: String) -> Result<(), String> {
    on_main(window, move |window| {
        let key = (window.label().to_string(), id);
        #[cfg(target_os = "macos")]
        WATCHES.with(|watches| watches.borrow_mut().remove(&key));
        BOUNDS_SEQ.with(|seqs| seqs.borrow_mut().remove(&key));
        VIEWS.with(|views| views.borrow_mut().remove(&key));
        Ok(())
    })
    .await
}

/// The page's icon as a `data:` URL for its tab, or `None` when it has none.
/// The app's CSP keeps page origins out of `img-src`, so the icon is fetched
/// here (without the browser's cookies) and handed over inline.
#[tauri::command]
pub async fn browser_favicon(window: WebviewWindow, id: String) -> Result<Option<String>, String> {
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    let app_origin = window.config().build.dev_url.clone();
    on_main(window, move |window| {
        VIEWS.with(|views| {
            let views = views.borrow();
            let view = views
                .get(&(window.label().to_string(), id))
                .ok_or("The browser is closed")?;
            view.evaluate_script_with_callback(FAVICON_SCRIPT, move |raw| {
                let _ = tx.send(raw);
            })
            .map_err(|e| e.to_string())
        })
    })
    .await?;
    tauri::async_runtime::spawn_blocking(move || {
        let raw = rx.recv_timeout(FAVICON_TIMEOUT).ok()?;
        let href = serde_json::from_str::<String>(&raw).unwrap_or(raw);
        let declared = allowed_url(&href, app_origin.as_ref()).ok()?;
        fetch_icon(&declared).or_else(|| {
            let fallback = declared.join("/favicon.ico").ok()?;
            (fallback != declared)
                .then(|| fetch_icon(&fallback))
                .flatten()
        })
    })
    .await
    .map_err(|e| e.to_string())
}

/// Drop a closed window's views. Runs on the main thread from the event loop.
pub fn window_closed(label: &str) {
    #[cfg(target_os = "macos")]
    WATCHES.with(|watches| watches.borrow_mut().retain(|(owner, _), _| owner != label));
    BOUNDS_SEQ.with(|seqs| seqs.borrow_mut().retain(|(owner, _), _| owner != label));
    VIEWS.with(|views| views.borrow_mut().retain(|(owner, _), _| owner != label));
}

#[cfg(test)]
mod tests;
