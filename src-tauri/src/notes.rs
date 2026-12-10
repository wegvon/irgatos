use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::fs::expand_home;
use crate::session_store::{now_millis, validate_id, SessionStore};

mod agent;
mod assets;
mod markdown;
mod store;
#[cfg(test)]
mod tests;

pub(crate) use agent::agent_action;
use agent::*;
use assets::*;
use markdown::*;
pub(crate) use store::upsert_content;
use store::*;

const TITLE_MAX: usize = 200;
const BODY_MAX: usize = 1_000_000;
const TAG_MAX: usize = 48;
const TAGS_MAX: usize = 20;
const HEADING_MAX: usize = 120;
const PREVIEW_MAX: usize = 120;
const IMAGE_MAX_BYTES: u64 = 20 * 1024 * 1024;
/// Screenshots from macOS and the iPhone arrive as HEIC; `avif` and `bmp` are
/// what other tools paste, so they are kept too.
const IMAGE_EXTENSIONS: [&str; 10] = [
    "png", "jpg", "jpeg", "gif", "webp", "svg", "heic", "heif", "avif", "bmp",
];
const IMAGE_HINT: &str = "Image must be a PNG, JPG, GIF, WebP, SVG, HEIC, HEIF, AVIF, or BMP file.";
const NOTE_ASSET_DIR: &str = "note-assets";
const NOTE_ASSET_PREFIX: &str = "/note-assets/";
const NOTE_COLUMNS: &str = "id, slug, title, body, source_session_id, source_cwd, tags_json, \
                            created_at, updated_at, slug_pending, pinned";
/// Notes an agent created carry this prefix, which is also what lets
/// `notes.delete` tell an agent's own note from the user's.
const AGENT_NOTE_PREFIX: &str = "app-";
const LIST_LIMIT_DEFAULT: usize = 30;
const SEARCH_LIMIT_DEFAULT: usize = 20;
const LIMIT_MAX: usize = 100;
const SLUG_ATTEMPTS: usize = 1000;
const CONFLICT: &str = "Note was updated elsewhere (conflict)";

/// Emitted after every successful write so other windows reload the list.
pub const NOTES_CHANGED_EVENT: &str = "notes:changed";

/// The `notes.*` actions the app answers itself, for any agent turn started
/// in Irgatos — a 24/7 background or habit run included.
pub const AGENT_ACTIONS: [&str; 6] = [
    "notes.list",
    "notes.search",
    "notes.read",
    "notes.write",
    "notes.append",
    "notes.delete",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    pub id: String,
    pub slug: String,
    pub title: String,
    pub body: String,
    pub tags: Vec<String>,
    /// Kept at the top of the list however old the note is.
    #[serde(default)]
    pub pinned: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_cwd: Option<String>,
    /// The slug was generated for a note created without a title and is
    /// replaced once, from the first real title. Notes that predate this
    /// column, or were created with a title, keep their slug permanently.
    pub slug_pending: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteUpsert {
    pub id: String,
    pub title: String,
    pub body: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub source_session_id: Option<String>,
    #[serde(default)]
    pub source_cwd: Option<String>,
    /// Set once the title is done being typed (blur/close), not on debounced
    /// saves, so a half-typed title doesn't become the permanent slug. Only
    /// affects notes whose slug is still pending.
    #[serde(default)]
    pub finalize_slug: bool,
    /// Pin the note. Omitting it leaves an existing note's pin alone.
    #[serde(default)]
    pub pinned: Option<bool>,
    /// The `updatedAt` the editor loaded. A save against a newer note is
    /// refused instead of overwriting what was written in the meantime.
    #[serde(default)]
    pub expected_updated_at: Option<i64>,
    /// Detach the note from its project.
    #[serde(default)]
    pub clear_source_cwd: bool,
}

/// One page of `notes_search`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteSearchPage {
    pub total: usize,
    pub offset: usize,
    pub notes: Vec<Note>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteImageAsset {
    pub name: String,
    pub markdown_path: String,
}

pub fn ensure_notes_table(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS notes (
           id TEXT PRIMARY KEY,
           slug TEXT NOT NULL UNIQUE,
           title TEXT NOT NULL,
           body TEXT NOT NULL DEFAULT '',
           tags_json TEXT NOT NULL DEFAULT '[]',
           source_session_id TEXT,
           source_cwd TEXT,
           slug_pending INTEGER NOT NULL DEFAULT 0,
           pinned INTEGER NOT NULL DEFAULT 0,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS notes_updated_idx
           ON notes (updated_at DESC, id);",
    )?;
    let pinned_present: i64 = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('notes') WHERE name = 'pinned'",
        [],
        |row| row.get(0),
    )?;
    if pinned_present == 0 {
        // Additive, so an older database keeps every note and simply reads
        // them all as unpinned.
        conn.execute(
            "ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    let tags_present: i64 = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('notes') WHERE name = 'tags_json'",
        [],
        |row| row.get(0),
    )?;
    if tags_present == 0 {
        conn.execute(
            "ALTER TABLE notes ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'",
            [],
        )?;
    }
    let pending_present: i64 = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('notes') WHERE name = 'slug_pending'",
        [],
        |row| row.get(0),
    )?;
    if pending_present == 0 {
        // Existing slugs may already be referenced, so every existing row
        // starts established (0) whatever its slug looks like.
        conn.execute(
            "ALTER TABLE notes ADD COLUMN slug_pending INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    let kind_present: i64 = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('notes') WHERE name = 'content_kind'",
        [],
        |row| row.get(0),
    )?;
    if kind_present == 0 {
        conn.execute(
            "ALTER TABLE notes ADD COLUMN content_kind TEXT NOT NULL DEFAULT 'note'",
            [],
        )?;
    }
    let artifact_kind_present: i64 = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('notes') WHERE name = 'artifact_kind'",
        [],
        |row| row.get(0),
    )?;
    if artifact_kind_present == 0 {
        conn.execute("ALTER TABLE notes ADD COLUMN artifact_kind TEXT", [])?;
    }
    Ok(())
}

#[tauri::command(async)]
pub fn notes_list(store: State<'_, SessionStore>) -> Result<Vec<Note>, String> {
    let conn = store.lock_conn()?;
    list_notes(&conn).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn notes_get(store: State<'_, SessionStore>, id: String) -> Result<Option<Note>, String> {
    validate_id(&id, "note")?;
    let conn = store.lock_conn()?;
    get_note(&conn, &id).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn notes_upsert(
    app: AppHandle,
    store: State<'_, SessionStore>,
    note: NoteUpsert,
) -> Result<Note, String> {
    let saved = save_content(store, note, "note", None)?;
    let _ = app.emit(NOTES_CHANGED_EVENT, ());
    Ok(saved)
}

pub(crate) fn save_content(
    store: State<'_, SessionStore>,
    note: NoteUpsert,
    kind: &str,
    artifact_kind: Option<&str>,
) -> Result<Note, String> {
    validate_id(&note.id, kind)?;
    if let Some(session_id) = note.source_session_id.as_deref() {
        if !session_id.is_empty() {
            validate_id(session_id, "session")?;
        }
    }
    if note.body.len() > BODY_MAX {
        return Err("Content is too large".into());
    }
    let conn = store.lock_conn()?;
    upsert_content(&conn, &note, kind, artifact_kind).map_err(save_error)
}

/// Appends Markdown to the end of one note, atomically, and returns it.
pub(crate) fn append_note(
    conn: &Connection,
    id: &str,
    text: &str,
    heading: Option<&str>,
    expected_updated_at: Option<i64>,
) -> Result<Note, String> {
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    let text = text.trim_end();
    let heading = heading
        .map(normalize_heading)
        .filter(|value| !value.is_empty());
    if text.is_empty() && heading.is_none() {
        return Err("Nothing to append".into());
    }
    // One transaction, so a refused or oversized append leaves the body alone.
    let tx = conn.unchecked_transaction().map_err(sql)?;
    let existing = get_note(&tx, id)
        .map_err(sql)?
        .ok_or_else(|| "Note was not found".to_string())?;
    if let Some(expected) = expected_updated_at {
        if existing.updated_at != expected {
            return Err(CONFLICT.into());
        }
    }
    let mut addition = String::new();
    if let Some(heading) = heading {
        addition.push_str("## ");
        addition.push_str(&heading);
        addition.push('\n');
    }
    addition.push_str(text);
    let body = if existing.body.trim().is_empty() {
        addition
    } else {
        format!("{}\n\n{}", existing.body.trim_end(), addition)
    };
    if body.len() > BODY_MAX {
        return Err("Content is too large".into());
    }
    let updated_at = now_millis();
    tx.execute(
        "UPDATE notes SET body = ?1, updated_at = ?2 WHERE id = ?3",
        params![body, updated_at, id],
    )
    .map_err(sql)?;
    tx.commit().map_err(sql)?;
    Ok(Note {
        body,
        updated_at,
        ..existing
    })
}

#[tauri::command(async)]
pub fn notes_append(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
    text: String,
    heading: Option<String>,
    expected_updated_at: Option<i64>,
) -> Result<Note, String> {
    validate_id(&id, "note")?;
    let conn = store.lock_conn()?;
    let note = append_note(&conn, &id, &text, heading.as_deref(), expected_updated_at)?;
    drop(conn);
    let _ = app.emit(NOTES_CHANGED_EVENT, ());
    Ok(note)
}

#[tauri::command(async)]
pub fn notes_search(
    store: State<'_, SessionStore>,
    query: Option<String>,
    tag: Option<String>,
    project: Option<String>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> Result<NoteSearchPage, String> {
    let limit = limit.unwrap_or(SEARCH_LIMIT_DEFAULT).clamp(1, LIMIT_MAX);
    let offset = offset.unwrap_or(0);
    let conn = store.lock_conn()?;
    let (total, notes) = search_notes(
        &conn,
        query.as_deref(),
        tag.as_deref(),
        project.as_deref(),
        limit,
        offset,
    )?;
    Ok(NoteSearchPage {
        total,
        offset,
        notes,
    })
}

#[tauri::command(async)]
pub fn notes_delete(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
) -> Result<(), String> {
    validate_id(&id, "note")?;
    let conn = store.lock_conn()?;
    delete_note(&conn, &id).map_err(sql)?;
    drop(conn);
    // The note deletion is authoritative. A cleanup failure should not leave a
    // successfully deleted note visible in the UI.
    let _ = remove_note_assets(&app, &id);
    let _ = app.emit(NOTES_CHANGED_EVENT, ());
    Ok(())
}

#[tauri::command]
pub async fn notes_save_image(
    app: AppHandle,
    note_id: String,
    source_path: String,
) -> Result<NoteImageAsset, String> {
    tauri::async_runtime::spawn_blocking(move || save_note_image_sync(&app, &note_id, &source_path))
        .await
        .map_err(|e| e.to_string())?
}

/// Saves an image the user pasted (a clipboard screenshot, mostly), which
/// never has a file on disk to copy from.
#[tauri::command]
pub async fn notes_save_image_bytes(
    app: AppHandle,
    note_id: String,
    bytes: Vec<u8>,
    extension: String,
    alt: Option<String>,
) -> Result<NoteImageAsset, String> {
    tauri::async_runtime::spawn_blocking(move || {
        save_note_image_bytes_sync(&app, &note_id, &bytes, &extension, alt.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command(async)]
pub fn notes_image_path(app: AppHandle, asset: String) -> Result<String, String> {
    let relative = validate_note_asset_path(&asset)?;
    let path = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join(relative);
    if !path.is_file() {
        return Err("Note image was not found".into());
    }
    Ok(path.to_string_lossy().into_owned())
}
