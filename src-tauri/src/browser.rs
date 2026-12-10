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

/// File under the app data folder listing the `host:port` servers whose
/// self-signed certificates the user chose to trust.
const TRUSTED_CERTS_FILE: &str = "browser-trusted-certs.json";

/// The trusted set and the file it lives in, loaded on first use.
static TRUSTED_CERTS: std::sync::Mutex<Option<(PathBuf, BTreeSet<String>)>> =
    std::sync::Mutex::new(None);

/// The trust key for an address or bare `host[:port]`: `lowercase_host:port`,
/// with HTTPS's 443 when no port is given. Only HTTPS servers have
/// certificates, and wildcards or credentials are refused.
fn cert_trust_key(value: &str) -> Result<String, String> {
    let value = value.trim();
    let invalid = || format!("\"{value}\" isn't a server address");
    if value.is_empty() || value.contains('*') {
        return Err(invalid());
    }
    let address = if value.contains("://") {
        value.to_string()
    } else {
        format!("https://{value}")
    };
    let url = Url::parse(&address).map_err(|_| invalid())?;
    if url.scheme() != "https" {
        return Err("Only HTTPS servers have certificates to trust".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(invalid());
    }
    let host = url
        .host_str()
        .filter(|host| !host.is_empty())
        .ok_or_else(invalid)?;
    let port = url.port_or_known_default().ok_or_else(invalid)?;
    Ok(format!("{}:{port}", host.to_ascii_lowercase()))
}

/// The trust key for a TLS challenge's host and port.
#[cfg(any(target_os = "macos", test))]
fn space_key(host: &str, port: isize) -> Option<String> {
    let port = u16::try_from(port)
        .ok()
        .filter(|port| *port > 0)
        .unwrap_or(443);
    let host = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    cert_trust_key(&format!("{host}:{port}")).ok()
}

fn with_trusted_certs<T>(
    app: &tauri::AppHandle,
    task: impl FnOnce(&mut BTreeSet<String>, &Path) -> Result<T, String>,
) -> Result<T, String> {
    let mut guard = TRUSTED_CERTS.lock().map_err(|e| e.to_string())?;
    if guard.is_none() {
        let path = app
            .path()
            .app_data_dir()
            .map_err(|e| e.to_string())?
            .join(TRUSTED_CERTS_FILE);
        let set = load_trusted_certs(&path)?;
        *guard = Some((path, set));
    }
    let (path, set) = guard.as_mut().ok_or("Trusted certificates unavailable")?;
    task(set, path)
}

fn load_trusted_certs(path: &Path) -> Result<BTreeSet<String>, String> {
    let (saved, _) = crate::state_file::read_json_or_recover::<Vec<String>>(path)?;
    // Keys are re-checked so a hand-edited file can't widen trust.
    Ok(saved
        .unwrap_or_default()
        .iter()
        .filter_map(|key| cert_trust_key(key).ok())
        .collect())
}

fn save_trusted_certs(set: &BTreeSet<String>, path: &Path) -> Result<(), String> {
    crate::state_file::write_json_atomic(path, &set.iter().collect::<Vec<_>>(), true)
}

/// Whether the user trusted the self-signed certificate of `key`.
#[cfg(target_os = "macos")]
fn cert_trusted(app: &tauri::AppHandle, key: &str) -> bool {
    with_trusted_certs(app, |set, _| Ok(set.contains(key))).unwrap_or(false)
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
mod watch {
    use std::ffi::c_void;

    use objc2::{
        class, define_class,
        encode::{Encoding, RefEncode},
        msg_send,
        rc::Retained,
        runtime::{AnyObject, Bool, Sel},
        AllocAnyThread, DefinedClass,
    };
    use objc2_foundation::{NSDictionary, NSObject, NSObjectProtocol, NSString, NSURL};
    use objc2_web_kit::WKWebView;
    use tauri::{Manager, WebviewWindow};

    const KEYS: [&str; 2] = ["URL", "loading"];

    pub(super) struct Ivars {
        window: WebviewWindow,
        id: String,
    }

    define_class!(
        // SAFETY: NSObject has no subclassing requirements and `PageObserver`
        // does not implement `Drop`.
        #[unsafe(super(NSObject))]
        #[name = "IrgatBrowserPageObserver"]
        #[ivars = Ivars]
        pub(super) struct PageObserver;

        unsafe impl NSObjectProtocol for PageObserver {}

        impl PageObserver {
            #[unsafe(method(observeValueForKeyPath:ofObject:change:context:))]
            fn observe(
                &self,
                path: Option<&NSString>,
                object: Option<&AnyObject>,
                _change: *mut AnyObject,
                _context: *mut c_void,
            ) {
                let (Some(path), Some(view)) =
                    (path, object.and_then(|object| object.downcast_ref::<WKWebView>()))
                else {
                    return;
                };
                let Ivars { window, id } = self.ivars();
                match path.to_string().as_str() {
                    "URL" => {
                        let url = unsafe { view.URL() }
                            .and_then(|url| url.absoluteString())
                            .map(|url| url.to_string())
                            .filter(|url| url.starts_with("http:") || url.starts_with("https:"));
                        if let Some(url) = url {
                            super::emit(window, id, "url", url);
                        }
                    }
                    "loading" if !unsafe { view.isLoading() } => {
                        super::emit(window, id, "stopped", String::new());
                    }
                    _ => {}
                }
            }
        }
    );

    /// `SecTrustRef`, typed so message encodings match WebKit's.
    #[repr(C)]
    pub(super) struct SecTrust {
        _private: [u8; 0],
    }

    unsafe impl RefEncode for SecTrust {
        const ENCODING_REF: Encoding = Encoding::Pointer(&Encoding::Struct("__SecTrust", &[]));
    }

    /// `NSURLSessionAuthChallengeDisposition` values.
    const USE_CREDENTIAL: isize = 0;
    const DEFAULT_HANDLING: isize = 1;
    /// NSURLErrorDomain codes for a certificate the system does not trust:
    /// `NSURLErrorSecureConnectionFailed` (also a name mismatch, e.g. a
    /// public certificate reached by IP) through `...NotYetValid`.
    const CERT_ERRORS: std::ops::RangeInclusive<isize> = -1204..=-1200;

    type ChallengeHandler = block2::Block<dyn Fn(isize, *mut AnyObject)>;

    pub(super) struct DelegateIvars {
        /// Whether the user trusted this `host:port`'s certificate.
        is_trusted: Box<dyn Fn(&str) -> bool>,
        /// Reports a load refused for its certificate, with its `host:port`.
        on_cert_error: Box<dyn Fn(String)>,
        /// Wry's own delegate; everything this class does not handle goes there.
        original: Retained<AnyObject>,
    }

    define_class!(
        // SAFETY: NSObject has no subclassing requirements and `NavDelegate`
        // does not implement `Drop`.
        #[unsafe(super(NSObject))]
        #[name = "IrgatBrowserNavDelegate"]
        #[ivars = DelegateIvars]
        pub(super) struct NavDelegate;

        unsafe impl NSObjectProtocol for NavDelegate {}

        impl NavDelegate {
            #[unsafe(method(respondsToSelector:))]
            fn responds(&self, sel: Sel) -> Bool {
                let own: Bool = unsafe { msg_send![super(self), respondsToSelector: sel] };
                let theirs: Bool =
                    unsafe { msg_send![&*self.ivars().original, respondsToSelector: sel] };
                Bool::new(own.as_bool() || theirs.as_bool())
            }

            #[unsafe(method(forwardingTargetForSelector:))]
            fn forward(&self, sel: Sel) -> *mut AnyObject {
                let original = &self.ivars().original;
                let theirs: Bool = unsafe { msg_send![&**original, respondsToSelector: sel] };
                if theirs.as_bool() {
                    Retained::as_ptr(original).cast_mut()
                } else {
                    unsafe { msg_send![super(self), forwardingTargetForSelector: sel] }
                }
            }

            #[unsafe(method(webView:didReceiveAuthenticationChallenge:completionHandler:))]
            fn challenge(
                &self,
                view: *mut AnyObject,
                challenge: &AnyObject,
                handler: &ChallengeHandler,
            ) {
                let DelegateIvars { is_trusted, original, .. } = self.ivars();
                let space: Option<Retained<AnyObject>> =
                    unsafe { msg_send![challenge, protectionSpace] };
                let Some(space) = space else {
                    return handler.call((DEFAULT_HANDLING, std::ptr::null_mut()));
                };
                let method: Option<Retained<NSString>> =
                    unsafe { msg_send![&*space, authenticationMethod] };
                if method.is_none_or(|m| m.to_string() != "NSURLAuthenticationMethodServerTrust") {
                    let sel = objc2::sel!(webView:didReceiveAuthenticationChallenge:completionHandler:);
                    let theirs: Bool = unsafe { msg_send![&**original, respondsToSelector: sel] };
                    if theirs.as_bool() {
                        let _: () = unsafe {
                            msg_send![
                                &**original,
                                webView: view,
                                didReceiveAuthenticationChallenge: challenge,
                                completionHandler: handler
                            ]
                        };
                        return;
                    }
                    return handler.call((DEFAULT_HANDLING, std::ptr::null_mut()));
                }
                let host: Option<Retained<NSString>> = unsafe { msg_send![&*space, host] };
                let port: isize = unsafe { msg_send![&*space, port] };
                let trust: *mut SecTrust = unsafe { msg_send![&*space, serverTrust] };
                let key = host.and_then(|host| super::space_key(&host.to_string(), port));
                // Only a server the user explicitly trusted skips the system's
                // check; every other one gets macOS's normal verdict.
                if !trust.is_null() && key.is_some_and(|key| is_trusted(&key)) {
                    let credential: Option<Retained<AnyObject>> = unsafe {
                        msg_send![class!(NSURLCredential), credentialForTrust: trust]
                    };
                    if let Some(credential) = credential {
                        return handler.call((USE_CREDENTIAL, Retained::as_ptr(&credential).cast_mut()));
                    }
                }
                handler.call((DEFAULT_HANDLING, std::ptr::null_mut()));
            }

            /// A top-level load the system refused for its certificate becomes
            /// `cert-error`, so the panel can offer to trust that server.
            #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
            fn failed(
                &self,
                view: Option<&AnyObject>,
                navigation: *mut AnyObject,
                error: &AnyObject,
            ) {
                let DelegateIvars { on_cert_error, original, .. } = self.ivars();
                let code: isize = unsafe { msg_send![error, code] };
                let domain: Option<Retained<NSString>> = unsafe { msg_send![error, domain] };
                if CERT_ERRORS.contains(&code)
                    && domain.is_some_and(|d| d.to_string() == "NSURLErrorDomain")
                {
                    if let Some(key) = failing_url(error, view)
                        .and_then(|url| super::cert_trust_key(&url).ok())
                    {
                        on_cert_error(key);
                    }
                }
                let sel = objc2::sel!(webView:didFailProvisionalNavigation:withError:);
                let theirs: Bool = unsafe { msg_send![&**original, respondsToSelector: sel] };
                if theirs.as_bool() {
                    let _: () = unsafe {
                        msg_send![
                            &**original,
                            webView: view,
                            didFailProvisionalNavigation: navigation,
                            withError: error
                        ]
                    };
                }
            }
        }
    );

    /// The address a failed load was for: the error's failing URL (string or
    /// NSURL form), else the view's own address.
    fn failing_url(error: &AnyObject, view: Option<&AnyObject>) -> Option<String> {
        let info: Option<Retained<NSDictionary>> = unsafe { msg_send![error, userInfo] };
        let lookup = |key: &str| {
            let key = NSString::from_str(key);
            info.as_ref().and_then(|info| info.objectForKey(&key))
        };
        let from_string = lookup("NSErrorFailingURLStringKey")
            .and_then(|value| value.downcast::<NSString>().ok())
            .map(|value| value.to_string());
        let as_url = |value: Retained<AnyObject>| {
            value
                .downcast::<NSURL>()
                .ok()
                .and_then(|url| url.absoluteString())
                .map(|url| url.to_string())
        };
        from_string
            .or_else(|| lookup("NSErrorFailingURLKey").and_then(as_url))
            .or_else(|| {
                let url: Option<Retained<AnyObject>> = unsafe { msg_send![view?, URL] };
                url.and_then(as_url)
            })
    }

    impl NavDelegate {
        fn new(
            original: Retained<AnyObject>,
            is_trusted: impl Fn(&str) -> bool + 'static,
            on_cert_error: impl Fn(String) + 'static,
        ) -> Retained<Self> {
            let delegate = Self::alloc().set_ivars(DelegateIvars {
                is_trusted: Box::new(is_trusted),
                on_cert_error: Box::new(on_cert_error),
                original,
            });
            unsafe { msg_send![super(delegate), init] }
        }
    }

    /// Observes one view until dropped.
    pub(super) struct Watch {
        observer: Retained<PageObserver>,
        view: Retained<WKWebView>,
        delegate: Retained<NavDelegate>,
    }

    impl Watch {
        pub(super) fn new(window: WebviewWindow, id: String, view: Retained<WKWebView>) -> Self {
            let original: Option<Retained<AnyObject>> =
                unsafe { msg_send![&*view, navigationDelegate] };
            let original = original.unwrap_or_else(|| unsafe { msg_send![class!(NSObject), new] });
            let (app, emitter, emit_id) = (window.app_handle().clone(), window.clone(), id.clone());
            let delegate = NavDelegate::new(
                original,
                move |key| super::cert_trusted(&app, key),
                move |key| super::emit(&emitter, &emit_id, "cert-error", key),
            );
            // WebKit holds its delegate weakly; `Watch` keeps this one alive.
            let _: () = unsafe { msg_send![&*view, setNavigationDelegate: &*delegate] };
            let observer = PageObserver::alloc().set_ivars(Ivars { window, id });
            let observer: Retained<PageObserver> = unsafe { msg_send![super(observer), init] };
            for key in KEYS {
                let key = NSString::from_str(key);
                unsafe {
                    let _: () = msg_send![
                        &*view,
                        addObserver: &*observer,
                        forKeyPath: &*key,
                        options: 0usize,
                        context: std::ptr::null_mut::<c_void>()
                    ];
                }
            }
            Self {
                observer,
                view,
                delegate,
            }
        }
    }

    impl Drop for Watch {
        fn drop(&mut self) {
            let original = &self.delegate.ivars().original;
            let _: () = unsafe { msg_send![&*self.view, setNavigationDelegate: &**original] };
            for key in KEYS {
                let key = NSString::from_str(key);
                unsafe {
                    let _: () = msg_send![
                        &*self.view,
                        removeObserver: &*self.observer,
                        forKeyPath: &*key
                    ];
                }
            }
        }
    }

    /// Drives the delegate with real Objective-C objects standing in for
    /// wry's delegate and WebKit's challenge and error objects.
    #[cfg(test)]
    mod tests {
        use super::*;
        use std::{
            cell::RefCell,
            rc::Rc,
            sync::atomic::{AtomicUsize, Ordering},
        };

        static FINISHED: AtomicUsize = AtomicUsize::new(0);

        define_class!(
            #[unsafe(super(NSObject))]
            #[name = "IrgatTestWryDelegate"]
            struct FakeWry;

            impl FakeWry {
                #[unsafe(method(webView:didFinishNavigation:))]
                fn finished(&self, _view: *mut AnyObject, _navigation: *mut AnyObject) {
                    FINISHED.fetch_add(1, Ordering::SeqCst);
                }
            }
        );

        struct SpaceIvars {
            method: &'static str,
            host: &'static str,
            port: isize,
        }

        define_class!(
            #[unsafe(super(NSObject))]
            #[name = "IrgatTestProtectionSpace"]
            #[ivars = SpaceIvars]
            struct FakeSpace;

            impl FakeSpace {
                #[unsafe(method_id(authenticationMethod))]
                fn method(&self) -> Retained<NSString> {
                    NSString::from_str(self.ivars().method)
                }
                #[unsafe(method_id(host))]
                fn host(&self) -> Retained<NSString> {
                    NSString::from_str(self.ivars().host)
                }
                #[unsafe(method(port))]
                fn port(&self) -> isize {
                    self.ivars().port
                }
                #[unsafe(method(serverTrust))]
                fn trust(&self) -> *mut SecTrust {
                    std::ptr::null_mut()
                }
            }
        );

        define_class!(
            #[unsafe(super(NSObject))]
            #[name = "IrgatTestChallenge"]
            #[ivars = Retained<FakeSpace>]
            struct FakeChallenge;

            impl FakeChallenge {
                #[unsafe(method_id(protectionSpace))]
                fn space(&self) -> Retained<FakeSpace> {
                    self.ivars().clone()
                }
            }
        );

        fn wry() -> Retained<AnyObject> {
            let wry: Retained<FakeWry> =
                unsafe { msg_send![<FakeWry as objc2::ClassType>::class(), new] };
            Retained::into_super(Retained::into_super(wry))
        }

        fn delegate(
            trusted: &'static [&'static str],
        ) -> (Retained<NavDelegate>, Rc<RefCell<Vec<String>>>) {
            let errors = Rc::new(RefCell::new(Vec::new()));
            let seen = errors.clone();
            let delegate = NavDelegate::new(
                wry(),
                move |key| trusted.contains(&key),
                move |key| seen.borrow_mut().push(key),
            );
            (delegate, errors)
        }

        fn responds(object: &AnyObject, sel: Sel) -> bool {
            let value: Bool = unsafe { msg_send![object, respondsToSelector: sel] };
            value.as_bool()
        }

        #[test]
        fn forwards_what_it_does_not_handle_to_wrys_delegate() {
            let (delegate, _) = delegate(&[]);
            let object: &AnyObject = &delegate;
            assert!(responds(object, objc2::sel!(webView:didFinishNavigation:)));
            assert!(responds(
                object,
                objc2::sel!(webView:didReceiveAuthenticationChallenge:completionHandler:)
            ));
            // Nothing claims a method neither object has, so WebKit keeps
            // its own behaviour for it.
            assert!(!responds(object, objc2::sel!(webView:didCommitNavigation:)));
            let before = FINISHED.load(Ordering::SeqCst);
            let null = std::ptr::null_mut::<AnyObject>();
            let _: () = unsafe { msg_send![object, webView: null, didFinishNavigation: null] };
            assert_eq!(FINISHED.load(Ordering::SeqCst), before + 1);
        }

        fn decide(
            trusted: &'static [&'static str],
            method: &'static str,
            host: &'static str,
            port: isize,
        ) -> isize {
            let (delegate, errors) = delegate(trusted);
            let space = FakeSpace::alloc().set_ivars(SpaceIvars { method, host, port });
            let space: Retained<FakeSpace> = unsafe { msg_send![super(space), init] };
            let challenge = FakeChallenge::alloc().set_ivars(space);
            let challenge: Retained<FakeChallenge> = unsafe { msg_send![super(challenge), init] };
            let decided = Rc::new(RefCell::new(None));
            let record = decided.clone();
            let handler = block2::RcBlock::new(move |disposition: isize, _: *mut AnyObject| {
                *record.borrow_mut() = Some(disposition);
            });
            let null = std::ptr::null_mut::<AnyObject>();
            let _: () = unsafe {
                msg_send![
                    &*delegate,
                    webView: null,
                    didReceiveAuthenticationChallenge: &*challenge,
                    completionHandler: &*handler
                ]
            };
            assert!(errors.borrow().is_empty(), "challenges never report errors");
            let disposition = decided.borrow().expect("the handler is always called");
            disposition
        }

        #[test]
        fn leaves_certificates_to_macos_unless_the_server_is_trusted_with_a_trust_object() {
            const SERVER_TRUST: &str = "NSURLAuthenticationMethodServerTrust";
            assert_eq!(
                decide(&[], SERVER_TRUST, "185.98.60.9", 8007),
                DEFAULT_HANDLING
            );
            // Trusted, but without a certificate to vouch for nothing is accepted.
            assert_eq!(
                decide(&["185.98.60.9:8007"], SERVER_TRUST, "185.98.60.9", 8007),
                DEFAULT_HANDLING
            );
            // Other challenges, such as HTTP passwords, keep the default.
            assert_eq!(
                decide(
                    &["185.98.60.9:8007"],
                    "NSURLAuthenticationMethodHTTPBasic",
                    "185.98.60.9",
                    8007
                ),
                DEFAULT_HANDLING
            );
        }

        define_class!(
            #[unsafe(super(NSObject))]
            #[name = "IrgatTestWebView"]
            struct FakeView;

            impl FakeView {
                #[unsafe(method_id(URL))]
                fn url(&self) -> Retained<NSURL> {
                    NSURL::URLWithString(&NSString::from_str("https://pve.lan:8006/")).unwrap()
                }
            }
        );

        fn info(key: &str, value: &AnyObject) -> Retained<AnyObject> {
            let key = NSString::from_str(key);
            unsafe { msg_send![class!(NSDictionary), dictionaryWithObject: value, forKey: &*key] }
        }

        fn fail(
            code: isize,
            info: Option<Retained<AnyObject>>,
            view: Option<&AnyObject>,
        ) -> Vec<String> {
            let (delegate, errors) = delegate(&[]);
            let domain = NSString::from_str("NSURLErrorDomain");
            let info = info
                .as_deref()
                .map_or(std::ptr::null(), |info| info as *const AnyObject);
            let error: Retained<AnyObject> = unsafe {
                msg_send![class!(NSError), errorWithDomain: &*domain, code: code, userInfo: info]
            };
            let null = std::ptr::null_mut::<AnyObject>();
            let view = view.map_or(null, |view| view as *const AnyObject as *mut AnyObject);
            let _: () = unsafe {
                msg_send![
                    &*delegate,
                    webView: view,
                    didFailProvisionalNavigation: null,
                    withError: &*error
                ]
            };
            let errors = errors.borrow().clone();
            errors
        }

        fn fail_with(code: isize, url: &str) -> Vec<String> {
            fail(
                code,
                Some(info("NSErrorFailingURLStringKey", &NSString::from_str(url))),
                None,
            )
        }

        #[test]
        fn reports_certificate_failures_with_their_host_and_port_only() {
            let pbs = "https://185.98.60.9:8007/#/dashboard";
            for code in [-1200, -1201, -1202, -1203, -1204] {
                assert_eq!(fail_with(code, pbs), ["185.98.60.9:8007"], "code {code}");
            }
            // A timeout or offline host is not a certificate problem.
            assert!(fail_with(-1001, pbs).is_empty());
            assert!(fail_with(-1009, pbs).is_empty());
            assert!(fail_with(-1205, pbs).is_empty());
        }

        #[test]
        fn finds_the_failing_server_without_the_string_key() {
            let url = NSURL::URLWithString(&NSString::from_str("https://idrac.lan:443/x")).unwrap();
            assert_eq!(
                fail(-1202, Some(info("NSErrorFailingURLKey", &url)), None),
                ["idrac.lan:443"]
            );
            let view: Retained<FakeView> =
                unsafe { msg_send![<FakeView as objc2::ClassType>::class(), new] };
            assert_eq!(fail(-1202, None, Some(&view)), ["pve.lan:8006"]);
            assert!(fail(-1202, None, None).is_empty());
        }
    }
}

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

/// Finds the page's declared icon, falling back to the site's `/favicon.ico`.
const FAVICON_SCRIPT: &str = r#"(() => {
  const links = [...document.querySelectorAll('link[rel~="icon" i], link[rel="shortcut icon" i]')];
  const link = links.find((l) => l.href && !/mask/i.test(l.rel)) || null;
  return new URL(link ? link.getAttribute("href") : "/favicon.ico", document.baseURI).href;
})()"#;
const FAVICON_MAX_BYTES: u64 = 256 * 1024;
const FAVICON_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(4);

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

fn fetch_icon(url: &Url) -> Option<String> {
    use base64::Engine;
    use std::io::Read;
    let response = ureq::AgentBuilder::new()
        .timeout(FAVICON_TIMEOUT)
        .build()
        .get(url.as_str())
        .call()
        .ok()?;
    let mime = icon_mime(response.content_type(), url.path())?;
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(FAVICON_MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.is_empty() || bytes.len() as u64 > FAVICON_MAX_BYTES {
        return None;
    }
    let data = base64::engine::general_purpose::STANDARD.encode(bytes);
    Some(format!("data:{mime};base64,{data}"))
}

/// Only images go back to the app, whatever the server claims to send.
fn icon_mime(content_type: &str, path: &str) -> Option<&'static str> {
    let mime = match content_type.trim().to_ascii_lowercase().as_str() {
        "image/png" => "image/png",
        "image/x-icon" | "image/vnd.microsoft.icon" | "image/ico" => "image/x-icon",
        "image/svg+xml" => "image/svg+xml",
        "image/gif" => "image/gif",
        "image/jpeg" | "image/jpg" => "image/jpeg",
        "image/webp" => "image/webp",
        // Some servers send icons as octet-stream or text/plain.
        "" | "application/octet-stream" | "text/plain" => {
            let path = path.to_ascii_lowercase();
            if path.ends_with(".ico") {
                "image/x-icon"
            } else if path.ends_with(".png") {
                "image/png"
            } else {
                return None;
            }
        }
        _ => return None,
    };
    Some(mime)
}

/// Drop a closed window's views. Runs on the main thread from the event loop.
pub fn window_closed(label: &str) {
    #[cfg(target_os = "macos")]
    WATCHES.with(|watches| watches.borrow_mut().retain(|(owner, _), _| owner != label));
    BOUNDS_SEQ.with(|seqs| seqs.borrow_mut().retain(|(owner, _), _| owner != label));
    VIEWS.with(|views| views.borrow_mut().retain(|(owner, _), _| owner != label));
}

#[cfg(target_os = "macos")]
const MAX_IMPORTED_HISTORY: usize = 1_000;

#[cfg(target_os = "macos")]
struct ChromeProfileContents {
    cookies: Vec<ChromeCookie>,
    bookmarks: Vec<BrowserBookmark>,
    history: Vec<BrowserHistoryEntry>,
}

#[cfg(target_os = "macos")]
fn import_error() -> String {
    "Chrome could not be imported. You can still sign in inside Browser.".into()
}

#[cfg(target_os = "macos")]
fn read_chrome_profile(profile_id: &str) -> Result<ChromeProfileContents, String> {
    let profiles = chrome_profiles().map_err(|_| import_error())?;
    let profile = profiles
        .into_iter()
        .find(|profile| profile.profile.profile_id.to_string() == profile_id)
        .ok_or_else(import_error)?;
    let profile_path = PathBuf::from(profile.profile.path);
    let snapshot = read(
        ReadRequest::browser("chrome")
            .profile(profile_id)
            .timeout(Duration::from_secs(30)),
    )
    .map_err(|_| import_error())?;

    // Bookmarks and history have no secrets and are only returned after this
    // explicit action. A missing one does not prevent usable session import.
    let bookmarks = read_bookmarks(&profile_path).unwrap_or_default();
    let history = read_history(&profile_path).unwrap_or_default();
    // Chrome also keeps CHIPS (partitioned) copies that can share a name, host
    // and path with the real first-party sign-in cookie. WebKit has no
    // partitions, so writing one would overwrite the first-party value.
    let cookies = snapshot
        .into_detailed_cookies()
        .into_iter()
        .filter(|detailed| {
            !matches!(detailed.context.top_frame_site_key.as_deref(), Some(key) if !key.is_empty())
        })
        .map(DetailedCookie::into_cookie)
        .collect();
    Ok(ChromeProfileContents {
        cookies,
        bookmarks,
        history,
    })
}

/// How long Browser's cookie store may take to confirm an import.
#[cfg(target_os = "macos")]
const COOKIE_STORE_TIMEOUT: Duration = Duration::from_secs(30);

/// Makes Browser's cookies for every imported site match Chrome's.
///
/// Merging is what kept sites signed out after an import: cookies Browser
/// already held for a site (an old session, a signed-out marker, a host-only
/// copy of a domain cookie) stayed beside Chrome's, and the site saw the old
/// state. So each site's existing cookies are deleted first, then Chrome's are
/// written, and every WebKit write is confirmed before open pages reload. A
/// cookie only counts as imported once WebKit has confirmed it.
#[cfg(target_os = "macos")]
async fn replace_site_cookies(
    window: WebviewWindow,
    id: String,
    cookies: Vec<ChromeCookie>,
) -> Result<(usize, usize), String> {
    use block2::RcBlock;
    use objc2_foundation::{NSArray, NSHTTPCookie};
    use std::{
        collections::HashSet,
        ptr::NonNull,
        sync::{mpsc, Arc},
        time::Instant,
    };

    let deadline = Instant::now() + COOKIE_STORE_TIMEOUT;
    let sites: Arc<HashSet<String>> = Arc::new(
        cookies
            .iter()
            .map(|cookie| cookie_host(&cookie.domain))
            .filter(|host| !host.is_empty())
            .collect(),
    );

    // 1. Delete what Browser already holds for those sites.
    let (planned_tx, planned_rx) = mpsc::channel::<usize>();
    let (deleted_tx, deleted_rx) = mpsc::channel::<()>();
    let view_id = id.clone();
    on_main(window.clone(), move |window| {
        let store = cookie_store(&window, &view_id)?;
        let target = store.clone();
        let block = RcBlock::new(move |all: NonNull<NSArray<NSHTTPCookie>>| {
            let stale: Vec<_> = unsafe { all.as_ref() }
                .to_vec()
                .into_iter()
                .filter(|cookie| covered_by(&sites, &cookie_host(&cookie.domain().to_string())))
                .collect();
            let _ = planned_tx.send(stale.len());
            for cookie in stale {
                let done = deleted_tx.clone();
                unsafe {
                    target.deleteCookie_completionHandler(
                        &cookie,
                        Some(&RcBlock::new(move || {
                            let _ = done.send(());
                        })),
                    );
                }
            }
        });
        unsafe { store.getAllCookies(&block) };
        Ok(())
    })
    .await?;
    tauri::async_runtime::spawn_blocking(move || {
        let planned = planned_rx
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .map_err(|_| import_error())?;
        wait_for(&deleted_rx, planned, deadline);
        Ok::<_, String>(())
    })
    .await
    .map_err(|_| import_error())??;

    // 2. Write Chrome's cookies and wait until WebKit has stored each one.
    let (set_tx, set_rx) = mpsc::channel::<()>();
    let view_id = id.clone();
    let (planned, unusable) = on_main(window.clone(), move |window| {
        let store = cookie_store(&window, &view_id)?;
        let (mut planned, mut unusable) = (0, 0);
        for source in &cookies {
            let Some(cookie) = ns_cookie(source) else {
                unusable += 1;
                continue;
            };
            let done = set_tx.clone();
            unsafe {
                store.setCookie_completionHandler(
                    &cookie,
                    Some(&RcBlock::new(move || {
                        let _ = done.send(());
                    })),
                );
            }
            planned += 1;
        }
        Ok((planned, unusable))
    })
    .await?;
    let stored = tauri::async_runtime::spawn_blocking(move || wait_for(&set_rx, planned, deadline))
        .await
        .map_err(|_| import_error())?;

    // 3. Pages already open still show the state they loaded with.
    on_main(window, |window| {
        reload_pages(&window);
        Ok(())
    })
    .await?;

    Ok((stored, unusable + (planned - stored)))
}

/// The cookie store shared by every Browser view (one pinned data store).
#[cfg(target_os = "macos")]
fn cookie_store(
    window: &WebviewWindow,
    id: &str,
) -> Result<objc2::rc::Retained<objc2_web_kit::WKHTTPCookieStore>, String> {
    use wry::WebViewExtMacOS;
    VIEWS.with(|views| {
        let views = views.try_borrow().map_err(|_| import_error())?;
        let view = views
            .get(&(window.label().to_string(), id.to_string()))
            .ok_or("Open the browser panel, then try the import again.")?;
        Ok(unsafe {
            view.webview()
                .configuration()
                .websiteDataStore()
                .httpCookieStore()
        })
    })
}

/// Reloads this window's Browser tabs that show a web page. A tab that has
/// not loaded anything yet, such as the hidden view an import prepares, has
/// no URL (see `current_url`) and is left alone.
#[cfg(target_os = "macos")]
fn reload_pages(window: &WebviewWindow) {
    let label = window.label();
    VIEWS.with(|views| {
        let Ok(views) = views.try_borrow() else {
            return;
        };
        for ((owner, _), view) in views.iter() {
            if owner != label {
                continue;
            }
            let shows_page = current_url(view)
                .is_some_and(|url| url.starts_with("http:") || url.starts_with("https:"));
            if shows_page {
                let _ = view.reload();
            }
        }
    });
}

/// Builds the WebKit cookie for one Chrome cookie.
///
/// Chrome writes subdomain-wide cookies with a leading dot ("`.x.com`") and
/// host-only ones without; `NSHTTPCookie` reads the domain the same way, so
/// it is passed through unchanged. (Wry's `set_cookie` drops the dot, which
/// turned domain cookies host-only and left sites with two `ct0` values.)
#[cfg(target_os = "macos")]
fn ns_cookie(source: &ChromeCookie) -> Option<objc2::rc::Retained<objc2_foundation::NSHTTPCookie>> {
    let same_site = match source.same_site {
        1 => Some("lax"),
        2 => Some("strict"),
        _ => None,
    };
    web_cookie(WebCookie {
        name: &source.name,
        value: &source.value,
        domain: &source.domain,
        path: &source.path,
        // A session cookie gets an end date, or WebKit drops it at quit.
        expires: source.expires.map_or_else(kept_until, |at| at as f64),
        secure: source.secure,
        http_only: source.http_only,
        same_site,
    })
}

/// How long a sign-in that a site meant to end with the browser is kept.
///
/// WebKit forgets cookies without an end date when the app quits, and the
/// sign-in of many sites is exactly such a cookie (Apple's `myacinfo`), so an
/// update or a restart signed the user out. Chrome keeps them across
/// restarts; so does Browser, for this long.
#[cfg(target_os = "macos")]
const SESSION_KEPT: Duration = Duration::from_secs(30 * 24 * 60 * 60);

#[cfg(target_os = "macos")]
fn kept_until() -> f64 {
    (std::time::SystemTime::now() + SESSION_KEPT)
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0.0, |at| at.as_secs_f64())
}

#[cfg(target_os = "macos")]
struct WebCookie<'a> {
    name: &'a str,
    value: &'a str,
    domain: &'a str,
    path: &'a str,
    /// Seconds since 1970.
    expires: f64,
    secure: bool,
    http_only: bool,
    same_site: Option<&'a str>,
}

#[cfg(target_os = "macos")]
fn web_cookie(source: WebCookie) -> Option<objc2::rc::Retained<objc2_foundation::NSHTTPCookie>> {
    use objc2::runtime::AnyObject;
    use objc2_foundation::{
        NSDate, NSHTTPCookie, NSHTTPCookieDomain, NSHTTPCookieExpires, NSHTTPCookieName,
        NSHTTPCookiePath, NSHTTPCookiePropertyKey, NSHTTPCookieSecure, NSHTTPCookieValue,
        NSMutableDictionary, NSString,
    };

    let name = source.name.trim();
    let domain = source.domain.trim();
    if name.is_empty() || domain.trim_start_matches('.').is_empty() {
        return None;
    }
    let name = NSString::from_str(name);
    let value = NSString::from_str(source.value);
    let path = NSString::from_str(if source.path.is_empty() {
        "/"
    } else {
        source.path
    });
    let domain = NSString::from_str(domain);
    let on = NSString::from_str("TRUE");
    unsafe {
        let properties: objc2::rc::Retained<
            NSMutableDictionary<NSHTTPCookiePropertyKey, AnyObject>,
        > = NSMutableDictionary::from_slices(
            &[
                NSHTTPCookieName,
                NSHTTPCookieValue,
                NSHTTPCookiePath,
                NSHTTPCookieDomain,
            ],
            &[&*name, &*value, &*path, &*domain],
        );
        let expires = NSDate::dateWithTimeIntervalSince1970(source.expires);
        properties.insert(NSHTTPCookieExpires, &*expires);
        // Flags are only added when set, so "FALSE" is never read as set.
        if source.secure {
            properties.insert(NSHTTPCookieSecure, &*on);
        }
        if source.http_only {
            properties.insert(&*NSString::from_str("HttpOnly"), &*on);
        }
        if let Some(same_site) = source.same_site {
            properties.insert(
                &*NSString::from_str("SameSite"),
                &*NSString::from_str(same_site),
            );
        }
        NSHTTPCookie::cookieWithProperties(&properties)
    }
}

/// Gives the loaded site's cookies without an end date one, so the sign-ins
/// made in Browser itself outlive a restart too. Runs on the main thread
/// after a page loads, at most once a minute per site, and only touches the
/// cookies of the page's site, its sibling hosts included (a sign-in kept by
/// `api.x.com` for a page on `app.x.com`); a cookie is rewritten once,
/// since it has an end date from then on.
#[cfg(target_os = "macos")]
fn keep_session_cookies(window: &WebviewWindow, id: &str, url: &str) {
    use block2::RcBlock;
    use objc2_foundation::{NSArray, NSHTTPCookie};
    use std::{ptr::NonNull, sync::Mutex, time::Instant};

    static LAST: Mutex<Option<HashMap<String, Instant>>> = Mutex::new(None);
    const EVERY: Duration = Duration::from_secs(60);
    const MAX_SITES: usize = 256;
    let Some(host) = page_host(url) else { return };
    let site = site_of(&host).to_string();
    {
        let Ok(mut last) = LAST.lock() else { return };
        let last = last.get_or_insert_with(HashMap::new);
        if last.get(&site).is_some_and(|at| at.elapsed() < EVERY) {
            return;
        }
        if last.len() >= MAX_SITES {
            last.retain(|_, at| at.elapsed() < EVERY);
        }
        last.insert(site.clone(), Instant::now());
    }
    let Ok(store) = cookie_store(window, id) else {
        return;
    };
    let target = store.clone();
    let block = RcBlock::new(move |all: NonNull<NSArray<NSHTTPCookie>>| {
        let until = kept_until();
        for cookie in unsafe { all.as_ref() }.to_vec() {
            if !cookie.isSessionOnly()
                || !in_site(&site, &cookie_host(&cookie.domain().to_string()))
            {
                continue;
            }
            let same_site = cookie
                .sameSitePolicy()
                .map(|policy| policy.to_string().to_lowercase());
            let kept = web_cookie(WebCookie {
                name: &cookie.name().to_string(),
                value: &cookie.value().to_string(),
                domain: &cookie.domain().to_string(),
                path: &cookie.path().to_string(),
                expires: until,
                secure: cookie.isSecure(),
                http_only: cookie.isHTTPOnly(),
                same_site: same_site
                    .as_deref()
                    .filter(|policy| matches!(*policy, "lax" | "strict")),
            });
            if let Some(kept) = kept {
                unsafe { target.setCookie_completionHandler(&kept, None) };
            }
        }
    });
    unsafe { store.getAllCookies(&block) };
}

/// A cookie domain as a bare lowercase host (`.X.com` → `x.com`).
#[cfg(any(target_os = "macos", test))]
fn cookie_host(domain: &str) -> String {
    domain.trim().trim_start_matches('.').to_ascii_lowercase()
}

/// The lowercase host of a loaded web page, or `None` for other addresses.
#[cfg(any(target_os = "macos", test))]
fn page_host(url: &str) -> Option<String> {
    let url = Url::parse(url).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    url.host_str()
        .filter(|host| !host.is_empty())
        .map(str::to_ascii_lowercase)
}

/// The site `host` belongs to: roughly its registrable domain, the last two
/// labels, or three under a country's public second level such as `co.uk`.
/// IP addresses and single-label hosts are their own site. WebKit blocks
/// third-party cookies, so the cookies a site's pages use are its own.
#[cfg(any(target_os = "macos", test))]
fn site_of(host: &str) -> &str {
    const PUBLIC_SECOND_LEVEL: [&str; 12] = [
        "ac", "co", "com", "edu", "gob", "go", "gov", "mil", "ne", "net", "or", "org",
    ];
    if host
        .trim_matches(['[', ']'])
        .parse::<std::net::IpAddr>()
        .is_ok()
    {
        return host;
    }
    let labels: Vec<&str> = host.split('.').collect();
    let keep = match labels.as_slice() {
        [.., second, top] if top.len() == 2 && PUBLIC_SECOND_LEVEL.contains(second) => 3,
        _ => 2,
    };
    if labels.len() <= keep {
        return host;
    }
    let cut: usize = labels[..labels.len() - keep]
        .iter()
        .map(|label| label.len() + 1)
        .sum();
    &host[cut..]
}

/// Whether a cookie for `domain` (a bare host, see `cookie_host`) belongs to
/// `site`: the site itself or any host under it.
#[cfg(any(target_os = "macos", test))]
fn in_site(site: &str, domain: &str) -> bool {
    !site.is_empty()
        && (domain == site
            || domain
                .strip_suffix(site)
                .is_some_and(|rest| rest.ends_with('.')))
}

/// Whether `host` is one of `sites` or a subdomain of one.
#[cfg(any(target_os = "macos", test))]
fn covered_by(sites: &std::collections::HashSet<String>, host: &str) -> bool {
    let mut rest = host;
    loop {
        if sites.contains(rest) {
            return true;
        }
        match rest.split_once('.') {
            Some((_, parent)) if !parent.is_empty() => rest = parent,
            _ => return false,
        }
    }
}

/// Counts confirmations until `count` arrive, the deadline passes, or every
/// sender is gone. Returns how many arrived.
#[cfg(any(target_os = "macos", test))]
fn wait_for(
    rx: &std::sync::mpsc::Receiver<()>,
    count: usize,
    deadline: std::time::Instant,
) -> usize {
    let mut done = 0;
    while done < count {
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        if rx.recv_timeout(left).is_err() {
            break;
        }
        done += 1;
    }
    done
}

#[cfg(target_os = "macos")]
fn read_bookmarks(profile_path: &Path) -> Result<Vec<BrowserBookmark>, String> {
    let contents =
        fs::read_to_string(profile_path.join("Bookmarks")).map_err(|_| import_error())?;
    let document: serde_json::Value =
        serde_json::from_str(&contents).map_err(|_| import_error())?;
    let mut bookmarks = Vec::new();
    if let Some(roots) = document.get("roots").and_then(serde_json::Value::as_object) {
        for root in roots.values() {
            collect_bookmarks(root, &mut bookmarks);
        }
    }
    Ok(bookmarks)
}

#[cfg(target_os = "macos")]
fn collect_bookmarks(node: &serde_json::Value, bookmarks: &mut Vec<BrowserBookmark>) {
    if let Some(url) = node.get("url").and_then(serde_json::Value::as_str) {
        if let Ok(url) = Url::parse(url) {
            if matches!(url.scheme(), "http" | "https") {
                bookmarks.push(BrowserBookmark {
                    name: node
                        .get("name")
                        .and_then(serde_json::Value::as_str)
                        .filter(|name| !name.trim().is_empty())
                        .unwrap_or(url.as_str())
                        .to_owned(),
                    url: url.into(),
                });
            }
        }
    }
    if let Some(children) = node.get("children").and_then(serde_json::Value::as_array) {
        for child in children {
            collect_bookmarks(child, bookmarks);
        }
    }
}

#[cfg(target_os = "macos")]
fn read_history(profile_path: &Path) -> Result<Vec<BrowserHistoryEntry>, String> {
    with_copied_sqlite(&profile_path.join("History"), "History", |path| {
        let connection = rusqlite::Connection::open_with_flags(
            path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|_| import_error())?;
        let mut statement = connection
            .prepare(
                "SELECT url, title, last_visit_time
                 FROM urls
                 WHERE url LIKE 'http://%' OR url LIKE 'https://%'
                 ORDER BY last_visit_time DESC
                 LIMIT ?1",
            )
            .map_err(|_| import_error())?;
        let rows = statement
            .query_map([MAX_IMPORTED_HISTORY as i64], |row| {
                let url: String = row.get(0)?;
                let title: Option<String> = row.get(1)?;
                let last_visited: i64 = row.get(2)?;
                Ok((url, title, last_visited))
            })
            .map_err(|_| import_error())?;
        let mut history = Vec::new();
        for row in rows {
            let (url, title, last_visited) = row.map_err(|_| import_error())?;
            if let Ok(url) = Url::parse(&url) {
                if matches!(url.scheme(), "http" | "https") {
                    let title = title.unwrap_or_default();
                    history.push(BrowserHistoryEntry {
                        title: if title.trim().is_empty() {
                            url.as_str().to_owned()
                        } else {
                            title
                        },
                        url: url.into(),
                        last_visited: chromium_timestamp_to_unix(last_visited),
                    });
                }
            }
        }
        Ok(history)
    })
}

/// Reads a SQLite snapshot so an active Chrome process never blocks import.
#[cfg(target_os = "macos")]
fn with_copied_sqlite<T>(
    source: &Path,
    filename: &str,
    read: impl FnOnce(&Path) -> Result<T, String>,
) -> Result<T, String> {
    let directory =
        std::env::temp_dir().join(format!("irgat-chrome-import-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&directory).map_err(|_| import_error())?;
    let copied = directory.join(filename);
    let result = (|| {
        fs::copy(source, &copied).map_err(|_| import_error())?;
        for suffix in ["-wal", "-shm"] {
            let sidecar = PathBuf::from(format!("{}{}", source.display(), suffix));
            if sidecar.exists() {
                fs::copy(
                    sidecar,
                    PathBuf::from(format!("{}{}", copied.display(), suffix)),
                )
                .map_err(|_| import_error())?;
            }
        }
        read(&copied)
    })();
    let _ = fs::remove_dir_all(directory);
    result
}

#[cfg(target_os = "macos")]
fn chromium_timestamp_to_unix(value: i64) -> Option<i64> {
    value.checked_div(1_000_000)?.checked_sub(11_644_473_600)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn import_replaces_a_site_and_its_subdomains_only() {
        let sites: std::collections::HashSet<String> = [".X.com", "accounts.example.org"]
            .iter()
            .map(|d| cookie_host(d))
            .collect();
        assert!(covered_by(&sites, &cookie_host("x.com")));
        assert!(covered_by(&sites, &cookie_host(".x.com")));
        assert!(covered_by(&sites, "api.x.com"));
        assert!(covered_by(&sites, "a.accounts.example.org"));
        // A parent or a sibling of an imported host keeps its cookies.
        assert!(!covered_by(&sites, "example.org"));
        assert!(!covered_by(&sites, "mail.example.org"));
        assert!(!covered_by(&sites, "notx.com"));
        assert!(!covered_by(&sites, "com"));
    }

    #[test]
    fn session_cookies_are_kept_for_the_loaded_site_only() {
        assert_eq!(
            page_host("https://Mail.Example.org/inbox").as_deref(),
            Some("mail.example.org")
        );
        assert_eq!(page_host("about:blank"), None);
        assert_eq!(page_host("data:text/html,hi"), None);
        assert_eq!(site_of("mail.example.org"), "example.org");
        assert_eq!(site_of("a.b.example.org"), "example.org");
        assert_eq!(site_of("example.org"), "example.org");
        assert_eq!(site_of("www.bbc.co.uk"), "bbc.co.uk");
        assert_eq!(site_of("bbc.co.uk"), "bbc.co.uk");
        assert_eq!(site_of("x.de"), "x.de");
        assert_eq!(site_of("app.x.de"), "x.de");
        assert_eq!(site_of("t.co"), "t.co");
        assert_eq!(site_of("shop.example.com.tr"), "example.com.tr");
        assert_eq!(site_of("localhost"), "localhost");
        assert_eq!(site_of("192.168.1.20"), "192.168.1.20");
        assert_eq!(site_of("[::1]"), "[::1]");

        let site = site_of("app.example.org");
        assert!(in_site(site, &cookie_host(".example.org")));
        assert!(in_site(site, &cookie_host("app.example.org")));
        // A sibling API host's sign-in is kept too.
        assert!(in_site(site, &cookie_host("api.example.org")));
        assert!(!in_site(site, &cookie_host("ample.org")));
        assert!(!in_site(site, &cookie_host("example.org.evil.test")));
        assert!(!in_site(site, &cookie_host("other.test")));
        assert!(!in_site("", "example.org"));
    }

    #[test]
    fn cert_trust_keys_are_one_lowercase_host_and_port() {
        assert_eq!(
            cert_trust_key("https://185.98.60.9:8007/#/dashboard").unwrap(),
            "185.98.60.9:8007"
        );
        assert_eq!(
            cert_trust_key("PVE.Example.LAN:8006").unwrap(),
            "pve.example.lan:8006"
        );
        assert_eq!(
            cert_trust_key("https://idrac.local").unwrap(),
            "idrac.local:443"
        );
        assert_eq!(cert_trust_key(" [::1]:9443 ").unwrap(), "[::1]:9443");
        for bad in [
            "",
            "   ",
            "*.example.com",
            "https://*:8006",
            "http://185.98.60.9:8007",
            "file:///etc/hosts",
            "https://user:pass@host:8006",
            "https://:8006",
            "host:99999",
        ] {
            assert!(cert_trust_key(bad).is_err(), "{bad:?} should be refused");
        }
    }

    #[test]
    fn trusted_certs_round_trip_and_drop_edited_wildcards() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(TRUSTED_CERTS_FILE);
        assert!(load_trusted_certs(&path).unwrap().is_empty());
        std::fs::write(
            &path,
            r#"["PVE.lan:8006", "*.evil.test:443", "185.98.60.9:8007"]"#,
        )
        .unwrap();
        let set = load_trusted_certs(&path).unwrap();
        assert_eq!(
            set.iter().map(String::as_str).collect::<Vec<_>>(),
            ["185.98.60.9:8007", "pve.lan:8006"]
        );
        save_trusted_certs(&set, &path).unwrap();
        assert_eq!(load_trusted_certs(&path).unwrap(), set);
    }

    #[test]
    fn challenge_hosts_map_to_the_same_keys() {
        assert_eq!(
            space_key("185.98.60.9", 8007).as_deref(),
            Some("185.98.60.9:8007")
        );
        assert_eq!(space_key("PVE.lan", 0).as_deref(), Some("pve.lan:443"));
        assert_eq!(space_key("::1", 8006).as_deref(), Some("[::1]:8006"));
        assert_eq!(space_key("", 443), None);
        assert_eq!(
            space_key("185.98.60.9", 8007),
            cert_trust_key("https://185.98.60.9:8007/").ok()
        );
    }

    #[test]
    fn stale_bounds_updates_are_dropped() {
        let mut seqs = HashMap::new();
        let a = ("w".to_string(), "a".to_string());
        let b = ("w".to_string(), "b".to_string());
        assert!(newer(&mut seqs, &a, Some(5)));
        assert!(!newer(&mut seqs, &a, Some(4)));
        assert!(!newer(&mut seqs, &a, Some(5)));
        assert!(newer(&mut seqs, &b, Some(1)));
        assert!(newer(&mut seqs, &a, Some(6)));
        assert!(newer(&mut seqs, &a, None));
        assert_eq!(seqs[&a], 6);
    }

    #[test]
    fn waiting_stops_at_the_count_the_deadline_or_when_senders_are_gone() {
        use std::{
            sync::mpsc,
            time::{Duration, Instant},
        };
        let (tx, rx) = mpsc::channel();
        for _ in 0..3 {
            tx.send(()).unwrap();
        }
        let soon = Instant::now() + Duration::from_millis(50);
        assert_eq!(wait_for(&rx, 2, soon), 2);
        assert_eq!(wait_for(&rx, 5, soon), 1);
        drop(tx);
        assert_eq!(wait_for(&rx, 1, Instant::now() + Duration::from_secs(5)), 0);
    }

    #[test]
    fn favicons_must_be_images() {
        assert_eq!(icon_mime("image/png", "/x"), Some("image/png"));
        assert_eq!(icon_mime("Image/SVG+XML", "/i"), Some("image/svg+xml"));
        assert_eq!(
            icon_mime("application/octet-stream", "/favicon.ico"),
            Some("image/x-icon")
        );
        assert_eq!(icon_mime("text/html", "/favicon.ico"), None);
        assert_eq!(icon_mime("text/plain", "/icon"), None);
    }

    #[test]
    fn presents_as_safari() {
        assert_eq!(
            safari_user_agent(Some("26.1")),
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 \
             (KHTML, like Gecko) Version/26.1 Safari/605.1.15"
        );
        for bad in [None, Some(""), Some("26.1; evil")] {
            assert!(safari_user_agent(bad).ends_with("Version/18.0 Safari/605.1.15"));
        }
    }

    #[test]
    fn opens_only_web_addresses_outside_the_app() {
        let app = Url::parse("http://localhost:1420").unwrap();
        for value in [
            "https://example.com",
            "http://example.com/",
            "http://100.64.237.24:8088/",
            "http://localhost:3000",
            "http://127.0.0.1:8080/a",
            "http://[::1]:5173/a",
        ] {
            assert!(allowed_url(value, Some(&app)).is_ok(), "{value}");
        }
        for value in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "tauri://localhost",
            "https://tauri.localhost",
            "http://asset.localhost/a",
            "http://ipc.localhost/cmd",
            "http://localhost:1420/app",
            "https://user:pass@example.com",
            "data:text/html,hi",
            "about:blank",
            "not a url",
        ] {
            assert!(allowed_url(value, Some(&app)).is_err(), "{value}");
        }
    }

    #[test]
    fn pages_may_load_inline_documents_but_not_app_or_file_urls() {
        let app = Url::parse("http://localhost:1420").unwrap();
        for value in [
            "about:blank",
            "about:srcdoc",
            "data:text/html,hi",
            "https://a.test",
        ] {
            assert!(allowed_navigation(value, Some(&app)), "{value}");
        }
        for value in [
            "file:///etc/passwd",
            "tauri://localhost",
            "http://localhost:1420/",
            "irgatartifact://x",
        ] {
            assert!(!allowed_navigation(value, Some(&app)), "{value}");
        }
    }

    #[test]
    fn bounds_scale_with_ui_zoom_and_stay_inside_the_window() {
        let bounds = BrowserBounds {
            x: 100.0,
            y: 50.0,
            width: 2000.0,
            height: 300.0,
            viewport_width: 1000.0,
        };
        let rect = bounds.physical(2000, 1200).unwrap();
        let wry::dpi::Position::Physical(position) = rect.position else {
            panic!("physical position");
        };
        let wry::dpi::Size::Physical(size) = rect.size else {
            panic!("physical size");
        };
        assert_eq!((position.x, position.y), (200, 100));
        assert_eq!((size.width, size.height), (1800, 600));

        let empty = BrowserBounds {
            width: 0.0,
            ..bounds
        };
        assert!(empty.physical(2000, 1200).is_err());
    }
}
