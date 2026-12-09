use super::*;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUpsert {
    #[serde(default)]
    pub sidebar_hidden: bool,
    pub id: String,
    pub cwd: String,
    pub harness: String,
    pub model: String,
    pub model_settings: Value,
    pub runtime_mode: String,
    pub title: String,
    #[serde(default)]
    pub provider_session_id: Option<String>,
    #[serde(default)]
    pub provider_account_id: Option<String>,
    /// Provider switch armed in the composer but not yet handed off.
    #[serde(default)]
    pub pending_switch: Option<Value>,
    pub blocks: Value,
    #[serde(default)]
    pub queued_messages: Vec<Value>,
    #[serde(default)]
    pub queue_status: Option<String>,
    /// Last context-window reading reported by the harness, if any.
    #[serde(default)]
    pub context_used: Option<i64>,
    #[serde(default)]
    pub context_window: Option<i64>,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub worktree_cwd: Option<String>,
    #[serde(default)]
    pub worktree_removed: bool,
    #[serde(default)]
    pub linked_work_item: Option<Value>,
    #[serde(default)]
    pub automation_id: Option<String>,
    /// The stored revision this snapshot was built from. A write whose base
    /// is no longer current is refused (see `STALE_SESSION_WRITE`). `None`
    /// writes unconditionally, for callers that never loaded the row.
    #[serde(default)]
    pub base_revision: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    #[serde(default)]
    pub sidebar_hidden: bool,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub orchestration_lead_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub orchestration: Option<Value>,
    pub cwd: String,
    pub harness: String,
    pub model: String,
    pub runtime_mode: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree_cwd: Option<String>,
    #[serde(default)]
    pub worktree_removed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    pub additions: i64,
    pub deletions: i64,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub draft: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub linked_work_item: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub automation_id: Option<String>,
    #[serde(default)]
    pub revision: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRecord {
    #[serde(default)]
    pub sidebar_hidden: bool,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub orchestration_lead_id: Option<String>,
    pub cwd: String,
    pub harness: String,
    pub model: String,
    pub model_settings: Value,
    pub runtime_mode: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_switch: Option<Value>,
    pub blocks: Value,
    #[serde(default)]
    pub queued_messages: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queue_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_used: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree_cwd: Option<String>,
    #[serde(default)]
    pub worktree_removed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub linked_work_item: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub automation_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub revision: i64,
}

#[tauri::command(async)]
pub fn session_upsert(
    app: AppHandle,
    window: tauri::Window,
    store: State<'_, SessionStore>,
    mut session: SessionUpsert,
) -> Result<SessionSummary, String> {
    validate_id(&session.id, "session")?;
    if session.cwd.trim().is_empty() {
        return Err("cwd is required".into());
    }
    if let Some(provider_session_id) = &session.provider_session_id {
        if !provider_session_id.is_empty() {
            validate_id(provider_session_id, "provider session")?;
        }
    }
    if let Some(provider_account_id) = &session.provider_account_id {
        if !provider_account_id.is_empty() {
            validate_id(provider_account_id, "provider account")?;
        }
    }
    if let Some(automation_id) = &session.automation_id {
        if !automation_id.is_empty() {
            validate_id(automation_id, "automation")?;
        }
    }
    if !session.model_settings.is_object() {
        return Err("modelSettings must be an object".into());
    }
    if !session.blocks.is_array() {
        return Err("blocks must be an array".into());
    }
    crate::secrets::scrub_saved(&app, &mut session.blocks);

    // Git runs before the lock so a slow repository does not hold every save.
    let git = crate::fs::git_info_for(&git_root(&session));
    let conn = store.conn.lock().map_err(|_| "Session store is locked")?;
    let summary = upsert_session_with_git(&conn, &session, git).map_err(|e| e.to_string())?;
    drop(conn);
    if let Some(snapshots) = &store.snapshots {
        snapshots.after_save();
    }
    announce_saved(&app, &window, &summary);
    Ok(summary)
}

pub(crate) const SESSION_SAVED: &str = "irgat:session-saved";

/// Other windows showing this chat refresh their copy instead of holding a
/// snapshot that the next save would have to refuse.
pub(crate) fn announce_saved(app: &AppHandle, window: &tauri::Window, summary: &SessionSummary) {
    let _ = app.emit(
        SESSION_SAVED,
        json!({
            "sessionId": summary.id,
            "revision": summary.revision,
            "origin": window.label(),
        }),
    );
}

/// Origin of a change no window made, so every window refreshes.
pub(super) const STORE_ORIGIN: &str = "session-store";

/// Announces revisions the store changed on its own, such as detaching
/// sessions from a removed worktree.
pub(crate) fn announce_revisions(app: &AppHandle, revisions: &[(String, i64)]) {
    for (id, revision) in revisions {
        let _ = app.emit(
            SESSION_SAVED,
            json!({ "sessionId": id, "revision": revision, "origin": STORE_ORIGIN }),
        );
    }
}

pub(super) fn generated_image_paths(blocks: &Value) -> Vec<String> {
    blocks
        .as_array()
        .into_iter()
        .flatten()
        .filter(|block| block.get("role").and_then(Value::as_str) == Some("image"))
        .filter_map(|block| {
            block
                .get("image")
                .and_then(|image| image.get("path"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .collect()
}

#[tauri::command(async)]
pub fn session_list_by_project(
    store: State<'_, SessionStore>,
    cwd: String,
) -> Result<Vec<SessionSummary>, String> {
    if cwd.trim().is_empty() {
        return Err("cwd is required".into());
    }
    let git = crate::fs::git_info_for(&crate::fs::expand_home(&cwd));
    let conn = store.conn.lock().map_err(|_| "Session store is locked")?;
    list_by_project_with_git(&conn, &cwd, &git).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn session_rebase_project(
    store: State<'_, SessionStore>,
    from_cwd: String,
    to_cwd: String,
) -> Result<(), String> {
    if from_cwd.trim().is_empty() || to_cwd.trim().is_empty() {
        return Err("project paths are required".into());
    }
    let conn = store.conn.lock().map_err(|_| "Session store is locked")?;
    rebase_project(&conn, &from_cwd, &to_cwd).map_err(|error| error.to_string())
}

pub(super) fn rebase_project(
    conn: &Connection,
    from_cwd: &str,
    to_cwd: &str,
) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE sessions SET cwd = ?2 WHERE cwd = ?1",
        params![from_cwd, to_cwd],
    )?;
    Ok(())
}

#[tauri::command(async)]
pub fn session_list_linked(store: State<'_, SessionStore>) -> Result<Vec<SessionSummary>, String> {
    let conn = store.conn.lock().map_err(|_| "Session store is locked")?;
    list_linked(&conn).map_err(|e| e.to_string())
}

pub(super) const MAX_RECENT_SESSIONS: usize = 500;

/// Chats across every project, newest first, for cross-session references.
/// With `id_prefix`, archived chats are included so an existing reference to
/// one still resolves.
#[tauri::command(async)]
pub fn session_list_recent(
    store: State<'_, SessionStore>,
    limit: Option<usize>,
    id_prefix: Option<String>,
) -> Result<Vec<SessionSummary>, String> {
    let prefix = id_prefix.filter(|prefix| !prefix.is_empty());
    if let Some(prefix) = &prefix {
        if prefix.len() > 64
            || !prefix
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-')
        {
            return Err("Invalid session id prefix".into());
        }
    }
    let limit = limit.unwrap_or(200).clamp(1, MAX_RECENT_SESSIONS);
    let conn = store.conn.lock().map_err(|_| "Session store is locked")?;
    list_recent(&conn, limit, prefix.as_deref()).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn session_get(
    store: State<'_, SessionStore>,
    session_id: String,
) -> Result<Option<SessionRecord>, String> {
    validate_id(&session_id, "session")?;
    let conn = store.conn.lock().map_err(|_| "Session store is locked")?;
    get_session(&conn, &session_id).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn session_delete(
    app: AppHandle,
    store: State<'_, SessionStore>,
    session_id: String,
    mut image_paths: Vec<String>,
) -> Result<(), String> {
    validate_id(&session_id, "session")?;
    let conn = store.conn.lock().map_err(|_| "Session store is locked")?;
    let persisted_paths = get_session(&conn, &session_id)
        .ok()
        .flatten()
        .map(|record| generated_image_paths(&record.blocks))
        .unwrap_or_default();
    image_paths.extend(persisted_paths);
    image_paths.extend(
        crate::irgat_transcript::generated_image_paths(&conn, &session_id)
            .map_err(|e| e.to_string())?,
    );
    let released = delete_session(&conn, &session_id).map_err(|e| e.to_string())?;
    drop(conn);
    announce_revisions(&app, &released);
    crate::secrets::end_session(&app, &session_id);
    crate::checkpoint::prune_deleted_session(&app, &session_id);
    if !image_paths.is_empty() {
        if let Err(error) = crate::fs::delete_generated_images_sync(&app, &image_paths) {
            eprintln!("Generated image cleanup will need a retry: {error}");
        }
    }
    let _ = app.emit(crate::reminders::CHANGED, ());
    // The board dropped this session's links with it.
    let _ = app.emit(crate::kanban::KANBAN_CHANGED_EVENT, ());
    Ok(())
}

#[tauri::command(async)]
pub fn session_set_archived(
    app: AppHandle,
    store: State<'_, SessionStore>,
    session_id: String,
    archived: bool,
) -> Result<(), String> {
    validate_id(&session_id, "session")?;
    let conn = store.conn.lock().map_err(|_| "Session store is locked")?;
    set_archived(&conn, &session_id, archived).map_err(|e| e.to_string())?;
    drop(conn);
    // Archiving ends the task; a value bound to the chat ends with it.
    if archived {
        crate::secrets::end_session(&app, &session_id);
    }
    Ok(())
}

#[tauri::command(async)]
pub fn session_set_pinned(
    store: State<'_, SessionStore>,
    session_id: String,
    pinned: bool,
) -> Result<(), String> {
    validate_id(&session_id, "session")?;
    let conn = store.conn.lock().map_err(|_| "Session store is locked")?;
    set_pinned(&conn, &session_id, pinned).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn session_set_linked_work_item(
    store: State<'_, SessionStore>,
    session_id: String,
    linked_work_item: Option<Value>,
) -> Result<(), String> {
    validate_id(&session_id, "session")?;
    let conn = store.conn.lock().map_err(|_| "Session store is locked")?;
    set_linked_work_item(&conn, &session_id, linked_work_item.as_ref()).map_err(|e| e.to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InFlightSession {
    pub session_id: String,
    pub cwd: String,
}

#[tauri::command(async)]
pub fn session_set_in_flight(
    store: State<'_, SessionStore>,
    sessions: Vec<InFlightSession>,
) -> Result<(), String> {
    for session in &sessions {
        validate_id(&session.session_id, "session")?;
        if session.cwd.trim().is_empty() {
            return Err("cwd is required".into());
        }
    }
    let mut conn = store.conn.lock().map_err(|_| "Session store is locked")?;
    replace_in_flight(&mut conn, &sessions).map_err(|e| e.to_string())
}

/// Read the quit snapshot without clearing it. Vite/dev reloads must not
/// consume the only copy.
#[tauri::command(async)]
pub fn session_list_in_flight(
    store: State<'_, SessionStore>,
) -> Result<Vec<InFlightSession>, String> {
    let conn = store.conn.lock().map_err(|_| "Session store is locked")?;
    list_in_flight(&conn).map_err(|e| e.to_string())
}

/// Read and clear the quit snapshot so a restored window cannot take it twice.
#[tauri::command(async)]
pub fn session_take_in_flight(
    store: State<'_, SessionStore>,
) -> Result<Vec<InFlightSession>, String> {
    let mut conn = store.conn.lock().map_err(|_| "Session store is locked")?;
    take_in_flight(&mut conn).map_err(|e| e.to_string())
}

pub(super) const WORKSPACE_SNAPSHOT_MAX_BYTES: usize = 2_000_000;

#[tauri::command(async)]
pub fn workspace_set_snapshot(
    store: State<'_, SessionStore>,
    snapshot: Value,
) -> Result<(), String> {
    if !snapshot.is_object() {
        return Err("workspace snapshot must be an object".into());
    }
    let json = serde_json::to_string(&snapshot).map_err(|e| e.to_string())?;
    if json.len() > WORKSPACE_SNAPSHOT_MAX_BYTES {
        return Err("workspace snapshot is too large".into());
    }
    let conn = store.conn.lock().map_err(|_| "Session store is locked")?;
    set_workspace_snapshot(&conn, &json).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn workspace_get_snapshot(store: State<'_, SessionStore>) -> Result<Option<Value>, String> {
    let conn = store.conn.lock().map_err(|_| "Session store is locked")?;
    let json = get_workspace_snapshot(&conn).map_err(|e| e.to_string())?;
    match json {
        None => Ok(None),
        Some(raw) => serde_json::from_str(&raw).map_err(|e| e.to_string()),
    }
}

/// The folder whose branch and repository label the session.
pub(super) fn git_root(session: &SessionUpsert) -> PathBuf {
    crate::fs::expand_home(
        session
            .worktree_cwd
            .as_deref()
            .filter(|cwd| !cwd.is_empty())
            .unwrap_or(&session.cwd),
    )
}

pub(crate) fn upsert_session(
    conn: &Connection,
    session: &SessionUpsert,
) -> rusqlite::Result<SessionSummary> {
    upsert_session_with_git(conn, session, crate::fs::git_info_for(&git_root(session)))
}

/// Saves in one write transaction, so another writer of the database (a
/// second app) cannot change the row between the revision check and the
/// write. A caller that already holds a transaction keeps it.
pub(super) fn upsert_session_with_git(
    conn: &Connection,
    session: &SessionUpsert,
    git: crate::fs::GitInfo,
) -> rusqlite::Result<SessionSummary> {
    if !conn.is_autocommit() {
        return write_session(conn, session, git);
    }
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    let summary = write_session(&tx, session, git)?;
    tx.commit()?;
    Ok(summary)
}

pub(super) fn write_session(
    conn: &Connection,
    session: &SessionUpsert,
    git: crate::fs::GitInfo,
) -> rusqlite::Result<SessionSummary> {
    let now = now_millis();
    let model_settings = serde_json::to_string(&session.model_settings)
        .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
    let blocks = crate::artifacts::retain_existing_cards(conn, &session.blocks)?;
    let blocks_json = serde_json::to_string(blocks.as_ref())
        .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
    let queued_messages_json = serde_json::to_string(&session.queued_messages)
        .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
    let linked_work_item_json = session
        .linked_work_item
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
    let pending_switch_json = session
        .pending_switch
        .as_ref()
        .filter(|value| value.is_object())
        .map(serde_json::to_string)
        .transpose()
        .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
    let automation_id = session
        .automation_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let provider_session_id = session
        .provider_session_id
        .as_ref()
        .map(|value| value.trim())
        .filter(|value| !value.is_empty());
    let provider_account_id = session
        .provider_account_id
        .as_ref()
        .map(|value| value.trim())
        .filter(|value| !value.is_empty());
    let branch = if session.worktree_removed {
        None
    } else {
        git.branch
            .as_deref()
            .filter(|value| !value.is_empty())
            .or_else(|| {
                session
                    .branch
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
            })
    };
    let worktree_cwd = session
        .worktree_cwd
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());

    let has_user_message = has_user_block(&session.blocks);
    let is_draft = has_draft_block(&session.blocks);

    let existing: Option<(i64, i64, String, i64, i64, String)> = conn
        .query_row(
            "SELECT created_at, updated_at, blocks_json, archived, pinned, queued_messages_json FROM sessions WHERE id = ?1",
            params![session.id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?)),
        )
        .optional()?;
    let (stored_revision, stored_fingerprint): (i64, Option<String>) = conn
        .query_row(
            "SELECT revision, write_fingerprint FROM sessions WHERE id = ?1",
            params![session.id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .unwrap_or((0, None));
    if let Some(base) = session.base_revision {
        // A row deleted elsewhere is not "newer data", so recreating it stays
        // allowed; only a snapshot older than the stored one is refused.
        if existing.is_some() && base != stored_revision {
            return Err(stale_write(stored_revision));
        }
    }
    if !session.worktree_removed {
        refuse_pending_removal(conn, &git_root(session))?;
    }
    let fingerprint = write_fingerprint(session, &blocks_json, &queued_messages_json);
    // Identical rewrites keep the revision, so a window that merely adopts
    // another window's save does not invalidate that window in turn.
    let revision = if existing.is_some() && stored_fingerprint.as_deref() == Some(&fingerprint) {
        stored_revision
    } else {
        stored_revision + 1
    };
    let created_at = existing
        .as_ref()
        .map(|(value, _, _, _, _, _)| *value)
        .unwrap_or(now);
    let updated_at = match &existing {
        Some((_, prev_updated, prev_blocks, _, _, prev_queue))
            if json_eq(prev_blocks, blocks.as_ref()) && prev_queue == &queued_messages_json =>
        {
            *prev_updated
        }
        _ => now,
    };
    let archived = existing
        .as_ref()
        .map(|(_, _, _, value, _, _)| *value != 0)
        .unwrap_or(false);
    let pinned = existing
        .as_ref()
        .map(|(_, _, _, _, value, _)| *value != 0)
        .unwrap_or(false);

    let written = conn.execute(
        "INSERT INTO sessions (
           id, cwd, harness, model, model_settings, runtime_mode, title,
           provider_session_id, blocks_json, created_at, updated_at, branch,
           context_used, context_window, worktree_cwd, has_user_message,
           linked_work_item_json, provider_account_id, worktree_removed, is_draft,
           automation_id, queued_messages_json, queue_status, sidebar_hidden,
           pending_switch_json, revision, write_fingerprint
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27)
         ON CONFLICT(id) DO UPDATE SET
           cwd = excluded.cwd,
           harness = excluded.harness,
           model = excluded.model,
           model_settings = excluded.model_settings,
           runtime_mode = excluded.runtime_mode,
           title = excluded.title,
           provider_session_id = excluded.provider_session_id,
           blocks_json = excluded.blocks_json,
           updated_at = excluded.updated_at,
           branch = excluded.branch,
           context_used = excluded.context_used,
           context_window = excluded.context_window,
           worktree_cwd = excluded.worktree_cwd,
           has_user_message = excluded.has_user_message,
           linked_work_item_json = excluded.linked_work_item_json,
           provider_account_id = excluded.provider_account_id,
           worktree_removed = excluded.worktree_removed,
           is_draft = excluded.is_draft,
           automation_id = excluded.automation_id,
           queued_messages_json = excluded.queued_messages_json,
           queue_status = excluded.queue_status,
           sidebar_hidden = excluded.sidebar_hidden,
           pending_switch_json = excluded.pending_switch_json,
           revision = excluded.revision,
           write_fingerprint = excluded.write_fingerprint
         WHERE sessions.revision = ?28",
        params![
            session.id,
            session.cwd,
            session.harness,
            session.model,
            model_settings,
            session.runtime_mode,
            session.title,
            provider_session_id,
            blocks_json,
            created_at,
            updated_at,
            branch,
            session.context_used,
            session.context_window,
            worktree_cwd,
            i64::from(has_user_message),
            linked_work_item_json,
            provider_account_id,
            i64::from(session.worktree_removed),
            i64::from(is_draft),
            automation_id,
            queued_messages_json,
            session.queue_status,
            i64::from(session.sidebar_hidden),
            pending_switch_json,
            revision,
            fingerprint,
            session.base_revision.unwrap_or(stored_revision),
        ],
    )?;
    if written == 0 {
        let current = conn.query_row(
            "SELECT revision FROM sessions WHERE id = ?1",
            params![session.id],
            |row| row.get(0),
        )?;
        return Err(stale_write(current));
    }

    remember_worker_from_blocks(conn, &session.id, &session.blocks)?;
    Ok(SessionSummary {
        sidebar_hidden: session.sidebar_hidden,
        id: session.id.clone(),
        orchestration_lead_id: worker_parent(conn, &session.id)?,
        orchestration: orchestration_summary(conn, &session.id)?,
        cwd: session.cwd.clone(),
        harness: session.harness.clone(),
        model: session.model.clone(),
        runtime_mode: session.runtime_mode.clone(),
        title: session.title.clone(),
        provider_session_id: provider_session_id.map(str::to_owned),
        branch: branch.map(str::to_owned),
        worktree_cwd: worktree_cwd.map(str::to_owned),
        worktree_removed: session.worktree_removed,
        repo: git.repo,
        additions: 0,
        deletions: 0,
        created_at,
        updated_at,
        archived,
        pinned,
        draft: is_draft,
        linked_work_item: session.linked_work_item.clone(),
        automation_id: automation_id.map(str::to_owned),
        revision,
    })
}

/// A worktree is detached from its sessions before Git deletes it, and the
/// store is not locked meanwhile. Attaching a session to it then would leave
/// the session in a folder that is about to disappear.
pub(super) fn refuse_pending_removal(conn: &Connection, root: &Path) -> rusqlite::Result<()> {
    let pending = conn
        .prepare("SELECT path FROM worktree_removals")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if pending
        .iter()
        .any(|path| crate::worktrees::contains_working_dir(Path::new(path), root))
    {
        return Err(rusqlite::Error::ToSqlConversionFailure(
            "This worktree is being removed".into(),
        ));
    }
    Ok(())
}

/// Error text prefix the frontend matches to tell a refused stale snapshot
/// from a failed write. The stored revision follows the colon.
pub(crate) const STALE_SESSION_WRITE: &str = "stale-session-write";

#[derive(Debug)]
pub(super) struct StaleWrite(i64);

impl std::fmt::Display for StaleWrite {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{STALE_SESSION_WRITE}:{}", self.0)
    }
}

impl std::error::Error for StaleWrite {}

pub(super) fn stale_write(current: i64) -> rusqlite::Error {
    rusqlite::Error::ToSqlConversionFailure(Box::new(StaleWrite(current)))
}

/// Everything a write stores for this row, so an identical rewrite is
/// recognised without comparing transcripts again.
pub(super) fn write_fingerprint(
    session: &SessionUpsert,
    blocks_json: &str,
    queue_json: &str,
) -> String {
    use sha2::{Digest, Sha256};
    let header = json!([
        session.cwd,
        session.harness,
        session.model,
        session.model_settings,
        session.runtime_mode,
        session.title,
        session.provider_session_id,
        session.provider_account_id,
        session.queue_status,
        session.context_used,
        session.context_window,
        session.branch,
        session.worktree_cwd,
        session.worktree_removed,
        session.linked_work_item,
        session.automation_id,
        session.sidebar_hidden,
        session.pending_switch,
    ]);
    let mut hash = Sha256::new();
    hash.update(header.to_string().as_bytes());
    hash.update([0]);
    hash.update(blocks_json.as_bytes());
    hash.update([0]);
    hash.update(queue_json.as_bytes());
    format!("{:x}", hash.finalize())
}

#[cfg(test)]
pub(super) fn list_by_project(
    conn: &Connection,
    cwd: &str,
) -> rusqlite::Result<Vec<SessionSummary>> {
    list_by_project_with_git(
        conn,
        cwd,
        &crate::fs::git_info_for(&crate::fs::expand_home(cwd)),
    )
}

pub(super) fn list_by_project_with_git(
    conn: &Connection,
    cwd: &str,
    git: &crate::fs::GitInfo,
) -> rusqlite::Result<Vec<SessionSummary>> {
    let mut statement = conn.prepare(
        "SELECT id, cwd, harness, model, runtime_mode, title, provider_session_id,
                created_at, updated_at, branch, archived, pinned,
                linked_work_item_json,
                (SELECT summary FROM orchestration_sidebar WHERE lead_id = sessions.id), worktree_cwd,
                worktree_removed, is_draft, automation_id, sidebar_hidden
         FROM sessions
         WHERE cwd = ?1
           AND has_user_message = 1
           AND id NOT IN (SELECT id FROM sessions WHERE inbox_ask IS NOT NULL)
           AND id NOT IN (SELECT session_id FROM orchestration_workers)
         ORDER BY updated_at DESC, id ASC",
    )?;
    let rows = statement.query_map(params![cwd], |row| {
        let stored_branch: Option<String> = row.get(9)?;
        let archived: i64 = row.get(10)?;
        let pinned: i64 = row.get(11)?;
        let linked_work_item = optional_json(row.get(12)?);
        Ok(SessionSummary {
            sidebar_hidden: row.get::<_, i64>(18)? != 0,
            id: row.get(0)?,
            orchestration_lead_id: None,
            orchestration: optional_json(row.get(13)?),
            cwd: row.get(1)?,
            harness: row.get(2)?,
            model: row.get(3)?,
            runtime_mode: row.get(4)?,
            title: row.get(5)?,
            provider_session_id: row.get(6)?,
            created_at: row.get(7)?,
            updated_at: row.get(8)?,
            branch: if row.get::<_, i64>(15)? != 0 {
                None
            } else {
                nonempty(stored_branch).or_else(|| git.branch.clone())
            },
            worktree_cwd: row.get(14)?,
            worktree_removed: row.get::<_, i64>(15)? != 0,
            repo: git.repo.clone(),
            additions: 0,
            deletions: 0,
            archived: archived != 0,
            pinned: pinned != 0,
            draft: row.get::<_, i64>(16)? != 0,
            linked_work_item,
            automation_id: nonempty(row.get(17)?),
            revision: 0,
        })
    })?;
    rows.collect()
}

pub(super) fn list_linked(conn: &Connection) -> rusqlite::Result<Vec<SessionSummary>> {
    let mut statement = conn.prepare(
        "SELECT id, cwd, harness, model, runtime_mode, title, provider_session_id,
                created_at, updated_at, branch, archived, pinned,
                linked_work_item_json,
                (SELECT summary FROM orchestration_sidebar WHERE lead_id = sessions.id), worktree_cwd,
                worktree_removed, is_draft, automation_id, sidebar_hidden
         FROM sessions
         WHERE has_user_message = 1
           AND linked_work_item_json IS NOT NULL
           AND id NOT IN (SELECT id FROM sessions WHERE inbox_ask IS NOT NULL)
           AND id NOT IN (SELECT session_id FROM orchestration_workers)
         ORDER BY updated_at DESC, id ASC",
    )?;
    let rows = statement.query_map([], |row| {
        let archived: i64 = row.get(10)?;
        let pinned: i64 = row.get(11)?;
        Ok(SessionSummary {
            sidebar_hidden: row.get::<_, i64>(18)? != 0,
            id: row.get(0)?,
            orchestration_lead_id: None,
            orchestration: optional_json(row.get(13)?),
            cwd: row.get(1)?,
            harness: row.get(2)?,
            model: row.get(3)?,
            runtime_mode: row.get(4)?,
            title: row.get(5)?,
            provider_session_id: row.get(6)?,
            created_at: row.get(7)?,
            updated_at: row.get(8)?,
            branch: nonempty(row.get(9)?),
            worktree_cwd: row.get(14)?,
            worktree_removed: row.get::<_, i64>(15)? != 0,
            repo: None,
            additions: 0,
            deletions: 0,
            archived: archived != 0,
            pinned: pinned != 0,
            draft: row.get::<_, i64>(16)? != 0,
            linked_work_item: optional_json(row.get(12)?),
            automation_id: nonempty(row.get(17)?),
            revision: 0,
        })
    })?;
    rows.collect()
}

pub(super) fn list_recent(
    conn: &Connection,
    limit: usize,
    id_prefix: Option<&str>,
) -> rusqlite::Result<Vec<SessionSummary>> {
    let mut statement = conn.prepare(
        "SELECT id, cwd, harness, model, runtime_mode, title, provider_session_id,
                created_at, updated_at, branch, archived, pinned,
                linked_work_item_json, worktree_cwd, worktree_removed, is_draft,
                automation_id, sidebar_hidden
         FROM sessions
         WHERE has_user_message = 1
           AND (?1 IS NULL OR substr(lower(id), 1, length(?1)) = lower(?1))
           AND (?1 IS NOT NULL OR (archived = 0 AND sidebar_hidden = 0))
           AND id NOT IN (SELECT id FROM sessions WHERE inbox_ask IS NOT NULL)
           AND id NOT IN (SELECT session_id FROM orchestration_workers)
         ORDER BY updated_at DESC, id ASC
         LIMIT ?2",
    )?;
    let rows = statement.query_map(params![id_prefix, limit as i64], |row| {
        Ok(SessionSummary {
            sidebar_hidden: row.get::<_, i64>(17)? != 0,
            id: row.get(0)?,
            orchestration_lead_id: None,
            orchestration: None,
            cwd: row.get(1)?,
            harness: row.get(2)?,
            model: row.get(3)?,
            runtime_mode: row.get(4)?,
            title: row.get(5)?,
            provider_session_id: row.get(6)?,
            created_at: row.get(7)?,
            updated_at: row.get(8)?,
            branch: nonempty(row.get(9)?),
            worktree_cwd: row.get(13)?,
            worktree_removed: row.get::<_, i64>(14)? != 0,
            repo: None,
            additions: 0,
            deletions: 0,
            archived: row.get::<_, i64>(10)? != 0,
            pinned: row.get::<_, i64>(11)? != 0,
            draft: row.get::<_, i64>(15)? != 0,
            linked_work_item: optional_json(row.get(12)?),
            automation_id: nonempty(row.get(16)?),
            revision: 0,
        })
    })?;
    rows.collect()
}

/// Mirrors the sidebar's notion of a listable session: a transcript that the
/// user has actually said something in.
pub(super) fn has_user_block(blocks: &Value) -> bool {
    blocks.as_array().is_some_and(|blocks| {
        blocks
            .iter()
            .any(|block| block.get("role").and_then(Value::as_str) == Some("user"))
    })
}

pub(super) fn has_draft_block(blocks: &Value) -> bool {
    blocks.as_array().is_some_and(|blocks| {
        blocks.iter().any(|block| {
            block.get("role").and_then(Value::as_str) == Some("user")
                && block.get("draft").and_then(Value::as_bool) == Some(true)
        })
    })
}

pub(super) fn nonempty(value: Option<String>) -> Option<String> {
    value.filter(|value| !value.is_empty())
}

pub(super) fn json_eq(raw: &str, incoming: &Value) -> bool {
    match serde_json::from_str::<Value>(raw) {
        Ok(previous) => previous == *incoming,
        Err(_) => false,
    }
}

pub(super) fn optional_json(raw: Option<String>) -> Option<Value> {
    raw.and_then(|value| serde_json::from_str(&value).ok())
}

/// Deletes the session and returns the workers it released with their new
/// revisions.
pub(super) fn delete_session(
    conn: &Connection,
    session_id: &str,
) -> rusqlite::Result<Vec<(String, i64)>> {
    let tx = conn.unchecked_transaction()?;
    let parent = worker_parent(&tx, session_id)?;
    // Ownership is also carried in transcripts for older clients. Release
    // that metadata along with the index so reopening a worker stays detached.
    let workers = tx.prepare("SELECT id, blocks_json FROM sessions WHERE id IN (SELECT session_id FROM orchestration_workers WHERE lead_id = ?1)")?
        .query_map([session_id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut released = Vec::new();
    for (id, raw) in workers {
        let mut blocks: Value = serde_json::from_str(&raw).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
        })?;
        if let Some(blocks) = blocks.as_array_mut() {
            for block in blocks {
                if block["orchestrationLeadId"] == session_id {
                    if let Some(block) = block.as_object_mut() {
                        block.remove("orchestrationLeadId");
                    }
                }
            }
        }
        // A new revision refuses an older snapshot that still names the lead.
        let revision = tx.query_row(
            "UPDATE sessions SET blocks_json = ?1, revision = revision + 1,
               write_fingerprint = NULL WHERE id = ?2 RETURNING revision",
            params![blocks.to_string(), id],
            |row| row.get(0),
        )?;
        released.push((id, revision));
    }
    tx.execute(
        "DELETE FROM orchestration_runs WHERE lead_id = ?1",
        [session_id],
    )?;
    tx.execute(
        "DELETE FROM orchestration_sidebar WHERE lead_id = ?1",
        [session_id],
    )?;
    if let Some(parent) = parent.filter(|id| id != session_id) {
        let raw: Option<String> = tx
            .query_row(
                "SELECT state FROM orchestration_runs WHERE lead_id = ?1",
                [&parent],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(raw) = raw {
            let mut run: Value = serde_json::from_str(&raw).map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(
                    0,
                    rusqlite::types::Type::Text,
                    Box::new(e),
                )
            })?;
            let mut removed = false;
            if let Some(tasks) = run["tasks"].as_array_mut() {
                let ids: Vec<String> = tasks
                    .iter()
                    .filter(|task| task["sessionId"] == session_id)
                    .filter_map(|task| task["id"].as_str().map(str::to_string))
                    .collect();
                let before = tasks.len();
                tasks.retain(|task| task["sessionId"] != session_id);
                removed = before != tasks.len();
                if removed {
                    for task in tasks {
                        if let Some(deps) = task["dependsOn"].as_array_mut() {
                            deps.retain(|dep| !ids.iter().any(|id| dep == id));
                        }
                        // Removing a prerequisite must not release queued work.
                        // The app stops the run before deleting any current member.
                        if matches!(
                            task["status"].as_str(),
                            Some("queued" | "running" | "cancelling")
                        ) {
                            task["status"] = json!("cancelled");
                            task["accepted"] = json!(false);
                            task["delivered"] = json!(true);
                        }
                    }
                }
            }
            if removed {
                if matches!(run["status"].as_str(), Some("active" | "paused")) {
                    run["status"] = json!("stopped");
                    run["error"] =
                        json!("A worker conversation was deleted. Start a new run to continue.");
                }
                run["requests"] = json!({});
                tx.execute(
                    "UPDATE orchestration_runs SET state = ?1 WHERE lead_id = ?2",
                    params![run.to_string(), parent],
                )?;
                index_orchestration(&tx, &parent, &run)?;
            }
        }
        // Also handle summaries left by an older client without a run record.
        if let Some(mut summary) = orchestration_summary(&tx, &parent)? {
            if let Some(tasks) = summary["tasks"].as_array_mut() {
                tasks.retain(|task| task["sessionId"] != session_id);
            }
            tx.execute(
                "UPDATE orchestration_sidebar SET summary = ?1 WHERE lead_id = ?2",
                params![summary.to_string(), parent],
            )?;
        }
    }
    tx.execute(
        "DELETE FROM orchestration_workers WHERE session_id = ?1 OR lead_id = ?1",
        [session_id],
    )?;
    forget_kanban_links(&tx, session_id)?;
    tx.execute("DELETE FROM sessions WHERE id = ?1", [session_id])?;
    tx.commit()?;
    Ok(released)
}

/// Clears the board's links to a session that is going away: a card keeps its
/// content but loses the link, and the board may file a card for a session by
/// that id again. The board creates its own tables, so a database where it was
/// never opened simply has nothing to clear.
fn forget_kanban_links(conn: &Connection, session_id: &str) -> rusqlite::Result<()> {
    for (table, statement) in [
        (
            "kanban_cards",
            "UPDATE kanban_cards SET session_id = NULL WHERE session_id = ?1",
        ),
        (
            "kanban_session_dismissals",
            "DELETE FROM kanban_session_dismissals WHERE session_id = ?1",
        ),
    ] {
        if !table_exists(conn, table)? {
            continue;
        }
        conn.execute(statement, [session_id])?;
    }
    Ok(())
}

fn table_exists(conn: &Connection, table: &str) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        [table],
        |row| row.get(0),
    )
}

pub(super) fn set_archived(
    conn: &Connection,
    session_id: &str,
    archived: bool,
) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE sessions SET archived = ?1 WHERE id = ?2",
        params![if archived { 1 } else { 0 }, session_id],
    )?;
    Ok(())
}

pub(super) fn set_pinned(
    conn: &Connection,
    session_id: &str,
    pinned: bool,
) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE sessions SET pinned = ?1 WHERE id = ?2",
        params![if pinned { 1 } else { 0 }, session_id],
    )?;
    Ok(())
}

pub(super) fn set_linked_work_item(
    conn: &Connection,
    session_id: &str,
    linked_work_item: Option<&Value>,
) -> rusqlite::Result<()> {
    let linked_work_item_json = linked_work_item
        .map(serde_json::to_string)
        .transpose()
        .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?;
    conn.execute(
        "UPDATE sessions SET linked_work_item_json = ?1 WHERE id = ?2",
        params![linked_work_item_json, session_id],
    )?;
    Ok(())
}

pub(crate) fn get_session(
    conn: &Connection,
    session_id: &str,
) -> rusqlite::Result<Option<SessionRecord>> {
    get_session_record(conn, session_id, true)
}

pub(crate) fn get_session_metadata(
    conn: &Connection,
    session_id: &str,
) -> rusqlite::Result<Option<SessionRecord>> {
    get_session_record(conn, session_id, false)
}

pub(super) fn get_session_record(
    conn: &Connection,
    session_id: &str,
    with_blocks: bool,
) -> rusqlite::Result<Option<SessionRecord>> {
    let blocks = if with_blocks { "blocks_json" } else { "'[]'" };
    conn.query_row(
        &format!(
            "SELECT id, cwd, harness, model, model_settings, runtime_mode, title,
                provider_session_id, {blocks}, created_at, updated_at,
                context_used, context_window, branch, worktree_cwd,
                linked_work_item_json, provider_account_id, worktree_removed,
                automation_id, queued_messages_json, queue_status, sidebar_hidden,
                pending_switch_json, revision
         FROM sessions
         WHERE id = ?1 AND inbox_ask IS NULL"
        ),
        params![session_id],
        |row| {
            let model_settings_raw: String = row.get(4)?;
            let blocks_raw: String = row.get(8)?;
            let model_settings = serde_json::from_str(&model_settings_raw).map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(
                    4,
                    rusqlite::types::Type::Text,
                    Box::new(e),
                )
            })?;
            let blocks = serde_json::from_str(&blocks_raw).map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(
                    8,
                    rusqlite::types::Type::Text,
                    Box::new(e),
                )
            })?;
            Ok(SessionRecord {
                sidebar_hidden: row.get::<_, i64>(21)? != 0,
                id: row.get(0)?,
                orchestration_lead_id: worker_parent(conn, session_id)?,
                cwd: row.get(1)?,
                harness: row.get(2)?,
                model: row.get(3)?,
                model_settings,
                runtime_mode: row.get(5)?,
                title: row.get(6)?,
                provider_session_id: row.get(7)?,
                blocks,
                queued_messages: serde_json::from_str(&row.get::<_, String>(19)?).map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(
                        19,
                        rusqlite::types::Type::Text,
                        Box::new(e),
                    )
                })?,
                queue_status: row.get(20)?,
                context_used: row.get(11)?,
                context_window: row.get(12)?,
                branch: row.get(13)?,
                worktree_cwd: row.get(14)?,
                worktree_removed: row.get::<_, i64>(17)? != 0,
                linked_work_item: optional_json(row.get(15)?),
                provider_account_id: row.get(16)?,
                pending_switch: optional_json(row.get(22)?),
                automation_id: nonempty(row.get(18)?),
                created_at: row.get(9)?,
                updated_at: row.get(10)?,
                revision: row.get(23)?,
            })
        },
    )
    .optional()
}

pub(super) fn list_in_flight(conn: &Connection) -> rusqlite::Result<Vec<InFlightSession>> {
    let mut statement = conn.prepare(
        "SELECT session_id, cwd FROM in_flight_sessions ORDER BY sort_index ASC, session_id ASC",
    )?;
    let rows = statement.query_map([], |row| {
        Ok(InFlightSession {
            session_id: row.get(0)?,
            cwd: row.get(1)?,
        })
    })?;
    rows.collect()
}

pub(super) fn replace_in_flight(
    conn: &mut Connection,
    sessions: &[InFlightSession],
) -> rusqlite::Result<()> {
    let tx = conn.transaction()?;
    tx.execute("DELETE FROM in_flight_sessions", [])?;
    {
        let mut insert = tx.prepare(
            "INSERT INTO in_flight_sessions (session_id, cwd, sort_index)
             VALUES (?1, ?2, ?3)",
        )?;
        for (index, session) in sessions.iter().enumerate() {
            insert.execute(params![session.session_id, session.cwd, index as i64])?;
        }
    }
    tx.commit()?;
    Ok(())
}

pub(super) fn take_in_flight(conn: &mut Connection) -> rusqlite::Result<Vec<InFlightSession>> {
    let tx = conn.transaction()?;
    let sessions = {
        let mut statement = tx.prepare(
            "SELECT session_id, cwd FROM in_flight_sessions ORDER BY sort_index ASC, session_id ASC",
        )?;
        let rows = statement.query_map([], |row| {
            Ok(InFlightSession {
                session_id: row.get(0)?,
                cwd: row.get(1)?,
            })
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    tx.execute("DELETE FROM in_flight_sessions", [])?;
    tx.commit()?;
    Ok(sessions)
}

pub(super) fn set_workspace_snapshot(conn: &Connection, json: &str) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO workspace_snapshot (id, snapshot_json, updated_at)
         VALUES (1, ?1, ?2)
         ON CONFLICT(id) DO UPDATE SET
           snapshot_json = excluded.snapshot_json,
           updated_at = excluded.updated_at",
        params![json, now_millis()],
    )?;
    Ok(())
}

pub(super) fn get_workspace_snapshot(conn: &Connection) -> rusqlite::Result<Option<String>> {
    conn.query_row(
        "SELECT snapshot_json FROM workspace_snapshot WHERE id = 1",
        [],
        |row| row.get(0),
    )
    .optional()
}
