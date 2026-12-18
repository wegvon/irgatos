//! The portal's whole API, decided here before anything reaches the app's
//! window: only the routes below exist, every one but login needs a live
//! session, and a chat or Irgat the member was not given is refused here.

use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value};

use super::portal::{Portal, Refusal};
use super::store::Member;

pub(super) const COOKIE: &str = "irgatos_team_session";
pub(super) const MAX_JSON_BYTES: usize = 256 * 1024;
pub(super) const MAX_UPLOAD_BYTES: usize = 10 * 1024 * 1024;
const MAX_TEXT_CHARS: usize = 20_000;
const MAX_TITLE_CHARS: usize = 200;
const MAX_FILES: usize = 10;
const MAX_SESSION_ID: usize = 256;
const MAX_FILE_NAME: usize = 120;
/// Uploads older than this are swept when the member uploads again.
const UPLOAD_TTL_MS: u64 = 24 * 60 * 60 * 1000;
/// Bytes and files one member may keep uploaded; the oldest go first.
pub(super) const MAX_MEMBER_UPLOAD_BYTES: u64 = 200 * 1024 * 1024;
pub(super) const MAX_MEMBER_UPLOADS: usize = 500;

/// Hands one call to the app's window and waits for its `result`.
pub(super) trait Bridge {
    fn relay(&self, action: &str, input: Value) -> Result<Value, Refusal>;
}

#[derive(Default)]
pub(super) struct ApiRequest {
    pub method: String,
    pub path: String,
    pub session: Option<String>,
    pub client: String,
    pub https: bool,
    /// False when a browser sent an `Origin` of another site.
    pub same_origin: bool,
    pub content_type: Option<String>,
    pub file_name: Option<String>,
    pub body: Vec<u8>,
}

#[derive(Debug)]
pub(super) struct ApiResponse {
    pub status: u16,
    pub body: Value,
    pub set_cookie: Option<String>,
    pub retry_after: Option<u64>,
}

impl ApiResponse {
    fn ok(body: Value) -> Self {
        Self {
            status: 200,
            body: json!({"ok": true, "result": body}),
            set_cookie: None,
            retry_after: None,
        }
    }
}

impl From<Refusal> for ApiResponse {
    fn from(refusal: Refusal) -> Self {
        Self {
            status: refusal.status,
            body: json!({"ok": false, "error": refusal.error}),
            set_cookie: None,
            retry_after: refusal.retry_after,
        }
    }
}

#[derive(Debug, PartialEq)]
pub(super) enum Route {
    Login,
    Logout,
    Me,
    Chats,
    CreateChat,
    Chat(String),
    Send(String),
    Upload,
    Events,
}

pub(super) fn valid_session_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_SESSION_ID
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b':' | b'.'))
}

/// The route for a method and path, or `None` for a 404.
pub(super) fn route(method: &str, path: &str) -> Option<Route> {
    let get = method == "GET";
    let post = method == "POST";
    match path {
        "/api/login" if post => Some(Route::Login),
        "/api/logout" if post => Some(Route::Logout),
        "/api/me" if get => Some(Route::Me),
        "/api/chats" if get => Some(Route::Chats),
        "/api/chats" if post => Some(Route::CreateChat),
        "/api/upload" if post => Some(Route::Upload),
        "/api/events" if get => Some(Route::Events),
        _ => {
            let rest = path.strip_prefix("/api/chats/")?;
            match rest.split_once('/') {
                None if get && valid_session_id(rest) => Some(Route::Chat(rest.into())),
                Some((id, "send")) if post && valid_session_id(id) => Some(Route::Send(id.into())),
                _ => None,
            }
        }
    }
}

pub(super) fn session_cookie(token: &str, https: bool) -> String {
    let secure = if https { "; Secure" } else { "" };
    format!("{COOKIE}={token}; HttpOnly; SameSite=Lax; Path=/{secure}")
}

fn clear_cookie(https: bool) -> String {
    let secure = if https { "; Secure" } else { "" };
    format!("{COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0{secure}")
}

pub(super) fn cookie_value(cookies: &str) -> Option<&str> {
    cookies.split(';').find_map(|pair| {
        let (name, value) = pair.trim().split_once('=')?;
        (name == COOKIE && !value.is_empty()).then_some(value)
    })
}

fn json_body(request: &ApiRequest) -> Result<Map<String, Value>, Refusal> {
    if request.body.len() > MAX_JSON_BYTES {
        return Err(Refusal::new(413, "Request too large"));
    }
    match serde_json::from_slice::<Value>(&request.body) {
        Ok(Value::Object(map)) => Ok(map),
        _ => Err(Refusal::new(400, "Send a JSON object")),
    }
}

fn message_text(body: &Map<String, Value>) -> Result<String, Refusal> {
    let text = body.get("text").and_then(Value::as_str).unwrap_or_default();
    if text.trim().is_empty() {
        return Err(Refusal::new(400, "Write a message"));
    }
    if text.chars().count() > MAX_TEXT_CHARS {
        return Err(Refusal::new(413, "Message too long"));
    }
    Ok(text.to_string())
}

fn valid_upload_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// Attached upload ids, each one this member's own.
fn files(portal: &Portal, member: &Member, body: &Map<String, Value>) -> Result<Value, Refusal> {
    let Some(files) = body.get("files").filter(|v| !v.is_null()) else {
        return Ok(json!([]));
    };
    let files = files
        .as_array()
        .filter(|files| files.len() <= MAX_FILES)
        .ok_or_else(|| Refusal::new(400, format!("Attach at most {MAX_FILES} files")))?;
    for file in files {
        let id = file.as_str().unwrap_or_default();
        if find_upload(&portal.uploads, &member.id, id).is_none() {
            return Err(Refusal::new(400, "A file is missing. Attach it again."));
        }
    }
    Ok(Value::Array(files.clone()))
}

pub(super) fn handle(portal: &Portal, bridge: &dyn Bridge, request: ApiRequest) -> ApiResponse {
    let Some(route) = route(&request.method, &request.path) else {
        return Refusal::new(404, "Not found").into();
    };
    if request.method == "POST" && !request.same_origin {
        return Refusal::new(403, "Cross-site request refused").into();
    }
    match route {
        Route::Login => login(portal, &request),
        Route::Logout => {
            if let Some(token) = &request.session {
                portal.logout(token);
            }
            ApiResponse {
                set_cookie: Some(clear_cookie(request.https)),
                ..ApiResponse::ok(json!({}))
            }
        }
        // Served as a stream by the HTTP layer once signed in.
        Route::Events => Refusal::new(404, "Not found").into(),
        route => match portal.authenticate(request.session.as_deref()) {
            Ok(member) => signed_in(portal, bridge, &member, route, &request)
                .unwrap_or_else(ApiResponse::from),
            Err(refusal) => refusal.into(),
        },
    }
}

fn login(portal: &Portal, request: &ApiRequest) -> ApiResponse {
    let code = match json_body(request) {
        Ok(body) => body
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        Err(refusal) => return refusal.into(),
    };
    match portal.login(&request.client, &code) {
        Ok((token, member)) => ApiResponse {
            set_cookie: Some(session_cookie(&token, request.https)),
            ..ApiResponse::ok(json!({"name": member.name}))
        },
        Err(refusal) => refusal.into(),
    }
}

fn signed_in(
    portal: &Portal,
    bridge: &dyn Bridge,
    member: &Member,
    route: Route,
    request: &ApiRequest,
) -> Result<ApiResponse, Refusal> {
    let owned = |id: &str| member.session_ids.iter().any(|known| known == id);
    let result = match route {
        Route::Me => {
            let mut result = bridge.relay("team.me", json!({"member": member.view()}))?;
            if !result.is_object() {
                result = json!({});
            }
            let today = super::store::utc_date(portal.now());
            result["member"] = json!({
                "id": member.id,
                "name": member.name,
                "accessLevel": member.access_level,
                "approvalPolicy": member.approval_policy,
                "dailyMessageLimit": member.daily_message_limit,
                "messagesToday": member.used_today(&today),
                "expiresAt": member.expires_at,
            });
            result
        }
        Route::Chats => bridge.relay(
            "team.chats",
            json!({
                "memberId": member.id,
                "allowedIrgatIds": member.allowed_irgat_ids,
                "ownedSessionIds": member.session_ids,
            }),
        )?,
        Route::CreateChat => create_chat(portal, bridge, member, request)?,
        Route::Chat(id) => {
            if !owned(&id) {
                return Err(Refusal::new(403, "This chat is not yours."));
            }
            bridge.relay(
                "team.chat",
                json!({
                    "memberId": member.id,
                    "allowedIrgatIds": member.allowed_irgat_ids,
                    "sessionId": id,
                }),
            )?
        }
        Route::Send(id) => {
            if !owned(&id) {
                return Err(Refusal::new(403, "This chat is not yours."));
            }
            let body = json_body(request)?;
            let text = message_text(&body)?;
            let files = files(portal, member, &body)?;
            let input = json!({
                "memberId": member.id,
                "memberName": member.name,
                "allowedIrgatIds": member.allowed_irgat_ids,
                "accessLevel": member.access_level,
                "approvalPolicy": member.approval_policy,
                "sessionId": id,
                "text": text,
                "files": files,
            });
            let date = portal.reserve(&member.id)?;
            bridge.relay("team.send", input).inspect_err(|_| {
                portal.rollback(&member.id, &date);
            })?
        }
        Route::Upload => upload(portal, member, request)?,
        Route::Login | Route::Logout | Route::Events => return Err(Refusal::new(404, "Not found")),
    };
    Ok(ApiResponse::ok(result))
}

fn create_chat(
    portal: &Portal,
    bridge: &dyn Bridge,
    member: &Member,
    request: &ApiRequest,
) -> Result<Value, Refusal> {
    let body = json_body(request)?;
    let irgat_id = body
        .get("irgatId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if !member.allowed_irgat_ids.iter().any(|id| id == irgat_id) {
        return Err(Refusal::new(403, "You do not have access to this Irgat."));
    }
    let text = message_text(&body)?;
    let title = match body.get("title") {
        None | Some(Value::Null) => Value::Null,
        Some(Value::String(title)) if title.chars().count() <= MAX_TITLE_CHARS => {
            Value::String(title.trim().to_string())
        }
        Some(_) => return Err(Refusal::new(400, "Invalid title")),
    };
    let files = files(portal, member, &body)?;
    let input = json!({
        "memberId": member.id,
        "memberName": member.name,
        "irgatId": irgat_id,
        "accessLevel": member.access_level,
        "approvalPolicy": member.approval_policy,
        "title": title,
        "text": text,
        "files": files,
    });
    let date = portal.reserve(&member.id)?;
    let created = bridge.relay("team.createChat", input).and_then(|result| {
        let session_id = result
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|id| valid_session_id(id))
            .ok_or_else(|| Refusal::new(502, "Irgatos did not return the new chat"))?
            .to_string();
        portal
            .add_session(&member.id, &session_id)
            .map_err(|error| Refusal::new(500, error))?;
        Ok(result)
    });
    if created.is_err() {
        portal.rollback(&member.id, &date);
    }
    created
}

/// Letters, digits, dot, dash, underscore and space; never a path or hidden file.
pub(super) fn safe_file_name(name: &str) -> String {
    let cleaned: String = name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, '.' | '-' | '_' | ' ') {
                c
            } else {
                '_'
            }
        })
        .take(MAX_FILE_NAME)
        .collect();
    let cleaned = cleaned.trim().trim_start_matches('.').trim().to_string();
    if cleaned.is_empty() {
        "file".into()
    } else {
        cleaned
    }
}

fn safe_mime(mime: Option<&str>) -> String {
    mime.map(|m| {
        m.split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase()
    })
    .filter(|m| {
        !m.is_empty()
            && m.len() <= 100
            && m.contains('/')
            && m.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"/.+-".contains(&b))
    })
    .unwrap_or_else(|| "application/octet-stream".into())
}

pub(super) fn member_dir(root: &Path, member_id: &str) -> Option<PathBuf> {
    uuid::Uuid::parse_str(member_id)
        .ok()
        .map(|id| root.join(id.hyphenated().to_string()))
}

/// The file stored for `upload_id`, only inside `member_id`'s own folder.
pub(super) fn find_upload(root: &Path, member_id: &str, upload_id: &str) -> Option<PathBuf> {
    if !valid_upload_id(upload_id) {
        return None;
    }
    let prefix = format!("{upload_id}-");
    std::fs::read_dir(member_dir(root, member_id)?)
        .ok()?
        .flatten()
        .find(|entry| entry.file_name().to_string_lossy().starts_with(&prefix))
        .map(|entry| entry.path())
        .filter(|path| path.is_file())
}

fn private_dir(path: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// Removes uploads past their day, then the oldest ones until `incoming`
/// more bytes fit the member's budget.
pub(super) fn make_room(dir: &Path, now: u64, incoming: usize) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(u64, u64, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        let modified = meta
            .modified()
            .ok()
            .and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |at| at.as_millis() as u64);
        if now.saturating_sub(modified) > UPLOAD_TTL_MS {
            let _ = std::fs::remove_file(entry.path());
        } else {
            files.push((modified, meta.len(), entry.path()));
        }
    }
    files.sort_by_key(|(modified, _, _)| *modified);
    let mut total: u64 = files.iter().map(|(_, size, _)| size).sum();
    let mut count = files.len();
    for (_, size, path) in files {
        if total + incoming as u64 <= MAX_MEMBER_UPLOAD_BYTES && count < MAX_MEMBER_UPLOADS {
            break;
        }
        if std::fs::remove_file(path).is_ok() {
            total -= size;
            count -= 1;
        }
    }
}

fn upload(portal: &Portal, member: &Member, request: &ApiRequest) -> Result<Value, Refusal> {
    if request.body.is_empty() {
        return Err(Refusal::new(400, "The file is empty"));
    }
    if request.body.len() > MAX_UPLOAD_BYTES {
        return Err(Refusal::new(413, "Files can be at most 10 MB"));
    }
    let dir = member_dir(&portal.uploads, &member.id)
        .ok_or_else(|| Refusal::new(500, "Invalid member"))?;
    let failed = |e: std::io::Error| Refusal::new(500, format!("Could not save the file: {e}"));
    private_dir(&portal.uploads).map_err(failed)?;
    private_dir(&dir).map_err(failed)?;
    make_room(&dir, portal.now(), request.body.len());
    let name = safe_file_name(request.file_name.as_deref().unwrap_or("file"));
    let mime = safe_mime(request.content_type.as_deref());
    let upload_id =
        super::store::hex(&super::store::random_bytes::<16>().map_err(|e| Refusal::new(500, e))?);
    let path = dir.join(format!("{upload_id}-{name}"));
    crate::state_file::write_atomic(&path, &request.body)
        .map_err(|e| Refusal::new(500, format!("Could not save the file: {e}")))?;
    Ok(json!({
        "uploadId": upload_id,
        "name": name,
        "mime": mime,
        "size": request.body.len(),
    }))
}
