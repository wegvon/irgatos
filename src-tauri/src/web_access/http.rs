use super::*;

pub(super) fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

pub(super) fn new_token() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

pub(super) fn read_config(dir: &Path) -> Config {
    crate::state_file::read_json_or_recover::<Config>(&dir.join(CONFIG_FILE))
        .ok()
        .and_then(|(config, _)| config)
        .unwrap_or_default()
}

pub(super) fn load_token(dir: &Path) -> Result<String, String> {
    let path = dir.join(TOKEN_FILE);
    if let Ok(token) = std::fs::read_to_string(&path) {
        let token = token.trim().to_string();
        if valid_token(&token) {
            return Ok(token);
        }
    }
    let token = new_token();
    crate::voice::store_secret(&path, &token)?;
    Ok(token)
}

pub(super) fn valid_token(token: &str) -> bool {
    (32..=128).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// Loopback always; an address Tailscale hands out to tailnet devices only
/// while this Mac is on a tailnet (`tailnet`). Without Tailscale, the same
/// range is carrier-grade NAT, shared with strangers.
pub(super) fn allowed_peer(ip: IpAddr, tailnet: bool) -> bool {
    ip.to_canonical().is_loopback() || (tailnet && tailnet_address(ip))
}

/// Constant-time comparison, so response timing says nothing about the token.
pub(super) fn same_token(given: &str, token: &str) -> bool {
    given.len() == token.len()
        && given
            .bytes()
            .zip(token.bytes())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0
}

pub(super) fn header<'a>(request: &'a tiny_http::Request, name: &str) -> Option<&'a str> {
    request
        .headers()
        .iter()
        .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str())
}

pub(super) fn cookie_token(cookies: &str) -> Option<&str> {
    cookies.split(';').find_map(|pair| {
        let (name, value) = pair.trim().split_once('=')?;
        (name == COOKIE).then_some(value)
    })
}

pub(super) fn presented_token(request: &tiny_http::Request) -> Option<String> {
    if let Some(bearer) = header(request, "Authorization").and_then(|v| v.strip_prefix("Bearer ")) {
        return Some(bearer.trim().to_string());
    }
    header(request, "Cookie")
        .and_then(cookie_token)
        .map(str::to_string)
}

pub(super) fn query_param(url: &str, name: &str) -> Option<String> {
    let query = url.split_once('?')?.1;
    url::form_urlencoded::parse(query.as_bytes())
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.into_owned())
}

pub(super) fn query_object(url: &str) -> Value {
    let mut object = serde_json::Map::new();
    if let Some((_, query)) = url.split_once('?') {
        for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
            if key != "token" {
                object.insert(key.into_owned(), Value::String(value.into_owned()));
            }
        }
    }
    Value::Object(object)
}

/// How one request should be answered, decided before anything is relayed.
#[derive(Debug, PartialEq)]
pub(super) enum Route {
    Page,
    /// A bundled file the page needs: public, like the page itself.
    Static(String),
    /// `/?token=…` with the right token: set the cookie and drop the token from the URL.
    Login,
    Api {
        action: String,
        write: bool,
    },
    /// The change stream, served here rather than relayed.
    Events,
    Reject(u16, &'static str),
}

/// A request for the change stream, told apart before a slot is taken so
/// streams draw on their own pool.
pub(super) fn is_event_stream(method: &str, url: &str) -> bool {
    method.eq_ignore_ascii_case("GET")
        && url.split('?').next() == Some(&format!("/api/{EVENTS_ACTION}")[..])
}

/// Hashed Vite bundles and the few public files; nothing else of the app.
pub(super) fn static_path(path: &str) -> bool {
    if PUBLIC_FILES.contains(&path) {
        return true;
    }
    path.strip_prefix("/assets/").is_some_and(|name| {
        !name.is_empty()
            && !name.starts_with('.')
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    })
}

pub(super) fn route(
    method: &str,
    url: &str,
    peer: Option<IpAddr>,
    token: &str,
    presented: Option<&str>,
    write_header: bool,
) -> Route {
    if !peer.is_some_and(|ip| allowed_peer(ip, true)) {
        return Route::Reject(403, "Only this Mac and your Tailscale devices can connect.");
    }
    let path = url.split('?').next().unwrap_or_default();
    let get = method.eq_ignore_ascii_case("GET");
    if path == "/" && get {
        // A wrong token still gets the page, which then asks for it again.
        if query_param(url, "token").is_some_and(|given| same_token(&given, token)) {
            return Route::Login;
        }
        return Route::Page;
    }
    if get && static_path(path) {
        return Route::Static(path.to_string());
    }
    let Some(action) = path.strip_prefix("/api/") else {
        return Route::Reject(404, "Not found");
    };
    if !presented.is_some_and(|given| same_token(given, token)) {
        return Route::Reject(401, "Sign in with the access token from Irgatos Settings.");
    }
    if action == EVENTS_ACTION {
        return if get {
            Route::Events
        } else {
            Route::Reject(405, "Use GET")
        };
    }
    if READ_ACTIONS.contains(&action)
        || WORKSPACE_READ_ACTIONS.contains(&action)
        || action == ARTIFACT_FRAME
    {
        return if get {
            Route::Api {
                action: action.into(),
                write: false,
            }
        } else {
            Route::Reject(405, "Use GET")
        };
    }
    if WRITE_ACTIONS.contains(&action) || WORKSPACE_WRITE_ACTIONS.contains(&action) {
        if !method.eq_ignore_ascii_case("POST") {
            return Route::Reject(405, "Use POST");
        }
        if !write_header {
            return Route::Reject(403, "Missing X-Irgatos-Web header");
        }
        return Route::Api {
            action: action.into(),
            write: true,
        };
    }
    Route::Reject(404, "Not found")
}

pub(super) fn respond(request: tiny_http::Request, status: u16, content_type: &str, body: String) {
    respond_bytes(request, status, content_type, body.into_bytes(), &[]);
}

pub(super) fn respond_bytes(
    request: tiny_http::Request,
    status: u16,
    content_type: &str,
    body: Vec<u8>,
    extra: &[(&str, &str)],
) {
    let mut response = tiny_http::Response::from_data(body).with_status_code(status);
    // `extra` replaces a default of the same name, e.g. a longer cache.
    let defaults = [
        ("Content-Type", content_type),
        ("Cache-Control", "no-store"),
        ("X-Content-Type-Options", "nosniff"),
        ("X-Frame-Options", "DENY"),
        ("Referrer-Policy", "no-referrer"),
    ];
    for (name, value) in defaults
        .into_iter()
        .filter(|(name, _)| !extra.iter().any(|(given, _)| given == name))
        .chain(extra.iter().copied())
    {
        if let Ok(header) = tiny_http::Header::from_bytes(name.as_bytes(), value.as_bytes()) {
            response = response.with_header(header);
        }
    }
    let _ = request.respond(response);
}

pub(super) fn respond_json(request: tiny_http::Request, status: u16, body: Value) {
    respond(
        request,
        status,
        "application/json; charset=utf-8",
        body.to_string(),
    );
}

pub(super) fn login(request: tiny_http::Request, token: &str) {
    let mut response = tiny_http::Response::empty(302);
    let cookie = format!("{COOKIE}={token}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict");
    for (name, value) in [
        ("Set-Cookie", cookie.as_str()),
        ("Location", "/"),
        ("Cache-Control", "no-store"),
        ("Referrer-Policy", "no-referrer"),
    ] {
        if let Ok(header) = tiny_http::Header::from_bytes(name.as_bytes(), value.as_bytes()) {
            response = response.with_header(header);
        }
    }
    let _ = request.respond(response);
}

/// Keys of the bundled frontend, so a missing file is a 404 rather than the
/// resolver's fallback to the app's own `index.html`.
pub(super) fn bundled(app: &AppHandle, path: &str) -> bool {
    static KEYS: std::sync::OnceLock<std::collections::HashSet<String>> =
        std::sync::OnceLock::new();
    let keys = KEYS.get_or_init(|| {
        app.asset_resolver()
            .iter()
            .map(|(key, _)| format!("/{}", key.trim_start_matches('/')))
            .collect()
    });
    keys.contains(path)
}

pub(super) fn serve_asset(request: tiny_http::Request, app: &AppHandle, path: &str) {
    let asset = bundled(app, path)
        .then(|| app.asset_resolver().get(path.to_string()))
        .flatten();
    let Some(asset) = asset else {
        return respond_json(request, 404, json!({"ok": false, "error": "Not found"}));
    };
    let page = path.ends_with(".html");
    let mime = if page {
        "text/html; charset=utf-8".to_string()
    } else if path.ends_with(".webmanifest") {
        "application/manifest+json".to_string()
    } else {
        asset.mime_type.clone()
    };
    let headers: &[(&str, &str)] = if page {
        &[("Content-Security-Policy", PAGE_CSP)]
    } else if path.starts_with("/assets/") {
        // Vite names bundles by content hash, so a cached copy never goes stale.
        &[("Cache-Control", "public, max-age=31536000, immutable")]
    } else {
        &[("Cache-Control", "public, max-age=3600")]
    };
    respond_bytes(request, 200, &mime, asset.bytes, headers);
}

/// Streams change notes to one client until it goes, the server stops or
/// its subscription is closed. The body is chunked so its end is a last
/// empty chunk the client sees at once: tiny_http keeps the socket itself,
/// so dropping the writer alone would leave the page waiting.
///
/// `signed_in` is checked again once subscribed: a token rotation clears
/// the subscriptions, so a stream that subscribes after that clear must
/// see the new token or go.
pub(super) fn stream_events(
    request: tiny_http::Request,
    events: &Events,
    stop: &AtomicBool,
    signed_in: impl FnOnce() -> bool,
) {
    let subscription = events.subscribe();
    if !signed_in() {
        return respond_json(
            request,
            401,
            json!({"ok": false, "error": "Sign in with the access token from Irgatos Settings."}),
        );
    }
    let mut writer = request.into_writer();
    let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\n\
        Transfer-Encoding: chunked\r\nCache-Control: no-store\r\nConnection: close\r\n\
        X-Content-Type-Options: nosniff\r\nX-Accel-Buffering: no\r\n\
        Referrer-Policy: no-referrer\r\n\r\n";
    let opened = writer.write_all(head.as_bytes()).is_ok()
        && send_chunk(&mut writer, "retry: 3000\n: connected\n\n").is_ok();
    if opened && pump(&mut writer, &subscription.rx, stop, KEEPALIVE) {
        let _ = writer.write_all(b"0\r\n\r\n").and_then(|()| writer.flush());
    }
}

pub(super) fn send_chunk(writer: &mut impl Write, text: &str) -> std::io::Result<()> {
    write!(writer, "{:x}\r\n{text}\r\n", text.len())?;
    writer.flush()
}

/// Writes each message as an SSE `data:` line, and a comment after
/// `keepalive` of quiet. Returns when `stop` is set or the channel closes
/// (true, the client is still there), or a write fails (false).
pub(super) fn pump(
    writer: &mut impl Write,
    rx: &mpsc::Receiver<Arc<str>>,
    stop: &AtomicBool,
    keepalive: Duration,
) -> bool {
    let mut last = Instant::now();
    while !stop.load(Ordering::SeqCst) {
        let chunk = match rx.recv_timeout(RECV_POLL) {
            Ok(message) => format!("data: {message}\n\n"),
            Err(mpsc::RecvTimeoutError::Timeout) if last.elapsed() >= keepalive => {
                ": keepalive\n\n".to_string()
            }
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => return true,
        };
        if send_chunk(writer, &chunk).is_err() {
            return false;
        }
        last = Instant::now();
    }
    true
}

pub(super) fn serve(
    mut request: tiny_http::Request,
    app: &AppHandle,
    inner: &Arc<Mutex<Inner>>,
    events: &Events,
    stop: &AtomicBool,
) {
    let token = match inner.lock() {
        Ok(state) => state.token.clone(),
        Err(_) => return respond_json(request, 500, json!({"ok": false, "error": "Unavailable"})),
    };
    // A tailnet address only counts while this Mac is on the tailnet.
    let peer = request
        .remote_addr()
        .map(SocketAddr::ip)
        .filter(|ip| allowed_peer(*ip, tailscale_ip().is_some()));
    let presented = presented_token(&request);
    let route = route(
        request.method().as_str(),
        request.url(),
        peer,
        &token,
        presented.as_deref(),
        header(&request, WRITE_HEADER).is_some(),
    );
    match route {
        Route::Page => serve_asset(request, app, &format!("/{PAGE}")),
        Route::Static(path) => serve_asset(request, app, &path),
        Route::Login => login(request, &token),
        Route::Events => stream_events(request, events, stop, || {
            let current = inner.lock().map(|state| state.token.clone());
            current.is_ok_and(|token| {
                presented
                    .as_deref()
                    .is_some_and(|given| same_token(given, &token))
            })
        }),
        Route::Reject(status, error) => {
            respond_json(request, status, json!({"ok": false, "error": error}))
        }
        Route::Api { action, write } => {
            let action_is_frame = action == ARTIFACT_FRAME;
            let input = if write {
                let mut bytes = Vec::new();
                let read = request
                    .as_reader()
                    .take(MAX_BODY_BYTES as u64 + 1)
                    .read_to_end(&mut bytes);
                if read.is_err() || bytes.len() > MAX_BODY_BYTES {
                    return respond_json(
                        request,
                        413,
                        json!({"ok": false, "error": "Request too large"}),
                    );
                }
                match serde_json::from_slice::<Value>(&bytes) {
                    Ok(value) if value.is_object() => value,
                    _ => {
                        return respond_json(
                            request,
                            400,
                            json!({"ok": false, "error": "Send a JSON object"}),
                        )
                    }
                }
            } else {
                query_object(request.url())
            };
            // Push subscriptions live in the app's data folder, not the window.
            let reply = if action == "upload" && hybrid_phone_active(app) {
                hybrid_upload(app, inner, input)
            } else {
                crate::web_push::handle_web_action(app, &action, &input)
                    .unwrap_or_else(|| relay(app, inner, action, input))
            };
            let ok = reply.get("ok").and_then(Value::as_bool) == Some(true);
            if action_is_frame {
                return respond_frame(request, ok, &reply);
            }
            respond_json(request, if ok { 200 } else { 422 }, reply);
        }
    }
}

/// An artifact's HTML as its own page, or a short note in its place.
pub(super) fn respond_frame(request: tiny_http::Request, ok: bool, reply: &Value) {
    let page = reply.get("result").and_then(Value::as_str).filter(|_| ok);
    let (status, body) = match page {
        Some(html) => (200, html.to_string()),
        None => (
            422,
            format!(
                "<!doctype html><meta charset=utf-8><p style=\"font:15px system-ui;color:#888;padding:16px\">{}</p>",
                escape_html(
                    reply
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("This preview is not available.")
                )
            ),
        ),
    };
    respond_bytes(
        request,
        status,
        "text/html; charset=utf-8",
        body.into_bytes(),
        &[
            ("Content-Security-Policy", ARTIFACT_FRAME_CSP),
            ("X-Frame-Options", "SAMEORIGIN"),
        ],
    );
}

pub(super) fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// Listens on `port` on every address and hands each request to `handle`
/// on its own thread, at most `MAX_IN_FLIGHT` calls and `MAX_STREAMS`
/// event streams at once. `handle` gets the stop flag, which a stream
/// checks to end once the server stops.
pub(super) fn listen(
    port: u16,
    handle: impl Fn(tiny_http::Request, &AtomicBool) + Send + Sync + 'static,
) -> Result<Running, String> {
    let deadline = Instant::now() + LISTENER_WAIT;
    let server = loop {
        match tiny_http::Server::http(("0.0.0.0", port)) {
            Ok(server) => break server,
            // The previous server's accept thread may still be letting go.
            Err(_) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            Err(error) => return Err(format!("Port {port} is not free: {error}")),
        }
    };
    let stop = Arc::new(AtomicBool::new(false));
    let stopping = stop.clone();
    let (stopped_tx, stopped) = mpsc::channel::<()>();
    let in_flight = Arc::new(AtomicUsize::new(0));
    let streams = Arc::new(AtomicUsize::new(0));
    let open_streams = streams.clone();
    let turning_away = Arc::new(AtomicUsize::new(0));
    let handle = Arc::new(handle);
    let listener = std::thread::Builder::new()
        .name("web-access".into())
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
                // Relayed calls wait on the window; run them beside the listener.
                let slot = if is_event_stream(request.method().as_str(), request.url()) {
                    Slot::take(&open_streams, MAX_STREAMS)
                } else {
                    Slot::take(&in_flight, MAX_IN_FLIGHT)
                };
                let Some(slot) = slot else {
                    // Answering reads what is left of the request, which a
                    // client can stall, so it happens beside the listener too.
                    let busy = move |request| {
                        respond_json(
                            request,
                            503,
                            json!({"ok": false, "error": "Busy, try again"}),
                        )
                    };
                    match Slot::take(&turning_away, MAX_IN_FLIGHT) {
                        Some(slot) => {
                            std::thread::spawn(move || {
                                let _slot = slot;
                                busy(request);
                            });
                        }
                        None => busy(request),
                    }
                    continue;
                };
                let (handle, stopping) = (Arc::clone(&handle), Arc::clone(&stopping));
                std::thread::spawn(move || {
                    let _slot = slot;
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
        streams,
    })
}

pub(super) fn start(app: &AppHandle, host: &WebAccess) -> Result<Running, String> {
    // Every address, so Tailscale devices can reach it; `allowed_peer` keeps
    // everyone else out before the token is even looked at.
    let (app, inner, events) = (app.clone(), host.inner.clone(), host.events.clone());
    listen(PORT, move |request, stop| {
        serve(request, &app, &inner, &events, stop)
    })
}

/// Starts or stops the server to match the saved setting, read under the
/// lifecycle lock so the last toggle saved is the one that wins.
pub(super) fn apply(app: &AppHandle, host: &WebAccess) {
    host.transition(
        || {
            data_dir(app)
                .map(|dir| read_config(&dir).enabled)
                .unwrap_or(false)
        },
        || start(app, host),
    );
    let running = host.inner.lock().is_ok_and(|state| state.running.is_some());
    crate::duty::keep_awake(running);
}
