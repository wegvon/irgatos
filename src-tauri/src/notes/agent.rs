use super::*;

/// The short shape both `notes.list` and `notes.search` return.
pub(super) fn note_summary(note: &Note) -> Value {
    json!({
        "id": note.id,
        "slug": note.slug,
        "title": note.title,
        "preview": note_preview(&note.body, &note.title),
        "tags": note.tags,
        "pinned": note.pinned,
        "sourceCwd": note.source_cwd,
        "updatedAt": note.updated_at,
    })
}

pub(super) fn note_store<R: tauri::Runtime>(
    app: &AppHandle<R>,
) -> Result<State<'_, SessionStore>, String> {
    app.try_state::<SessionStore>()
        .ok_or_else(|| "The notes database is not open".to_string())
}

/// The project an agent's note belongs to: the one it named, or the project
/// this chat is working in.
pub(super) fn resolve_agent_project(
    cwd: &str,
    project: Option<&str>,
) -> Result<Option<String>, String> {
    let Some(project) = project.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let cwd = cwd.trim().trim_end_matches('/');
    if project.trim_end_matches('/').eq_ignore_ascii_case(cwd) {
        return Ok(Some(cwd.to_string()));
    }
    let cwd_name = Path::new(cwd)
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    let looks_like_path =
        project.starts_with('/') || project.starts_with('~') || project.contains('/');
    if !looks_like_path && project.eq_ignore_ascii_case(cwd_name) {
        return Ok(Some(cwd.to_string()));
    }
    if looks_like_path {
        return Ok(Some(expand_home(project).to_string_lossy().into_owned()));
    }
    Err(format!(
        "Unknown project \"{project}\". Pass the project's path, or leave project out to use this chat's project ({cwd})."
    ))
}

/// The note ID a create takes, so a retried `notes.write` under the same
/// request ID returns the note it made the first time.
pub(super) fn agent_note_id(session_id: &str, request_id: &str) -> String {
    format!("{AGENT_NOTE_PREFIX}{session_id}-{request_id}")
}

pub(super) const LIST_USAGE: &str = "notes.list takes {\"limit\":30,\"offset\":0,\"project\":\"<path or name>\",\"tag\":\"idea\",\"query\":\"word\"}";
pub(super) const SEARCH_USAGE: &str = "notes.search takes {\"query\":\"words\",\"project\":\"<path or name>\",\"tag\":\"idea\",\"limit\":20,\"offset\":0}";
pub(super) const READ_USAGE: &str = "notes.read takes {\"id\":\"...\"} or {\"slug\":\"...\"}";
pub(super) const WRITE_USAGE: &str = "notes.write takes {\"id\":\"...\",\"title\":\"Plan\",\"body\":\"Markdown\",\"tags\":[\"work\"],\"project\":\"<path or name>\",\"pinned\":true,\"expectedUpdatedAt\":1730000000000}";
pub(super) const APPEND_USAGE: &str = "notes.append takes {\"id\":\"...\",\"text\":\"...\",\"heading\":\"Section\",\"expectedUpdatedAt\":1730000000000}";
pub(super) const DELETE_USAGE: &str = "notes.delete takes {\"id\":\"...\"}";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ListInput {
    #[serde(default)]
    limit: Option<u64>,
    #[serde(default)]
    offset: Option<u64>,
    #[serde(default)]
    project: Option<String>,
    #[serde(default)]
    tag: Option<String>,
    #[serde(default)]
    query: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SearchInput {
    #[serde(default)]
    query: Option<String>,
    #[serde(default)]
    project: Option<String>,
    #[serde(default)]
    tag: Option<String>,
    #[serde(default)]
    limit: Option<u64>,
    #[serde(default)]
    offset: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ReadInput {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    slug: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct WriteInput {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    tags: Option<Vec<String>>,
    #[serde(default)]
    project: Option<String>,
    #[serde(default)]
    pinned: Option<bool>,
    #[serde(default)]
    expected_updated_at: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AppendInput {
    id: String,
    text: String,
    #[serde(default)]
    heading: Option<String>,
    #[serde(default)]
    expected_updated_at: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct DeleteInput {
    id: String,
}

/// Notes a scoped Irgat's list or search reads before leaving out the ones
/// it may not see.
pub(super) const SCOPED_SCAN_MAX: usize = 5_000;

use crate::irgat_scope::SessionIrgatScope;

pub(super) fn parse_agent_input<T: serde::de::DeserializeOwned>(
    input: &Value,
    usage: &str,
) -> Result<T, String> {
    if !input.is_object() {
        return Err(usage.into());
    }
    serde_json::from_value(input.clone()).map_err(|error| format!("{usage}: {error}"))
}

pub(super) fn agent_limit(value: Option<u64>, default: usize) -> Result<usize, String> {
    let Some(value) = value else {
        return Ok(default);
    };
    let limit = usize::try_from(value).unwrap_or(usize::MAX);
    if !(1..=LIMIT_MAX).contains(&limit) {
        return Err(format!("limit must be an integer from 1 to {LIMIT_MAX}"));
    }
    Ok(limit)
}

pub(super) fn agent_offset(value: Option<u64>) -> Result<usize, String> {
    match value {
        None => Ok(0),
        Some(value) => {
            usize::try_from(value).map_err(|_| "offset must be a non-negative integer".to_string())
        }
    }
}

pub(super) fn agent_page(
    conn: &Connection,
    query: Option<&str>,
    tag: Option<&str>,
    project: Option<&str>,
    limit: usize,
    offset: usize,
) -> Result<Value, String> {
    let (total, notes) = search_notes(conn, query, tag, project, limit, offset)?;
    Ok(json!({
        "total": total,
        "offset": offset,
        "notes": notes.iter().map(note_summary).collect::<Vec<_>>(),
    }))
}

/// `notes.*` for the agent of `session_id`. The app answers these itself, so a
/// 24/7 background or habit run never waits on a webview window. Everything an
/// agent sends is scrubbed of saved secret values before it can reach SQLite.
pub(crate) fn agent_action(
    app: &AppHandle,
    session_id: &str,
    cwd: &str,
    request_id: &str,
    action: &str,
    input: &Value,
) -> Result<Value, String> {
    let mut scrubbed = input.clone();
    crate::secrets::scrub_saved(app, &mut scrubbed);
    let scope = crate::irgat_scope::restricted_scope(app, session_id);
    notes_dispatch(
        app,
        scope.as_ref(),
        session_id,
        cwd,
        request_id,
        action,
        &scrubbed,
    )
}

/// Whether a note came from one of the Irgat's own sessions.
pub(super) fn owned_by_irgat<R: tauri::Runtime>(
    app: &AppHandle<R>,
    scope: &SessionIrgatScope,
    session_id: &str,
    source_session: Option<&str>,
) -> bool {
    source_session.is_some_and(|source| {
        source == session_id
            || crate::irgat_scope::scope_for_session(app, source)
                .is_some_and(|owner| owner.irgat_id == scope.irgat_id)
    })
}

/// A note an Irgat may see: one of its own, or one from its projects.
pub(super) fn note_visible<R: tauri::Runtime>(
    app: &AppHandle<R>,
    scope: &SessionIrgatScope,
    session_id: &str,
    source_session: Option<&str>,
    source_cwd: Option<&str>,
) -> bool {
    owned_by_irgat(app, scope, session_id, source_session)
        || source_cwd.is_some_and(|cwd| scope.allows_path(cwd))
}

/// `notes.*` for an Irgat that works on some projects only: what it may not
/// see is left out of lists and refused by id, never shown.
pub(super) fn scoped_dispatch<R: tauri::Runtime>(
    app: &AppHandle<R>,
    scope: &SessionIrgatScope,
    session_id: &str,
    cwd: &str,
    request_id: &str,
    action: &str,
    input: &Value,
) -> Result<Value, String> {
    fn refuse<T>() -> Result<T, String> {
        Err(crate::irgat_scope::NO_PROJECT_ACCESS.to_string())
    }
    let load = |id: &str| -> Result<Note, String> {
        validate_id(id, "note")?;
        let store = note_store(app)?;
        let conn = store.lock_conn()?;
        get_note(&conn, id)
            .map_err(sql)?
            .ok_or_else(|| "Note was not found".to_string())
    };
    let visible = |note: &Note| {
        note_visible(
            app,
            scope,
            session_id,
            note.source_session_id.as_deref(),
            note.source_cwd.as_deref(),
        )
    };
    let project_allowed = |project: Option<&str>| -> Result<(), String> {
        match resolve_agent_project(cwd, project)? {
            Some(project) if !scope.allows_path(&project) => refuse(),
            _ => Ok(()),
        }
    };
    match action {
        "notes.list" | "notes.search" => {
            let (query, tag, project, limit, offset) = if action == "notes.list" {
                let input: ListInput = parse_agent_input(input, LIST_USAGE)?;
                let limit = agent_limit(input.limit, LIST_LIMIT_DEFAULT)?;
                (input.query, input.tag, input.project, limit, input.offset)
            } else {
                let input: SearchInput = parse_agent_input(input, SEARCH_USAGE)?;
                let limit = agent_limit(input.limit, SEARCH_LIMIT_DEFAULT)?;
                let query = input
                    .query
                    .as_deref()
                    .map(str::trim)
                    .filter(|query| !query.is_empty())
                    .ok_or_else(|| "notes.search needs a query".to_string())?
                    .to_string();
                (Some(query), input.tag, input.project, limit, input.offset)
            };
            let offset = agent_offset(offset)?;
            project_allowed(project.as_deref())?;
            let store = note_store(app)?;
            let conn = store.lock_conn()?;
            // Filtered before paging, so a page never comes back short.
            let (_, notes) = search_notes(
                &conn,
                query.as_deref(),
                tag.as_deref(),
                project.as_deref(),
                SCOPED_SCAN_MAX,
                0,
            )?;
            let notes: Vec<&Note> = notes.iter().filter(|note| visible(note)).collect();
            Ok(json!({
                "total": notes.len(),
                "offset": offset,
                "notes": notes
                    .iter()
                    .skip(offset)
                    .take(limit)
                    .map(|note| note_summary(note))
                    .collect::<Vec<_>>(),
            }))
        }
        "notes.read" => {
            let value = notes_dispatch(app, None, session_id, cwd, request_id, action, input)?;
            let field = |name: &str| value.get(name).and_then(Value::as_str);
            if note_visible(
                app,
                scope,
                session_id,
                field("sourceSessionId"),
                field("sourceCwd"),
            ) {
                Ok(value)
            } else {
                refuse()
            }
        }
        "notes.write" | "notes.append" | "notes.delete" => {
            let id = input.get("id").and_then(Value::as_str);
            if let Some(id) = id {
                let note = load(id);
                match (&note, action) {
                    // A new id is a create; its project is checked below.
                    (Err(_), "notes.write") => {}
                    (Err(error), _) => return Err(error.clone()),
                    (Ok(note), "notes.delete") => {
                        if !owned_by_irgat(
                            app,
                            scope,
                            session_id,
                            note.source_session_id.as_deref(),
                        ) {
                            return Err(
                                "Agents can only delete notes their own Irgat created.".into()
                            );
                        }
                    }
                    (Ok(note), _) if !visible(note) => return refuse(),
                    _ => {}
                }
            }
            if action == "notes.write" {
                project_allowed(input.get("project").and_then(Value::as_str))?;
            }
            notes_dispatch(app, None, session_id, cwd, request_id, action, input)
        }
        _ => notes_dispatch(app, None, session_id, cwd, request_id, action, input),
    }
}

pub(super) fn notes_dispatch<R: tauri::Runtime>(
    app: &AppHandle<R>,
    scope: Option<&SessionIrgatScope>,
    session_id: &str,
    cwd: &str,
    request_id: &str,
    action: &str,
    input: &Value,
) -> Result<Value, String> {
    if let Some(scope) = scope {
        return scoped_dispatch(app, scope, session_id, cwd, request_id, action, input);
    }
    match action {
        "notes.list" => {
            let input: ListInput = parse_agent_input(input, LIST_USAGE)?;
            let limit = agent_limit(input.limit, LIST_LIMIT_DEFAULT)?;
            let offset = agent_offset(input.offset)?;
            let store = note_store(app)?;
            let conn = store.lock_conn()?;
            agent_page(
                &conn,
                input.query.as_deref(),
                input.tag.as_deref(),
                input.project.as_deref(),
                limit,
                offset,
            )
        }
        "notes.search" => {
            let input: SearchInput = parse_agent_input(input, SEARCH_USAGE)?;
            let query = input
                .query
                .as_deref()
                .map(str::trim)
                .filter(|query| !query.is_empty())
                .ok_or_else(|| "notes.search needs a query".to_string())?;
            let limit = agent_limit(input.limit, SEARCH_LIMIT_DEFAULT)?;
            let offset = agent_offset(input.offset)?;
            let store = note_store(app)?;
            let conn = store.lock_conn()?;
            agent_page(
                &conn,
                Some(query),
                input.tag.as_deref(),
                input.project.as_deref(),
                limit,
                offset,
            )
        }
        "notes.read" => {
            let input: ReadInput = parse_agent_input(input, READ_USAGE)?;
            let store = note_store(app)?;
            let conn = store.lock_conn()?;
            let note = match (input.id.as_deref(), input.slug.as_deref()) {
                (Some(id), _) => {
                    validate_id(id, "note")?;
                    get_note(&conn, id)
                }
                (None, Some(slug)) => get_note_by_slug(&conn, &note_slug(slug)?),
                (None, None) => return Err(READ_USAGE.into()),
            }
            .map_err(sql)?
            .ok_or_else(|| "Note was not found".to_string())?;
            let mut value = serde_json::to_value(&note).map_err(sql_json)?;
            value["assetPaths"] = json!(resolve_note_asset_paths(app, &note.body));
            Ok(value)
        }
        "notes.write" => write_action(app, session_id, cwd, request_id, input),
        "notes.append" => {
            let input: AppendInput = parse_agent_input(input, APPEND_USAGE)?;
            validate_id(&input.id, "note")?;
            let store = note_store(app)?;
            let conn = store.lock_conn()?;
            let note = append_note(
                &conn,
                &input.id,
                &input.text,
                input.heading.as_deref(),
                input.expected_updated_at,
            )?;
            drop(conn);
            let _ = app.emit(NOTES_CHANGED_EVENT, ());
            serde_json::to_value(&note).map_err(sql_json)
        }
        "notes.delete" => {
            let input: DeleteInput = parse_agent_input(input, DELETE_USAGE)?;
            validate_id(&input.id, "note")?;
            let store = note_store(app)?;
            let conn = store.lock_conn()?;
            let note = get_note(&conn, &input.id)
                .map_err(sql)?
                .ok_or_else(|| "Note was not found".to_string())?;
            if !note.id.starts_with(AGENT_NOTE_PREFIX)
                && note.source_session_id.as_deref() != Some(session_id)
            {
                return Err(
                    "Agents can only delete notes they created; ask the user to delete personal notes."
                        .into(),
                );
            }
            delete_note(&conn, &note.id).map_err(sql)?;
            drop(conn);
            let _ = remove_note_assets(app, &note.id);
            let _ = app.emit(NOTES_CHANGED_EVENT, ());
            Ok(json!({ "deleted": true, "id": note.id }))
        }
        _ => Err("Unknown notes action".into()),
    }
}

/// `@note/<slug>`, `note/<slug>` and a bare slug all name the same note.
pub(super) fn note_slug(slug: &str) -> Result<String, String> {
    let slug = slug.trim();
    let slug = slug.strip_prefix('@').unwrap_or(slug);
    let slug = slug.strip_prefix("note/").unwrap_or(slug);
    if slug.is_empty()
        || !slug
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err("Invalid note slug".into());
    }
    Ok(slug.to_string())
}

pub(super) fn sql_json(error: serde_json::Error) -> String {
    error.to_string()
}

pub(super) fn write_action<R: tauri::Runtime>(
    app: &AppHandle<R>,
    session_id: &str,
    cwd: &str,
    request_id: &str,
    input: &Value,
) -> Result<Value, String> {
    let input: WriteInput = parse_agent_input(input, WRITE_USAGE)?;
    if let Some(id) = input.id.as_deref() {
        validate_id(id, "note")?;
    }
    let title = input
        .title
        .as_deref()
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .map(|title| title.chars().take(TITLE_MAX).collect::<String>());
    let body = input.body;
    let tags = input.tags;
    if let Some(body) = body.as_ref() {
        if body.len() > BODY_MAX {
            return Err("Content is too large".into());
        }
    }
    let project = resolve_agent_project(cwd, input.project.as_deref())?;
    let creating = input.id.is_none();
    let id = match input.id.as_deref() {
        Some(id) => id.to_string(),
        None => agent_note_id(session_id, request_id),
    };
    validate_id(&id, "note")?;
    let store = note_store(app)?;
    let conn = store.lock_conn()?;
    let existing = get_note(&conn, &id).map_err(sql)?;
    if let (true, Some(current)) = (creating, existing.as_ref()) {
        // A retried create under the same request ID returns what it made.
        let same_title = title
            .as_ref()
            .is_none_or(|title| normalize_title(title) == current.title);
        let same_body = body.as_deref().is_none_or(|body| body == current.body);
        let same_tags = tags
            .as_ref()
            .is_none_or(|tags| normalize_tags(tags) == current.tags);
        if same_title && same_body && same_tags {
            return serde_json::to_value(current).map_err(sql_json);
        }
        return Err("Request ID was already used for another note".into());
    }
    let (title, body, tags, finalize_slug, source_cwd) = match existing.as_ref() {
        Some(current) => {
            if title.is_none()
                && body.is_none()
                && tags.is_none()
                && input.project.is_none()
                && input.pinned.is_none()
            {
                return Err("Supply title, body, tags, project or pinned to update a note".into());
            }
            let finalize_slug = current.slug_pending && title.is_some();
            (
                title.unwrap_or_else(|| current.title.clone()),
                body.unwrap_or_else(|| current.body.clone()),
                tags.unwrap_or_else(|| current.tags.clone()),
                finalize_slug,
                project,
            )
        }
        None => {
            let body = body.ok_or_else(|| "Supply a title or body to create a note".to_string())?;
            let title = title.unwrap_or_else(|| note_title_from_body(&body));
            let source_cwd = project.or_else(|| {
                Some(cwd.trim().trim_end_matches('/').to_string()).filter(|cwd| !cwd.is_empty())
            });
            (title, body, tags.unwrap_or_default(), false, source_cwd)
        }
    };
    let upsert = NoteUpsert {
        id: id.clone(),
        title,
        body,
        tags,
        source_session_id: existing
            .as_ref()
            .and_then(|current| current.source_session_id.clone())
            .or_else(|| Some(session_id.to_string())),
        source_cwd,
        finalize_slug,
        pinned: input.pinned,
        expected_updated_at: input.expected_updated_at,
        clear_source_cwd: false,
    };
    let saved = upsert_content(&conn, &upsert, "note", None).map_err(save_error)?;
    drop(conn);
    let _ = app.emit(NOTES_CHANGED_EVENT, ());
    serde_json::to_value(&saved).map_err(sql_json)
}
