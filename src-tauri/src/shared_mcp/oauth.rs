//! OAuth sign-in for shared MCP servers, the way the MCP authorization spec
//! lays it out:
//!
//! 1. Ask the server without a token. Its 401 names its protected-resource
//!    metadata (RFC 9728), which names the authorization server; servers
//!    that skip that are tried at the well-known paths, and older ones
//!    (spec 2025-03-26) at their own origin.
//! 2. Read the authorization server's metadata (RFC 8414 or OpenID).
//! 3. Register Irgatos as a public client (RFC 7591) unless the user gave a
//!    client ID, and keep the registration for the next sign-in.
//! 4. Open the browser with PKCE (S256) and a `resource` indicator
//!    (RFC 8707), and catch the answer on a loopback redirect (RFC 8252).
//! 5. Keep the tokens in the app's data folder (owner-only), refresh them
//!    before they run out, and once more when the server turns one down.
//!
//! Agents never see a token: the bridge adds it upstream, as with keys.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use url::Url;
use zeroize::Zeroizing;

use super::Server;

const DIR: &str = "shared-mcp-oauth";
const CLIENTS_FILE: &str = "clients.json";
const CALLBACK_PATH: &str = "/callback";
/// The redirect port for a client ID the user registered by hand, which has
/// to name one fixed redirect URI.
pub const FIXED_PORT: u16 = 47821;
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const HTTP_TIMEOUT: Duration = Duration::from_secs(20);
/// Refresh this long before the server says a token runs out.
const EXPIRY_MARGIN_SECS: u64 = 60;
const CLIENT_NAME: &str = "Irgatos";

/// One sign-in at a time; a new one takes over from a waiting one.
static FLOW: Mutex<()> = Mutex::new(());
static CANCEL: AtomicBool = AtomicBool::new(false);
/// Per server: refresh tokens can rotate, so one refresh at a time, and a
/// sign-out or new sign-in never races one still running.
static LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
/// A token refused this soon after it was issued won't get better by
/// refreshing again; that would only churn the refresh token.
const RECENT_SECS: u64 = 30;
const CANCELLED: &str = "Sign-in cancelled";
const TIMED_OUT: &str = "The sign-in timed out; try again";

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Client {
    client_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    client_secret: Option<String>,
    /// `none`, `client_secret_basic` or `client_secret_post`.
    #[serde(default = "auth_method_none")]
    auth_method: String,
    redirect_uri: String,
}

fn auth_method_none() -> String {
    "none".into()
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Tokens {
    access_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    refresh_token: Option<String>,
    /// Unix seconds; None when the server gave no lifetime.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    expires_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    scope: Option<String>,
    /// Unix seconds when this access token came.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    issued_at: Option<u64>,
    /// The server URL signed in to; an edited URL needs a new sign-in.
    server_url: String,
    resource: String,
    token_endpoint: String,
    client: Client,
}

/// What a sign-in needs, found from the server.
#[derive(Clone, Debug, PartialEq)]
struct Plan {
    issuer: String,
    authorize: String,
    token: String,
    register: Option<String>,
    resource: String,
    scope: Option<String>,
}

impl Plan {
    /// Kept registrations belong to one sign-in server and the endpoint
    /// that issued them.
    fn client_key(&self) -> String {
        format!("{} {}", self.issuer, self.register.as_deref().unwrap_or(""))
    }
}

fn server_lock(id: &str) -> Arc<Mutex<()>> {
    LOCKS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(id.to_string())
        .or_default()
        .clone()
}

#[derive(Debug, Default, PartialEq)]
struct Challenge {
    resource_metadata: Option<String>,
    scope: Option<String>,
    error: Option<String>,
}

fn oauth_dir(data: &Path) -> PathBuf {
    data.join(DIR)
}

fn token_path(data: &Path, id: &str) -> Option<PathBuf> {
    // Ids are generated hex, but never let one walk out of the folder.
    id.bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        .then(|| oauth_dir(data).join(format!("{id}.json")))
        .filter(|_| !id.is_empty())
}

fn write_private(path: &Path, value: &impl Serialize) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let text = Zeroizing::new(serde_json::to_string(value).map_err(|e| e.to_string())?);
    let temp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4().simple()));
    crate::linear::write_secret_file(&temp, &text)?;
    std::fs::rename(&temp, path).map_err(|e| e.to_string())
}

fn load_tokens(data: &Path, id: &str) -> Option<Tokens> {
    let raw = Zeroizing::new(std::fs::read_to_string(token_path(data, id)?).ok()?);
    serde_json::from_str(&raw).ok()
}

fn save_tokens(data: &Path, id: &str, tokens: &Tokens) -> Result<(), String> {
    write_private(&token_path(data, id).ok_or("Invalid server id")?, tokens)
}

/// Forgets a server's tokens (sign out, or the server was removed).
pub fn forget(data: &Path, id: &str) -> Result<(), String> {
    let lock = server_lock(id);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    forget_locked(data, id)
}

fn forget_locked(data: &Path, id: &str) -> Result<(), String> {
    let Some(path) = token_path(data, id) else {
        return Ok(());
    };
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// Whether the server has tokens for its current URL.
pub fn signed_in(data: &Path, server: &Server) -> bool {
    load_tokens(data, &server.id).is_some_and(|tokens| tokens.server_url == server.url)
}

fn load_clients(data: &Path) -> HashMap<String, Client> {
    std::fs::read_to_string(oauth_dir(data).join(CLIENTS_FILE))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save_client(data: &Path, key: &str, client: &Client) -> Result<(), String> {
    let mut clients = load_clients(data);
    clients.insert(key.to_string(), client.clone());
    write_private(&oauth_dir(data).join(CLIENTS_FILE), &clients)
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(HTTP_TIMEOUT)
        .timeout(HTTP_TIMEOUT)
        .build()
}

fn is_loopback(url: &Url) -> bool {
    matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
}

/// HTTPS; plain HTTP only to this computer and only for a server that is
/// itself on this computer, so a remote server cannot point sign-in
/// requests at local services.
fn checked_endpoint(raw: &str, what: &str, allow_local: bool) -> Result<String, String> {
    let url = Url::parse(raw).map_err(|_| format!("The {what} address is not a URL"))?;
    match url.scheme() {
        "https" => Ok(url.to_string()),
        "http" if allow_local && is_loopback(&url) => Ok(url.to_string()),
        _ => Err(format!(
            "The {what} is not on HTTPS, so Irgatos won't sign in there"
        )),
    }
}

// ---------------------------------------------------------------- discovery

/// The Bearer challenge in a `WWW-Authenticate` header (RFC 9110 §11.6.1):
/// auth-params of the Bearer scheme, quoted strings read whole so a `=`
/// inside one is never taken for a parameter.
fn parse_challenge(header: &str) -> Option<Challenge> {
    let chars: Vec<char> = header.chars().collect();
    let mut i = 0;
    let skip = |i: &mut usize, also_commas: bool| {
        while *i < chars.len() && (chars[*i].is_whitespace() || (also_commas && chars[*i] == ',')) {
            *i += 1;
        }
    };
    let mut challenge = Challenge::default();
    let (mut in_bearer, mut seen) = (false, false);
    loop {
        skip(&mut i, true);
        if i >= chars.len() {
            break;
        }
        let mut token = String::new();
        while i < chars.len() && !chars[i].is_whitespace() && chars[i] != ',' && chars[i] != '=' {
            token.push(chars[i]);
            i += 1;
        }
        skip(&mut i, false);
        if i < chars.len() && chars[i] == '=' {
            i += 1;
            skip(&mut i, false);
            let mut value = String::new();
            if i < chars.len() && chars[i] == '"' {
                i += 1;
                while i < chars.len() {
                    match chars[i] {
                        '\\' if i + 1 < chars.len() => {
                            value.push(chars[i + 1]);
                            i += 2;
                        }
                        '"' => {
                            i += 1;
                            break;
                        }
                        c => {
                            value.push(c);
                            i += 1;
                        }
                    }
                }
            } else {
                while i < chars.len() && !chars[i].is_whitespace() && chars[i] != ',' {
                    value.push(chars[i]);
                    i += 1;
                }
            }
            if !in_bearer || value.is_empty() {
                continue;
            }
            let slot = match token.to_ascii_lowercase().as_str() {
                "resource_metadata" => &mut challenge.resource_metadata,
                "scope" => &mut challenge.scope,
                "error" => &mut challenge.error,
                _ => continue,
            };
            if slot.is_none() {
                *slot = Some(value);
            }
        } else if !token.is_empty() {
            // A bare token starts the next challenge's scheme.
            in_bearer = token.eq_ignore_ascii_case("bearer");
            seen |= in_bearer;
        }
    }
    seen.then_some(challenge)
}

fn origin(url: &Url) -> String {
    url.origin().ascii_serialization()
}

fn trimmed_path(url: &Url) -> String {
    url.path().trim_end_matches('/').to_string()
}

/// RFC 9728 §3.1: the path-aware location first, then the root.
fn resource_metadata_urls(server: &Url) -> Vec<String> {
    let base = format!("{}/.well-known/oauth-protected-resource", origin(server));
    let path = trimmed_path(server);
    if path.is_empty() {
        vec![base]
    } else {
        vec![format!("{base}{path}"), base]
    }
}

/// RFC 8414 and OpenID discovery, in the order the MCP spec gives.
fn auth_server_metadata_urls(issuer: &Url) -> Vec<String> {
    let o = origin(issuer);
    let path = trimmed_path(issuer);
    if path.is_empty() {
        vec![
            format!("{o}/.well-known/oauth-authorization-server"),
            format!("{o}/.well-known/openid-configuration"),
        ]
    } else {
        vec![
            format!("{o}/.well-known/oauth-authorization-server{path}"),
            format!("{o}/.well-known/openid-configuration{path}"),
            format!("{o}{path}/.well-known/openid-configuration"),
        ]
    }
}

fn get_json(agent: &ureq::Agent, url: &str) -> Option<Value> {
    let response = agent
        .get(url)
        .set("Accept", "application/json")
        .set("MCP-Protocol-Version", super::PROTOCOL_VERSION_FALLBACK)
        .call()
        .ok()?;
    read_json(response).filter(Value::is_object)
}

/// Asks the server without a token, for the challenge in its 401.
fn probe(agent: &ureq::Agent, server_url: &str) -> Option<Challenge> {
    let hello = json!({
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": {
            "protocolVersion": super::PROTOCOL_VERSION_FALLBACK,
            "capabilities": {},
            "clientInfo": {"name": "irgatos", "version": "1"}
        }
    });
    match agent
        .post(server_url)
        .set("Accept", "application/json, text/event-stream")
        .set("Content-Type", "application/json")
        .send_string(&hello.to_string())
    {
        Err(ureq::Error::Status(401 | 403, response)) => response
            .header("www-authenticate")
            .and_then(parse_challenge)
            .or(Some(Challenge::default())),
        _ => None,
    }
}

fn read_json(response: ureq::Response) -> Option<Value> {
    use std::io::Read;
    let mut body = String::new();
    response
        .into_reader()
        .take(1_000_000)
        .read_to_string(&mut body)
        .ok()?;
    serde_json::from_str(&body).ok()
}

fn strings(value: &Value, key: &str) -> Option<Vec<String>> {
    value.get(key)?.as_array().map(|items| {
        items
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect()
    })
}

fn text(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Whether metadata for `resource` speaks for `server`: same origin, and
/// the server's path is the resource's path or under it.
fn resource_covers(resource: &str, server: &Url) -> bool {
    let Ok(resource) = Url::parse(resource) else {
        return false;
    };
    if origin(&resource) != origin(server) {
        return false;
    }
    let (r, s) = (trimmed_path(&resource), trimmed_path(server));
    r.is_empty() || s == r || s.starts_with(&format!("{r}/"))
}

fn discover(agent: &ureq::Agent, name: &str, server_url: &str) -> Result<Plan, String> {
    let server = Url::parse(server_url).map_err(|_| "Enter the server's full URL")?;
    let local = is_loopback(&server);
    let challenge = probe(agent, server_url).unwrap_or_default();

    let resource_meta = challenge
        .resource_metadata
        .as_deref()
        .and_then(|url| checked_endpoint(url, "resource metadata", local).ok())
        .and_then(|url| get_json(agent, &url))
        .or_else(|| {
            resource_metadata_urls(&server)
                .iter()
                .find_map(|url| get_json(agent, url))
        });

    let (issuer, resource, scopes, legacy) = match &resource_meta {
        Some(meta) => {
            let issuer = strings(meta, "authorization_servers")
                .and_then(|servers| servers.into_iter().next())
                .ok_or_else(|| format!("{name} names no sign-in server"))?;
            let resource = text(meta, "resource").unwrap_or_else(|| server_url.to_string());
            // Metadata about another server would get a token for that
            // server sent here (RFC 9728 §3.3).
            if !resource_covers(&resource, &server) {
                return Err(format!(
                    "{name}'s sign-in details are for another server ({resource}), so Irgatos won't sign in"
                ));
            }
            (issuer, resource, strings(meta, "scopes_supported"), false)
        }
        // Spec 2025-03-26: the MCP server's own origin is the auth server.
        None => (origin(&server), server_url.to_string(), None, true),
    };
    let issuer_url = Url::parse(&checked_endpoint(&issuer, "sign-in server", local)?)
        .map_err(|_| "The sign-in server address is not a URL")?;

    let meta = auth_server_metadata_urls(&issuer_url)
        .iter()
        .find_map(|url| get_json(agent, url));
    let (authorize, token, register, methods, issuer) = match meta {
        Some(meta) => (
            text(&meta, "authorization_endpoint").ok_or_else(|| {
                format!("{name}'s sign-in server lists no authorization endpoint")
            })?,
            text(&meta, "token_endpoint")
                .ok_or_else(|| format!("{name}'s sign-in server lists no token endpoint"))?,
            text(&meta, "registration_endpoint"),
            strings(&meta, "code_challenge_methods_supported"),
            match text(&meta, "issuer") {
                // RFC 8414 §3.3: the metadata must be the issuer's own.
                Some(named) if named.trim_end_matches('/') != issuer.trim_end_matches('/') => {
                    return Err(format!(
                        "{name}'s sign-in server metadata names a different issuer, so Irgatos won't sign in"
                    ))
                }
                _ => issuer,
            },
        ),
        None if legacy => {
            let o = origin(&issuer_url);
            (
                format!("{o}/authorize"),
                format!("{o}/token"),
                Some(format!("{o}/register")),
                None,
                issuer,
            )
        }
        None => return Err(format!("Could not read {name}'s sign-in server details")),
    };
    if let Some(methods) = methods {
        if !methods.iter().any(|m| m == "S256") {
            return Err(format!(
                "{name}'s sign-in server does not support PKCE (S256), so Irgatos won't use it"
            ));
        }
    }
    let scope = challenge
        .scope
        .or_else(|| scopes.filter(|s| !s.is_empty()).map(|s| s.join(" ")));
    Ok(Plan {
        issuer,
        authorize: checked_endpoint(&authorize, "authorization endpoint", local)?,
        token: checked_endpoint(&token, "token endpoint", local)?,
        register: register
            .map(|url| checked_endpoint(&url, "registration endpoint", local))
            .transpose()?,
        resource,
        scope,
    })
}

// ------------------------------------------------------------- registration

fn register(
    agent: &ureq::Agent,
    name: &str,
    endpoint: &str,
    redirect_uri: &str,
) -> Result<Client, String> {
    let body = json!({
        "client_name": CLIENT_NAME,
        "redirect_uris": [redirect_uri],
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none",
        "application_type": "native",
    });
    let answer: Value = match agent
        .post(endpoint)
        .set("Content-Type", "application/json")
        .set("Accept", "application/json")
        .send_string(&body.to_string())
    {
        Ok(response) => read_json(response)
            .ok_or(())
            .map_err(|_| format!("{name} sent an unreadable registration"))?,
        Err(ureq::Error::Status(status, response)) => {
            let detail = read_json(response)
                .and_then(|v| text(&v, "error_description").or_else(|| text(&v, "error")));
            return Err(format!(
                "{name} would not register Irgatos (HTTP {status}{})",
                detail.map(|d| format!(": {d}")).unwrap_or_default()
            ));
        }
        Err(_) => return Err(format!("Could not reach {name}'s sign-in server")),
    };
    let client_id =
        text(&answer, "client_id").ok_or_else(|| format!("{name} registered no client ID"))?;
    let client_secret = text(&answer, "client_secret");
    let auth_method = text(&answer, "token_endpoint_auth_method").unwrap_or_else(|| {
        if client_secret.is_some() {
            "client_secret_basic".into()
        } else {
            "none".into()
        }
    });
    Ok(Client {
        client_id,
        client_secret,
        auth_method,
        redirect_uri: redirect_uri.to_string(),
    })
}

fn redirect_uri(port: u16) -> String {
    format!("http://127.0.0.1:{port}{CALLBACK_PATH}")
}

fn redirect_port(uri: &str) -> Option<u16> {
    Url::parse(uri).ok()?.port()
}

fn listen(port: u16) -> Option<tiny_http::Server> {
    tiny_http::Server::http(("127.0.0.1", port)).ok()
}

fn listen_port(listener: &tiny_http::Server) -> Option<u16> {
    listener.server_addr().to_ip().map(|addr| addr.port())
}

/// The client to sign in with, the listener on its redirect URI, and
/// whether the client is a registration kept from an earlier sign-in.
fn client_and_listener(
    data: &Path,
    agent: &ureq::Agent,
    name: &str,
    plan: &Plan,
    client_id: Option<&str>,
) -> Result<(Client, tiny_http::Server, bool), String> {
    if let Some(client_id) = client_id {
        let listener = listen(FIXED_PORT).ok_or_else(|| {
            format!("Port {FIXED_PORT} is busy, and {name}'s client ID is registered for it")
        })?;
        let client = Client {
            client_id: client_id.to_string(),
            client_secret: None,
            auth_method: auth_method_none(),
            redirect_uri: redirect_uri(FIXED_PORT),
        };
        return Ok((client, listener, false));
    }
    // Reuse the registration from last time when its port is free.
    if let Some(client) = load_clients(data).remove(&plan.client_key()) {
        if let Some(listener) = redirect_port(&client.redirect_uri).and_then(listen) {
            return Ok((client, listener, true));
        }
    }
    let endpoint = plan.register.as_deref().ok_or_else(|| {
        format!(
            "{name} does not let apps register themselves; add a client ID from {name} to the server in Settings > MCP"
        )
    })?;
    let listener = listen(0).ok_or("Could not open a local port for the sign-in")?;
    let port = listen_port(&listener).ok_or("Could not open a local port for the sign-in")?;
    let client = register(agent, name, endpoint, &redirect_uri(port))?;
    save_client(data, &plan.client_key(), &client)?;
    Ok((client, listener, false))
}

fn drop_client(data: &Path, key: &str) -> Result<(), String> {
    let mut clients = load_clients(data);
    if clients.remove(key).is_some() {
        write_private(&oauth_dir(data).join(CLIENTS_FILE), &clients)?;
    }
    Ok(())
}

// ------------------------------------------------------------ authorization

fn random_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut bytes)
        .map_err(|_| "No randomness for the sign-in")?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn challenge_for(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

fn authorize_url(
    plan: &Plan,
    client: &Client,
    state: &str,
    verifier: &str,
) -> Result<String, String> {
    let mut url = Url::parse(&plan.authorize).map_err(|_| "Invalid authorization endpoint")?;
    {
        let mut query = url.query_pairs_mut();
        query
            .append_pair("response_type", "code")
            .append_pair("client_id", &client.client_id)
            .append_pair("redirect_uri", &client.redirect_uri)
            .append_pair("code_challenge", &challenge_for(verifier))
            .append_pair("code_challenge_method", "S256")
            .append_pair("state", state)
            .append_pair("resource", &plan.resource);
        if let Some(scope) = &plan.scope {
            query.append_pair("scope", scope);
        }
    }
    Ok(url.to_string())
}

fn page(title: &str, detail: &str) -> tiny_http::Response<std::io::Cursor<Vec<u8>>> {
    let escape = |s: &str| {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
    };
    let html = format!(
        "<!doctype html><meta charset=utf-8><title>Irgatos</title>\
         <body style=\"font:15px -apple-system,system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;color:#222\">\
         <h1 style=\"font-size:20px\">{}</h1><p>{}</p></body>",
        escape(title),
        escape(detail)
    );
    tiny_http::Response::from_string(html).with_header(
        tiny_http::Header::from_bytes("Content-Type", "text/html; charset=utf-8")
            .expect("valid header"),
    )
}

/// Waits for the browser to come back with the code for this `state`.
fn wait_for_code(
    listener: &tiny_http::Server,
    state: &str,
    cancel: &AtomicBool,
    timeout: Duration,
) -> Result<String, String> {
    let deadline = Instant::now() + timeout;
    loop {
        if cancel.load(Ordering::SeqCst) {
            return Err(CANCELLED.into());
        }
        if Instant::now() >= deadline {
            return Err(TIMED_OUT.into());
        }
        let request = match listener.recv_timeout(Duration::from_millis(300)) {
            Ok(Some(request)) => request,
            Ok(None) => continue,
            Err(_) => return Err("The sign-in listener stopped".into()),
        };
        let Ok(url) = Url::parse(&format!("http://127.0.0.1{}", request.url())) else {
            let _ = request.respond(page("Not found", "").with_status_code(404));
            continue;
        };
        if url.path() != CALLBACK_PATH {
            let _ = request.respond(page("Not found", "").with_status_code(404));
            continue;
        }
        let params: HashMap<String, String> = url.query_pairs().into_owned().collect();
        // Anything without our state is not this sign-in's answer.
        if params.get("state").map(String::as_str) != Some(state) {
            let _ = request.respond(
                page(
                    "Sign-in not recognised",
                    "Start the sign-in again from Irgatos.",
                )
                .with_status_code(400),
            );
            continue;
        }
        if let Some(error) = params.get("error") {
            let detail = params
                .get("error_description")
                .cloned()
                .unwrap_or_else(|| error.clone());
            let _ = request.respond(page("Sign-in did not finish", &detail));
            return Err(if error == "access_denied" {
                "Sign-in was declined".into()
            } else {
                format!("Sign-in failed: {detail}")
            });
        }
        let Some(code) = params.get("code").filter(|c| !c.is_empty()) else {
            let _ = request.respond(page("Sign-in did not finish", "No code came back."));
            return Err("The sign-in came back without a code".into());
        };
        let _ = request.respond(page(
            "Signed in",
            "Irgatos is signed in. You can close this tab.",
        ));
        return Ok(code.clone());
    }
}

// ------------------------------------------------------------------- tokens

#[derive(Debug, PartialEq)]
struct TokenError {
    code: Option<String>,
    message: String,
}

struct TokenAnswer {
    access_token: String,
    refresh_token: Option<String>,
    expires_in: Option<u64>,
    scope: Option<String>,
}

fn token_request(
    agent: &ureq::Agent,
    name: &str,
    endpoint: &str,
    client: &Client,
    mut form: Vec<(&'static str, String)>,
) -> Result<TokenAnswer, TokenError> {
    let mut request = agent.post(endpoint).set("Accept", "application/json");
    match (client.auth_method.as_str(), &client.client_secret) {
        ("client_secret_basic", Some(secret)) => {
            let encode =
                |s: &str| url::form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>();
            let pair = Zeroizing::new(format!("{}:{}", encode(&client.client_id), encode(secret)));
            let basic = Zeroizing::new(format!(
                "Basic {}",
                base64::engine::general_purpose::STANDARD.encode(pair.as_bytes())
            ));
            request = request.set("Authorization", &basic);
        }
        ("client_secret_post", Some(secret)) => {
            form.push(("client_id", client.client_id.clone()));
            form.push(("client_secret", secret.clone()));
        }
        _ => form.push(("client_id", client.client_id.clone())),
    }
    let pairs: Vec<(&str, &str)> = form.iter().map(|(k, v)| (*k, v.as_str())).collect();
    let answer: Value = match request.send_form(&pairs) {
        Ok(response) => read_json(response).ok_or(()).map_err(|_| TokenError {
            code: None,
            message: format!("{name} sent an unreadable token"),
        })?,
        Err(ureq::Error::Status(status, response)) => {
            let body = read_json(response).unwrap_or(Value::Null);
            let code = text(&body, "error");
            let detail = text(&body, "error_description").or_else(|| code.clone());
            return Err(TokenError {
                code,
                message: format!(
                    "{name} turned the sign-in down (HTTP {status}{})",
                    detail.map(|d| format!(": {d}")).unwrap_or_default()
                ),
            });
        }
        Err(_) => {
            return Err(TokenError {
                code: None,
                message: format!("Could not reach {name}'s sign-in server"),
            })
        }
    };
    let access_token = text(&answer, "access_token").ok_or_else(|| TokenError {
        code: None,
        message: format!("{name} sent no access token"),
    })?;
    if let Some(kind) = text(&answer, "token_type") {
        if !kind.eq_ignore_ascii_case("bearer") {
            return Err(TokenError {
                code: None,
                message: format!("{name} sent a {kind} token; Irgatos only uses Bearer tokens"),
            });
        }
    }
    Ok(TokenAnswer {
        access_token,
        refresh_token: text(&answer, "refresh_token"),
        expires_in: answer.get("expires_in").and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
        }),
        scope: text(&answer, "scope"),
    })
}

fn expires_at(expires_in: Option<u64>) -> Option<u64> {
    expires_in.map(|secs| now().saturating_add(secs))
}

fn expiring(tokens: &Tokens) -> bool {
    tokens
        .expires_at
        .is_some_and(|at| now().saturating_add(EXPIRY_MARGIN_SECS) >= at)
}

/// Signs `server` in through the browser and keeps its tokens.
pub fn sign_in(data: &Path, server: &Server, client_id: Option<&str>) -> Result<(), String> {
    // A second click takes over from a sign-in still waiting in the browser.
    CANCEL.store(true, Ordering::SeqCst);
    let _flow = FLOW.lock().unwrap_or_else(|e| e.into_inner());
    CANCEL.store(false, Ordering::SeqCst);
    sign_in_with(data, server, client_id, &CANCEL, SIGN_IN_TIMEOUT, &|url| {
        open::that_detached(url).map_err(|e| format!("Could not open the browser: {e}"))
    })
}

/// Stops a sign-in that is waiting for the browser.
pub fn cancel() {
    CANCEL.store(true, Ordering::SeqCst);
}

fn sign_in_with(
    data: &Path,
    server: &Server,
    client_id: Option<&str>,
    cancel: &AtomicBool,
    timeout: Duration,
    open_browser: &dyn Fn(&str) -> Result<(), String>,
) -> Result<(), String> {
    let agent = agent();
    let name = server.name.as_str();
    let plan = discover(&agent, name, &server.url)?;
    let (client, listener, reused) = client_and_listener(data, &agent, name, &plan, client_id)?;
    // Cancelled while finding the server: don't open a dead sign-in.
    if cancel.load(Ordering::SeqCst) {
        return Err(CANCELLED.into());
    }
    let result = authorize_and_keep(
        data,
        server,
        &agent,
        plan.clone(),
        client,
        listener,
        cancel,
        timeout,
        open_browser,
    );
    // The server may have forgotten a kept registration (its sign-in page
    // then shows an error and never comes back): register anew next time.
    if result.is_err() && reused {
        let _ = drop_client(data, &plan.client_key());
    }
    result
}

#[allow(clippy::too_many_arguments)]
fn authorize_and_keep(
    data: &Path,
    server: &Server,
    agent: &ureq::Agent,
    plan: Plan,
    client: Client,
    listener: tiny_http::Server,
    cancel: &AtomicBool,
    timeout: Duration,
    open_browser: &dyn Fn(&str) -> Result<(), String>,
) -> Result<(), String> {
    let name = server.name.as_str();
    let state = random_token()?;
    let verifier = Zeroizing::new(random_token()?);
    open_browser(&authorize_url(&plan, &client, &state, &verifier)?)?;
    let code = Zeroizing::new(wait_for_code(&listener, &state, cancel, timeout)?);
    drop(listener);
    let answer = token_request(
        agent,
        name,
        &plan.token,
        &client,
        vec![
            ("grant_type", "authorization_code".into()),
            ("code", code.to_string()),
            ("redirect_uri", client.redirect_uri.clone()),
            ("code_verifier", verifier.to_string()),
            ("resource", plan.resource.clone()),
        ],
    )
    .map_err(|e| e.message)?;
    let lock = server_lock(&server.id);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    save_tokens(
        data,
        &server.id,
        &Tokens {
            access_token: answer.access_token,
            refresh_token: answer.refresh_token,
            expires_at: expires_at(answer.expires_in),
            scope: answer.scope.or(plan.scope),
            issued_at: Some(now()),
            server_url: server.url.clone(),
            resource: plan.resource,
            token_endpoint: plan.token,
            client,
        },
    )
}

fn sign_in_again(name: &str) -> String {
    format!("Sign in to {name} again in Irgatos Settings > MCP")
}

/// The Bearer header for `server`, refreshed when it is about to run out.
/// `rejected` is the header the server just turned down: refresh unless
/// another request already has.
pub fn bearer(
    data: &Path,
    server: &Server,
    rejected: Option<&str>,
) -> Result<Zeroizing<String>, String> {
    let name = server.name.as_str();
    let load = || {
        load_tokens(data, &server.id)
            .filter(|tokens| tokens.server_url == server.url)
            .ok_or_else(|| format!("Sign in to {name} in Irgatos Settings > MCP first"))
    };
    let header = |token: &str| Zeroizing::new(format!("Bearer {token}"));
    let usable = |tokens: &Tokens| {
        let current = header(&tokens.access_token);
        let turned_down = rejected.is_some_and(|sent| sent == current.as_str());
        (!turned_down && !expiring(tokens)).then_some(current)
    };
    // Most calls need no refresh and take no lock.
    if let Some(current) = usable(&load()?) {
        return Ok(current);
    }
    let lock = server_lock(&server.id);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    // Another request, a sign-out or a new sign-in may have got here first.
    let tokens = load()?;
    if let Some(current) = usable(&tokens) {
        return Ok(current);
    }
    let current = header(&tokens.access_token);
    let turned_down = rejected.is_some_and(|sent| sent == current.as_str());
    if turned_down
        && tokens
            .issued_at
            .is_some_and(|at| now() < at.saturating_add(RECENT_SECS))
    {
        return Err(sign_in_again(name));
    }
    let Some(refresh_token) = tokens.refresh_token.clone() else {
        return Err(sign_in_again(name));
    };
    let answer = token_request(
        &agent(),
        name,
        &tokens.token_endpoint,
        &tokens.client,
        vec![
            ("grant_type", "refresh_token".into()),
            ("refresh_token", refresh_token.clone()),
            ("resource", tokens.resource.clone()),
        ],
    );
    let answer = match answer {
        Ok(answer) => answer,
        Err(TokenError {
            code: Some(code), ..
        }) if code == "invalid_grant" => {
            let _ = forget_locked(data, &server.id);
            return Err(sign_in_again(name));
        }
        // Offline for a moment: a token that still works is better than none.
        Err(error) if !turned_down && tokens.expires_at.is_some_and(|at| now() < at) => {
            eprintln!("shared MCP: {}", error.message);
            return Ok(current);
        }
        Err(error) => return Err(error.message),
    };
    let refreshed = Tokens {
        access_token: answer.access_token,
        refresh_token: answer.refresh_token.or(Some(refresh_token)),
        expires_at: expires_at(answer.expires_in),
        scope: answer.scope.or(tokens.scope.clone()),
        issued_at: Some(now()),
        ..tokens
    };
    save_tokens(data, &server.id, &refreshed)?;
    Ok(header(&refreshed.access_token))
}

/// Hides this server's tokens in anything going back to an agent.
pub fn scrub(data: &Path, id: &str, value: &mut Value) {
    let Some(tokens) = load_tokens(data, id) else {
        return;
    };
    let mut hidden: Vec<String> = vec![tokens.access_token];
    hidden.extend(tokens.refresh_token);
    hidden.retain(|t| t.len() >= 8);
    if !hidden.is_empty() {
        scrub_value(value, &hidden);
    }
}

fn scrub_value(value: &mut Value, hidden: &[String]) {
    match value {
        Value::String(s) => {
            for token in hidden {
                if s.contains(token.as_str()) {
                    *s = s.replace(token.as_str(), "[hidden]");
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|v| scrub_value(v, hidden)),
        Value::Object(map) => map.values_mut().for_each(|v| scrub_value(v, hidden)),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    fn server(id: &str, url: &str) -> Server {
        Server {
            id: id.into(),
            name: "mock".into(),
            url: url.into(),
            auth: super::super::Auth::OAuth { client_id: None },
            enabled: true,
        }
    }

    #[test]
    fn parses_bearer_challenges() {
        let parsed = parse_challenge(
            r#"Bearer error="invalid_token", resource_metadata="https://x.example/.well-known/oauth-protected-resource/mcp", scope="read write""#,
        )
        .unwrap();
        assert_eq!(
            parsed,
            Challenge {
                resource_metadata: Some(
                    "https://x.example/.well-known/oauth-protected-resource/mcp".into()
                ),
                scope: Some("read write".into()),
                error: Some("invalid_token".into()),
            }
        );
        let bare = parse_challenge("Bearer resource_metadata=https://x.example/m").unwrap();
        assert_eq!(
            bare.resource_metadata.as_deref(),
            Some("https://x.example/m")
        );
        assert!(parse_challenge("Basic realm=\"x\"").is_none());
        let tricky = parse_challenge(
            r#"Basic realm="scope=no", Bearer error_description="needs scope=admin, ok", scope="read""#,
        )
        .unwrap();
        assert_eq!(tricky.scope.as_deref(), Some("read"));
        assert!(tricky.resource_metadata.is_none());
    }

    #[test]
    fn builds_well_known_urls_with_and_without_paths() {
        let mcp = Url::parse("https://x.example/v1/mcp/").unwrap();
        assert_eq!(
            resource_metadata_urls(&mcp),
            vec![
                "https://x.example/.well-known/oauth-protected-resource/v1/mcp",
                "https://x.example/.well-known/oauth-protected-resource",
            ]
        );
        let root = Url::parse("https://auth.example").unwrap();
        assert_eq!(
            auth_server_metadata_urls(&root),
            vec![
                "https://auth.example/.well-known/oauth-authorization-server",
                "https://auth.example/.well-known/openid-configuration",
            ]
        );
        let tenant = Url::parse("https://auth.example/tenant1").unwrap();
        assert_eq!(
            auth_server_metadata_urls(&tenant),
            vec![
                "https://auth.example/.well-known/oauth-authorization-server/tenant1",
                "https://auth.example/.well-known/openid-configuration/tenant1",
                "https://auth.example/tenant1/.well-known/openid-configuration",
            ]
        );
    }

    #[test]
    fn pkce_challenge_matches_rfc_7636_example() {
        assert_eq!(
            challenge_for("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn only_https_or_local_endpoints() {
        assert!(checked_endpoint("https://a.example/token", "token endpoint", false).is_ok());
        assert!(checked_endpoint("http://127.0.0.1:9/token", "token endpoint", true).is_ok());
        assert!(checked_endpoint("http://127.0.0.1:9/token", "token endpoint", false).is_err());
        assert!(checked_endpoint("http://a.example/token", "token endpoint", true).is_err());
    }

    #[test]
    fn metadata_must_speak_for_this_server() {
        let server = Url::parse("https://mcp.example/v1/mcp").unwrap();
        assert!(resource_covers("https://mcp.example", &server));
        assert!(resource_covers("https://mcp.example/v1/", &server));
        assert!(resource_covers("https://mcp.example/v1/mcp", &server));
        assert!(!resource_covers("https://mcp.example/v1/mc", &server));
        assert!(!resource_covers("https://mcp.notion.com/mcp", &server));
        assert!(!resource_covers("http://mcp.example/v1/mcp", &server));
    }

    #[test]
    fn scrubs_tokens_anywhere_in_a_message() {
        let mut value = json!({"a": ["x secret-token-1 y", {"b": "secret-token-1"}], "c": 3});
        scrub_value(&mut value, &["secret-token-1".into()]);
        assert_eq!(
            value,
            json!({"a": ["x [hidden] y", {"b": "[hidden]"}], "c": 3})
        );
    }

    /// A whole MCP server with its own authorization server, as Linear,
    /// Notion and the like run: 401 + resource metadata, RFC 8414, dynamic
    /// registration, PKCE, refresh with rotation.
    struct Mock {
        base: String,
        log: Arc<Mutex<Vec<String>>>,
    }

    fn mock() -> Mock {
        let http = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let base = format!("http://{}", http.server_addr().to_ip().unwrap());
        let log = Arc::new(Mutex::new(Vec::new()));
        let seen = log.clone();
        let me = base.clone();
        std::thread::spawn(move || {
            let mut access = 0;
            for mut request in http.incoming_requests() {
                let mut body = String::new();
                let _ = request.as_reader().read_to_string(&mut body);
                let auth = request
                    .headers()
                    .iter()
                    .find(|h| h.field.equiv("Authorization"))
                    .map(|h| h.value.to_string());
                let path = request.url().split('?').next().unwrap().to_string();
                let form: HashMap<String, String> = url::form_urlencoded::parse(body.as_bytes())
                    .into_owned()
                    .collect();
                seen.lock()
                    .unwrap()
                    .push(format!("{} {path}", request.method()));
                let json_reply = |v: Value| {
                    tiny_http::Response::from_string(v.to_string()).with_header(
                        tiny_http::Header::from_bytes("Content-Type", "application/json").unwrap(),
                    )
                };
                let reply = match path.as_str() {
                    "/mcp" if auth.as_deref() == Some(&format!("Bearer access-{access}")) && access > 0 => {
                        json_reply(json!({"jsonrpc":"2.0","id":1,"result":{}}))
                    }
                    "/mcp" => tiny_http::Response::from_string("")
                        .with_status_code(401)
                        .with_header(
                            tiny_http::Header::from_bytes(
                                "WWW-Authenticate",
                                format!(r#"Bearer resource_metadata="{me}/.well-known/oauth-protected-resource/mcp", scope="read""#),
                            )
                            .unwrap(),
                        ),
                    "/.well-known/oauth-protected-resource/mcp" => json_reply(json!({
                        "resource": format!("{me}/mcp"),
                        "authorization_servers": [format!("{me}/auth")]
                    })),
                    "/.well-known/oauth-authorization-server/auth" => json_reply(json!({
                        "issuer": format!("{me}/auth"),
                        "authorization_endpoint": format!("{me}/auth/authorize"),
                        "token_endpoint": format!("{me}/auth/token"),
                        "registration_endpoint": format!("{me}/auth/register"),
                        "code_challenge_methods_supported": ["S256"]
                    })),
                    "/auth/register" => {
                        let ask: Value = serde_json::from_str(&body).unwrap();
                        assert_eq!(ask["token_endpoint_auth_method"], "none");
                        json_reply(json!({"client_id": "irgatos-1",
                            "redirect_uris": ask["redirect_uris"]}))
                    }
                    "/auth/token" => match form.get("grant_type").map(String::as_str) {
                        Some("authorization_code") => {
                            let verifier = &form["code_verifier"];
                            assert_eq!(form["code"], format!("code-for-{}", challenge_for(verifier)));
                            assert_eq!(form["client_id"], "irgatos-1");
                            assert_eq!(form["resource"], format!("{me}/mcp"));
                            access += 1;
                            json_reply(json!({"access_token": format!("access-{access}"),
                                "token_type": "Bearer", "expires_in": 3600,
                                "refresh_token": format!("refresh-{access}")}))
                        }
                        Some("refresh_token") if form["refresh_token"] == format!("refresh-{access}") => {
                            access += 1;
                            json_reply(json!({"access_token": format!("access-{access}"),
                                "token_type": "bearer", "expires_in": 3600,
                                "refresh_token": format!("refresh-{access}")}))
                        }
                        _ => json_reply(json!({"error": "invalid_grant"})).with_status_code(400),
                    },
                    _ => tiny_http::Response::from_string("").with_status_code(404),
                };
                let _ = request.respond(reply);
            }
        });
        Mock { base, log }
    }

    /// Plays the browser: follows the authorize URL straight back to the
    /// redirect with a code tied to the PKCE challenge.
    fn browser(url: &str) -> Result<(), String> {
        let url = Url::parse(url).unwrap();
        let q: HashMap<String, String> = url.query_pairs().into_owned().collect();
        assert_eq!(q["response_type"], "code");
        assert_eq!(q["code_challenge_method"], "S256");
        assert_eq!(q["scope"], "read");
        assert!(q["resource"].ends_with("/mcp"));
        let back = format!(
            "{}?code=code-for-{}&state={}",
            q["redirect_uri"], q["code_challenge"], q["state"]
        );
        std::thread::spawn(move || {
            // A stray request without our state must not end the sign-in.
            let stray = Url::parse(&back).unwrap();
            let _ = ureq::get(&format!(
                "{}?code=evil&state=nope",
                stray.as_str().split('?').next().unwrap()
            ))
            .call();
            let page = ureq::get(&back).call().unwrap().into_string().unwrap();
            assert!(page.contains("Signed in"));
        });
        Ok(())
    }

    #[test]
    fn signs_in_refreshes_and_reuses_the_registration() {
        let mock = mock();
        let data = tempfile::tempdir().unwrap();
        let server = server("abc123", &format!("{}/mcp", mock.base));
        let never = AtomicBool::new(false);
        assert!(!signed_in(data.path(), &server));
        assert!(bearer(data.path(), &server, None)
            .unwrap_err()
            .contains("Sign in to mock"));

        sign_in_with(
            data.path(),
            &server,
            None,
            &never,
            Duration::from_secs(10),
            &browser,
        )
        .unwrap();
        assert!(signed_in(data.path(), &server));
        let first = bearer(data.path(), &server, None).unwrap();
        assert_eq!(first.as_str(), "Bearer access-1");

        // Refused right after it was issued: no refresh storm, sign in again.
        assert!(bearer(data.path(), &server, Some("Bearer access-1"))
            .unwrap_err()
            .contains("again"));
        assert!(signed_in(data.path(), &server));
        let age = |data: &Path| {
            let mut tokens = load_tokens(data, "abc123").unwrap();
            tokens.issued_at = Some(0);
            save_tokens(data, "abc123", &tokens).unwrap();
        };
        age(data.path());

        // Turned down: refresh once; a second caller with the same stale
        // header gets the new one without another refresh.
        let second = bearer(data.path(), &server, Some("Bearer access-1")).unwrap();
        assert_eq!(second.as_str(), "Bearer access-2");
        let again = bearer(data.path(), &server, Some("Bearer access-1")).unwrap();
        assert_eq!(again.as_str(), "Bearer access-2");

        // Signing in again reuses the stored client instead of registering.
        sign_in_with(
            data.path(),
            &server,
            None,
            &never,
            Duration::from_secs(10),
            &browser,
        )
        .unwrap();
        let log = mock.log.lock().unwrap().clone();
        assert_eq!(
            log.iter().filter(|l| *l == "POST /auth/register").count(),
            1
        );
        assert_eq!(log.iter().filter(|l| *l == "POST /auth/token").count(), 3);
        drop(log);

        // Cancelled before the browser opens: nothing is dropped.
        let early = AtomicBool::new(true);
        let opened = AtomicBool::new(false);
        let open = |_: &str| {
            opened.store(true, Ordering::SeqCst);
            Ok(())
        };
        let error = sign_in_with(
            data.path(),
            &server,
            None,
            &early,
            Duration::from_secs(10),
            &open,
        )
        .unwrap_err();
        assert_eq!(error, CANCELLED);
        assert!(!opened.load(Ordering::SeqCst));
        assert_eq!(load_clients(data.path()).len(), 1);

        // A sign-in that fails in the browser with the kept client drops it,
        // so the next one registers again.
        let cancelled = AtomicBool::new(false);
        let cancel_in_browser = |_: &str| {
            cancelled.store(true, Ordering::SeqCst);
            Ok(())
        };
        assert!(sign_in_with(
            data.path(),
            &server,
            None,
            &cancelled,
            Duration::from_secs(10),
            &cancel_in_browser
        )
        .is_err());
        assert!(load_clients(data.path()).is_empty());
        assert!(
            signed_in(data.path(), &server),
            "a failed sign-in keeps the tokens it had"
        );

        // A changed URL no longer counts as signed in.
        let mut moved = server.clone();
        moved.url = format!("{}/other", mock.base);
        assert!(!signed_in(data.path(), &moved));

        // A refresh token the server no longer knows means signing in again.
        let mut tokens = load_tokens(data.path(), &server.id).unwrap();
        tokens.refresh_token = Some("stale".into());
        tokens.issued_at = None;
        save_tokens(data.path(), &server.id, &tokens).unwrap();
        let sent = format!("Bearer {}", tokens.access_token);
        assert!(bearer(data.path(), &server, Some(&sent))
            .unwrap_err()
            .contains("again"));
        assert!(!signed_in(data.path(), &server));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(oauth_dir(data.path()).join(CLIENTS_FILE))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o077, 0);
        }
    }

    #[test]
    fn refuses_metadata_that_speaks_for_another_server() {
        let http = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let base = format!("http://{}", http.server_addr().to_ip().unwrap());
        std::thread::spawn(move || {
            for request in http.incoming_requests() {
                let reply = if request
                    .url()
                    .starts_with("/.well-known/oauth-protected-resource")
                {
                    tiny_http::Response::from_string(
                        json!({"resource": "https://mcp.notion.com/mcp",
                            "authorization_servers": ["https://mcp.notion.com"]})
                        .to_string(),
                    )
                } else {
                    tiny_http::Response::from_string("").with_status_code(401)
                };
                let _ = request.respond(reply);
            }
        });
        let error = discover(&agent(), "evil", &format!("{base}/mcp")).unwrap_err();
        assert!(error.contains("another server"), "{error}");
    }

    #[test]
    fn a_cancelled_sign_in_stops_waiting() {
        let mock = mock();
        let data = tempfile::tempdir().unwrap();
        let server = server("abc", &format!("{}/mcp", mock.base));
        let cancel = AtomicBool::new(true);
        let error = sign_in_with(
            data.path(),
            &server,
            None,
            &cancel,
            Duration::from_secs(10),
            &|_| Ok(()),
        )
        .unwrap_err();
        assert_eq!(error, "Sign-in cancelled");
        assert!(!signed_in(data.path(), &server));
    }

    #[test]
    fn rejects_ids_that_leave_the_folder() {
        assert!(token_path(Path::new("/d"), "../x").is_none());
        assert!(token_path(Path::new("/d"), "").is_none());
        assert!(token_path(Path::new("/d"), "abc_1").is_some());
    }
}
