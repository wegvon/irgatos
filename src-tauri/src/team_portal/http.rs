//! The portal's HTTP server. It listens on 127.0.0.1 only: staff reach it
//! through Boss's Cloudflare Tunnel, which connects to it over loopback.

use std::io::{Read, Write};
use std::net::IpAddr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde_json::json;
use tauri::AppHandle;

use super::api::{self, ApiRequest, ApiResponse, Bridge, Route};
use super::portal::Portal;

pub(super) const PAGE: &str = "/team.html";
const MAX_IN_FLIGHT: usize = 16;
const MAX_STREAMS: usize = 32;
const RECV_POLL: Duration = Duration::from_millis(250);
const KEEPALIVE: Duration = Duration::from_secs(15);
/// How long a start waits for a port a previous server is letting go of.
const LISTENER_WAIT: Duration = Duration::from_secs(2);
const PAGE_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; \
    img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; \
    base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
/// Shown until the portal's own page is part of the build.
const FALLBACK_PAGE: &str = "<!doctype html><meta charset=utf-8><meta name=viewport \
    content=\"width=device-width,initial-scale=1\"><title>Irgatos Team</title>\
    <p style=\"font:16px system-ui;padding:24px\">Irgatos Team Portal is starting up. \
    Please try again in a moment.</p>";

pub(super) struct Running {
    stop: Arc<AtomicBool>,
    stopped: mpsc::Receiver<()>,
    listener: Option<JoinHandle<()>>,
    pub port: u16,
}

impl Running {
    pub fn stop(mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if self.stopped.recv_timeout(LISTENER_WAIT) == Err(mpsc::RecvTimeoutError::Disconnected) {
            if let Some(listener) = self.listener.take() {
                let _ = listener.join();
            }
        }
    }
}

struct Slot(Arc<AtomicUsize>);

impl Slot {
    fn take(pool: &Arc<AtomicUsize>, max: usize) -> Option<Self> {
        if pool.fetch_add(1, Ordering::SeqCst) >= max {
            pool.fetch_sub(1, Ordering::SeqCst);
            return None;
        }
        Some(Self(Arc::clone(pool)))
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

fn header<'a>(request: &'a tiny_http::Request, name: &str) -> Option<&'a str> {
    request
        .headers()
        .iter()
        .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str())
}

/// Cloudflare's view of the visitor when it is there, else the peer: every
/// visitor arrives from the tunnel on loopback.
pub(super) fn client_key(cf_ip: Option<&str>, peer: Option<IpAddr>) -> String {
    cf_ip
        .and_then(|ip| ip.trim().parse::<IpAddr>().ok())
        .or(peer)
        .map(|ip| ip.to_canonical().to_string())
        .unwrap_or_else(|| "unknown".into())
}

/// No `Origin`, or one naming the same host the request was sent to.
pub(super) fn same_origin(origin: Option<&str>, host: Option<&str>) -> bool {
    let Some(origin) = origin else {
        return true;
    };
    let Some(host) = host else {
        return false;
    };
    url::Url::parse(origin).is_ok_and(|url| {
        let authority = match (url.host_str(), url.port()) {
            (Some(name), Some(port)) => format!("{name}:{port}"),
            (Some(name), None) => name.to_string(),
            _ => return false,
        };
        authority.eq_ignore_ascii_case(host)
    })
}

/// The bundled file a GET may fetch: the page, or a hashed Vite bundle.
pub(super) fn static_path(path: &str) -> Option<String> {
    if path == "/" || path == PAGE {
        return Some(PAGE.into());
    }
    path.strip_prefix("/assets/")
        .filter(|name| {
            !name.is_empty()
                && !name.starts_with('.')
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        })
        .map(|_| path.to_string())
}

fn respond(
    request: tiny_http::Request,
    status: u16,
    content_type: &str,
    body: Vec<u8>,
    extra: &[(&str, String)],
) {
    let mut response = tiny_http::Response::from_data(body).with_status_code(status);
    let defaults = [
        ("Content-Type", content_type.to_string()),
        ("Cache-Control", "no-store".into()),
        ("X-Content-Type-Options", "nosniff".into()),
        ("X-Frame-Options", "DENY".into()),
        ("Referrer-Policy", "no-referrer".into()),
    ];
    for (name, value) in defaults
        .iter()
        .filter(|(name, _)| !extra.iter().any(|(given, _)| given == name))
        .chain(extra.iter())
    {
        if let Ok(header) = tiny_http::Header::from_bytes(name.as_bytes(), value.as_bytes()) {
            response = response.with_header(header);
        }
    }
    let _ = request.respond(response);
}

fn respond_api(request: tiny_http::Request, reply: ApiResponse) {
    let mut extra = Vec::new();
    if let Some(cookie) = reply.set_cookie {
        extra.push(("Set-Cookie", cookie));
    }
    if let Some(wait) = reply.retry_after {
        extra.push(("Retry-After", wait.to_string()));
    }
    respond(
        request,
        reply.status,
        "application/json; charset=utf-8",
        reply.body.to_string().into_bytes(),
        &extra,
    );
}

/// Whether `path` is one of the bundled frontend files, so a missing one
/// is a 404 rather than the resolver's fallback to the app's `index.html`.
pub(super) fn bundled(app: &AppHandle, path: &str) -> bool {
    static KEYS: std::sync::OnceLock<std::collections::HashSet<String>> =
        std::sync::OnceLock::new();
    KEYS.get_or_init(|| {
        app.asset_resolver()
            .iter()
            .map(|(key, _)| format!("/{}", key.trim_start_matches('/')))
            .collect()
    })
    .contains(path)
}

/// A bundled file's bytes and MIME type by path, or `None`.
pub(super) type Assets = dyn Fn(&str) -> Option<(Vec<u8>, String)> + Send + Sync;

/// The app's own bundled frontend files.
pub(super) fn app_assets(app: AppHandle) -> impl Fn(&str) -> Option<(Vec<u8>, String)> {
    move |path| {
        bundled(&app, path)
            .then(|| app.asset_resolver().get(path.to_string()))
            .flatten()
            .map(|asset| (asset.bytes, asset.mime_type))
    }
}

fn serve_static(request: tiny_http::Request, assets: &Assets, path: &str) {
    let asset = assets(path);
    let page = path == PAGE;
    let csp = ("Content-Security-Policy", PAGE_CSP.to_string());
    match asset {
        Some((bytes, _)) if page => {
            respond(request, 200, "text/html; charset=utf-8", bytes, &[csp])
        }
        Some((bytes, mime)) => {
            let cache = (
                "Cache-Control",
                "public, max-age=31536000, immutable".into(),
            );
            respond(request, 200, &mime, bytes, &[cache])
        }
        None if page => respond(
            request,
            503,
            "text/html; charset=utf-8",
            FALLBACK_PAGE.as_bytes().to_vec(),
            &[csp],
        ),
        None => respond_api(
            request,
            super::portal::Refusal::new(404, "Not found").into(),
        ),
    }
}

fn too_many() -> ApiResponse {
    super::portal::Refusal {
        status: 429,
        error: "Too many requests at once. Try again shortly.".into(),
        retry_after: Some(1),
    }
    .into()
}

fn send_chunk(writer: &mut impl Write, text: &str) -> std::io::Result<()> {
    write!(writer, "{:x}\r\n{text}\r\n", text.len())?;
    writer.flush()
}

/// Streams one member's change notes until the server stops, the member is
/// signed out (their channel closes) or the browser goes.
fn stream_events(
    request: tiny_http::Request,
    portal: &Portal,
    session: Option<&str>,
    stop: &AtomicBool,
) {
    let member = match portal.authenticate(session) {
        Ok(member) => member,
        Err(refusal) => return respond_api(request, refusal.into()),
    };
    let Some(_slot) = portal.member_slot(&member.id, true) else {
        return respond_api(request, too_many());
    };
    let subscription = portal.events.subscribe(&member.id);
    // A sign-out between the check and the subscribe must still end it.
    if portal.authenticate(session).is_err() {
        return respond_api(
            request,
            super::portal::Refusal::new(401, "Sign in again.").into(),
        );
    }
    let mut writer = request.into_writer();
    let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\n\
        Transfer-Encoding: chunked\r\nCache-Control: no-store\r\nConnection: close\r\n\
        X-Content-Type-Options: nosniff\r\nX-Accel-Buffering: no\r\n\r\n";
    if writer.write_all(head.as_bytes()).is_err()
        || send_chunk(&mut writer, "retry: 3000\n: connected\n\n").is_err()
    {
        return;
    }
    let mut last = Instant::now();
    while !stop.load(Ordering::SeqCst) {
        let chunk = match subscription.rx.recv_timeout(RECV_POLL) {
            Ok(message) => format!("data: {message}\n\n"),
            Err(mpsc::RecvTimeoutError::Timeout) if last.elapsed() >= KEEPALIVE => {
                // The session's idle and age limits hold for streams too.
                if !session.is_some_and(|token| portal.still_valid(token)) {
                    break;
                }
                ": keepalive\n\n".to_string()
            }
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        };
        if send_chunk(&mut writer, &chunk).is_err() {
            return;
        }
        last = Instant::now();
    }
    let _ = writer.write_all(b"0\r\n\r\n").and_then(|()| writer.flush());
}

pub(super) fn serve(
    mut request: tiny_http::Request,
    assets: &Assets,
    portal: &Portal,
    bridge: &dyn Bridge,
    stop: &AtomicBool,
) {
    let method = request.method().as_str().to_ascii_uppercase();
    let path = request
        .url()
        .split('?')
        .next()
        .unwrap_or_default()
        .to_string();
    let session = header(&request, "Cookie")
        .and_then(api::cookie_value)
        .map(str::to_string);
    if !path.starts_with("/api/") {
        return match static_path(&path).filter(|_| method == "GET") {
            Some(path) => serve_static(request, assets, &path),
            None => respond_api(
                request,
                super::portal::Refusal::new(404, "Not found").into(),
            ),
        };
    }
    let route = api::route(&method, &path);
    if route == Some(Route::Events) {
        return stream_events(request, portal, session.as_deref(), stop);
    }
    // Signed-in routes take one of the member's few slots before any body is
    // read, so neither an outsider nor one member can tie up the server.
    let client = client_key(
        header(&request, "CF-Connecting-IP"),
        request.remote_addr().map(|addr| addr.ip()),
    );
    let _login = if route == Some(Route::Login) {
        match portal.login_slot(&client) {
            Some(slot) => Some(slot),
            None => return respond_api(request, too_many()),
        }
    } else {
        None
    };
    let needs_member = !matches!(route, None | Some(Route::Login) | Some(Route::Logout));
    let _slot = if needs_member {
        let member = match portal.authenticate(session.as_deref()) {
            Ok(member) => member,
            Err(refusal) => return respond_api(request, refusal.into()),
        };
        match portal.member_slot(&member.id, false) {
            Some(slot) => Some(slot),
            None => return respond_api(request, too_many()),
        }
    } else {
        None
    };
    let limit = match route {
        Some(Route::Upload) => api::MAX_UPLOAD_BYTES,
        Some(_) if method == "POST" => api::MAX_JSON_BYTES,
        _ => 0,
    };
    let declared = header(&request, "Content-Length").and_then(|v| v.trim().parse::<u64>().ok());
    if declared.is_some_and(|length| length > limit as u64) {
        let refusal = super::portal::Refusal::new(413, "Request too large");
        return respond_api(request, refusal.into());
    }
    let mut body = Vec::new();
    if limit > 0 {
        let read = request
            .as_reader()
            .take(limit as u64 + 1)
            .read_to_end(&mut body);
        if read.is_err() || body.len() > limit {
            let refusal = super::portal::Refusal::new(413, "Request too large");
            return respond_api(request, refusal.into());
        }
    }
    let file_name = header(&request, "X-File-Name").map(|name| {
        url::form_urlencoded::parse(format!("n={name}").as_bytes())
            .next()
            .map(|(_, value)| value.into_owned())
            .unwrap_or_default()
    });
    let api_request = ApiRequest {
        client,
        https: header(&request, "X-Forwarded-Proto")
            .is_some_and(|proto| proto.trim().eq_ignore_ascii_case("https")),
        same_origin: same_origin(header(&request, "Origin"), header(&request, "Host")),
        content_type: header(&request, "Content-Type").map(str::to_string),
        file_name,
        method,
        path,
        session,
        body,
    };
    let reply = api::handle(portal, bridge, api_request);
    respond_api(request, reply);
}

/// Listens on 127.0.0.1:`port` only and serves each request on its own
/// thread, at most `MAX_IN_FLIGHT` calls and `MAX_STREAMS` streams at once.
pub(super) fn listen(
    port: u16,
    handle: impl Fn(tiny_http::Request, &AtomicBool) + Send + Sync + 'static,
) -> Result<Running, String> {
    let deadline = Instant::now() + LISTENER_WAIT;
    let server = loop {
        match tiny_http::Server::http(("127.0.0.1", port)) {
            Ok(server) => break server,
            Err(_) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            Err(error) => return Err(format!("Port {port} is not free: {error}")),
        }
    };
    // The port actually bound, which differs from `port` only when it is 0.
    let port = server
        .server_addr()
        .to_ip()
        .map_or(port, |addr| addr.port());
    let stop = Arc::new(AtomicBool::new(false));
    let stopping = Arc::clone(&stop);
    let (stopped_tx, stopped) = mpsc::channel::<()>();
    let in_flight = Arc::new(AtomicUsize::new(0));
    let streams = Arc::new(AtomicUsize::new(0));
    let handle = Arc::new(handle);
    let listener = std::thread::Builder::new()
        .name("team-portal".into())
        .spawn(move || {
            while !stopping.load(Ordering::SeqCst) {
                let request = match server.recv_timeout(RECV_POLL) {
                    Ok(Some(request)) => request,
                    Ok(None) => continue,
                    Err(_) => {
                        std::thread::sleep(RECV_POLL);
                        continue;
                    }
                };
                let stream = request.method().as_str().eq_ignore_ascii_case("GET")
                    && request.url().split('?').next() == Some("/api/events");
                let slot = if stream {
                    Slot::take(&streams, MAX_STREAMS)
                } else {
                    Slot::take(&in_flight, MAX_IN_FLIGHT)
                };
                let Some(slot) = slot else {
                    // shortcut: answered on the listener thread, so a flood never spawns threads.
                    let body = json!({"ok": false, "error": "Busy, try again"});
                    let json = "application/json; charset=utf-8";
                    respond(request, 503, json, body.to_string().into_bytes(), &[]);
                    continue;
                };
                let (handle, stopping) = (Arc::clone(&handle), Arc::clone(&stopping));
                std::thread::spawn(move || {
                    let _slot = slot;
                    // A panic stays on this thread; the listener keeps going.
                    handle(request, &stopping);
                });
            }
            drop(server);
            drop(stopped_tx);
        })
        .map_err(|error| error.to_string())?;
    Ok(Running {
        stop,
        stopped,
        listener: Some(listener),
        port,
    })
}
