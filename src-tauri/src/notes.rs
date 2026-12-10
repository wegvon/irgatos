use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::fs::expand_home;
use crate::session_store::{now_millis, validate_id, SessionStore};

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

fn note_assets_dir<R: tauri::Runtime>(
    app: &AppHandle<R>,
    note_id: &str,
) -> Result<PathBuf, String> {
    validate_id(note_id, "note")?;
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join(NOTE_ASSET_DIR)
        .join(note_id))
}

/// The image belongs to a note, so refuse before creating its folder: a note
/// deleted while the copy was queued would otherwise leave assets behind.
fn ensure_note_exists<R: tauri::Runtime>(app: &AppHandle<R>, note_id: &str) -> Result<(), String> {
    let store = note_store(app)?;
    let conn = store.lock_conn()?;
    require_note(&conn, note_id)
}

fn require_note(conn: &Connection, note_id: &str) -> Result<(), String> {
    match get_note(conn, note_id) {
        Ok(Some(_)) => Ok(()),
        Ok(None) => Err("Note was not found".into()),
        Err(error) => Err(error.to_string()),
    }
}

fn save_note_image_sync(
    app: &AppHandle,
    note_id: &str,
    source_path: &str,
) -> Result<NoteImageAsset, String> {
    let source = expand_home(source_path);
    let meta = std::fs::metadata(&source).map_err(|e| format!("{}: {e}", source.display()))?;
    if !meta.is_file() {
        return Err("Not a file".into());
    }
    if meta.len() > IMAGE_MAX_BYTES {
        return Err(image_size_error());
    }

    let (display_name, safe_name) = note_image_names(&source)?;
    ensure_note_exists(app, note_id)?;
    let dir = note_assets_dir(app, note_id)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let stored_name = format!("{stamp}-{safe_name}");
    let destination = dir.join(&stored_name);
    std::fs::copy(&source, &destination).map_err(|e| format!("{}: {e}", destination.display()))?;

    Ok(NoteImageAsset {
        name: display_name,
        markdown_path: format!("/{NOTE_ASSET_DIR}/{note_id}/{stored_name}"),
    })
}

fn save_note_image_bytes_sync(
    app: &AppHandle,
    note_id: &str,
    bytes: &[u8],
    extension: &str,
    alt: Option<&str>,
) -> Result<NoteImageAsset, String> {
    validate_id(note_id, "note")?;
    let extension = validate_image_extension(extension)?;
    if bytes.len() as u64 > IMAGE_MAX_BYTES {
        return Err(image_size_error());
    }
    ensure_note_exists(app, note_id)?;
    let dir = note_assets_dir(app, note_id)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let stored_name = write_pasted_image(&dir, &extension, bytes, stamp)?;

    Ok(NoteImageAsset {
        name: pasted_image_name(alt),
        markdown_path: format!("/{NOTE_ASSET_DIR}/{note_id}/{stored_name}"),
    })
}

fn image_size_error() -> String {
    format!(
        "Image is too large (maximum {} MB).",
        IMAGE_MAX_BYTES / 1024 / 1024
    )
}

fn validate_image_extension(extension: &str) -> Result<String, String> {
    let extension = extension
        .trim()
        .trim_start_matches('.')
        .to_ascii_lowercase();
    if !IMAGE_EXTENSIONS.contains(&extension.as_str()) {
        return Err(IMAGE_HINT.into());
    }
    Ok(extension)
}

/// Writes pasted bytes as `<stamp>-pasted.<ext>` and returns the stored name.
fn write_pasted_image(
    dir: &Path,
    extension: &str,
    bytes: &[u8],
    stamp: u128,
) -> Result<String, String> {
    let extension = validate_image_extension(extension)?;
    if bytes.is_empty() {
        return Err("The pasted image is empty.".into());
    }
    if bytes.len() as u64 > IMAGE_MAX_BYTES {
        return Err(image_size_error());
    }
    let stored_name = format!("{stamp}-pasted.{extension}");
    let destination = dir.join(&stored_name);
    crate::state_file::write_atomic(&destination, bytes)?;
    Ok(stored_name)
}

/// The alt text an agent or the editor sees for a pasted image.
fn pasted_image_name(alt: Option<&str>) -> String {
    alt.map(|alt| alt.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|alt| !alt.is_empty())
        .map(|alt| alt.chars().take(TITLE_MAX).collect::<String>())
        .unwrap_or_else(|| "Pasted image".into())
}

fn note_image_names(source: &Path) -> Result<(String, String), String> {
    let extension = source
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("");
    let extension = validate_image_extension(extension)?;
    let display_name = source
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("image")
        .to_string();
    let stem = source
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("image");
    let mut safe_stem: String = stem
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch
            } else {
                '-'
            }
        })
        .take(80)
        .collect();
    safe_stem = safe_stem.trim_matches('-').to_string();
    if safe_stem.is_empty() {
        safe_stem = "image".into();
    }
    Ok((display_name, format!("{safe_stem}.{extension}")))
}

/// Every `/note-assets/<note>/<file>` reference in a Markdown body, in order
/// and without repeats. Anything that is not exactly that shape — a `..`, an
/// absolute path, another folder — is left out.
fn asset_references(body: &str) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    let mut rest = body;
    while let Some(index) = rest.find(NOTE_ASSET_PREFIX) {
        rest = &rest[index..];
        let end = rest
            .char_indices()
            .find(|(_, ch)| is_asset_delimiter(*ch))
            .map(|(at, _)| at)
            .unwrap_or(rest.len());
        let candidate = &rest[..end];
        if validate_note_asset_path(candidate).is_ok()
            && !found.iter().any(|seen| seen == candidate)
        {
            found.push(candidate.to_string());
        }
        rest = &rest[end..];
    }
    found
}

fn is_asset_delimiter(ch: char) -> bool {
    ch.is_whitespace() || matches!(ch, ')' | ']' | '>' | '"' | '\'' | '<' | '(' | '[' | '`')
}

/// Absolute paths of the images a note body refers to and that are on disk.
fn resolve_asset_paths(base: &Path, body: &str) -> Vec<String> {
    asset_references(body)
        .into_iter()
        .filter_map(|reference| {
            let relative = validate_note_asset_path(&reference).ok()?;
            let path = base.join(relative);
            path.is_file().then(|| path.to_string_lossy().into_owned())
        })
        .collect()
}

/// The images a note shows, so an Irgat can open what the user dropped in.
fn resolve_note_asset_paths<R: tauri::Runtime>(app: &AppHandle<R>, body: &str) -> Vec<String> {
    let Ok(base) = app.path().app_data_dir() else {
        return Vec::new();
    };
    resolve_asset_paths(&base, body)
}

fn validate_note_asset_path(asset: &str) -> Result<PathBuf, String> {
    let relative = asset
        .strip_prefix('/')
        .ok_or_else(|| "Invalid note image path".to_string())?;
    let path = Path::new(relative);
    let parts = path
        .components()
        .map(|part| match part {
            Component::Normal(value) => value.to_str().map(str::to_string),
            _ => None,
        })
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| "Invalid note image path".to_string())?;
    if parts.len() != 3 || parts[0] != NOTE_ASSET_DIR {
        return Err("Invalid note image path".into());
    }
    validate_id(&parts[1], "note")?;
    if parts[2].is_empty()
        || !parts[2]
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return Err("Invalid note image path".into());
    }
    Ok(path.to_path_buf())
}

fn remove_note_assets<R: tauri::Runtime>(app: &AppHandle<R>, note_id: &str) -> Result<(), String> {
    let dir = note_assets_dir(app, note_id)?;
    match std::fs::remove_dir_all(dir) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

fn list_notes(conn: &Connection) -> rusqlite::Result<Vec<Note>> {
    list_content(conn, "note")
}

fn list_content(conn: &Connection, kind: &str) -> rusqlite::Result<Vec<Note>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {NOTE_COLUMNS}
         FROM notes
         WHERE content_kind = ?1
         ORDER BY pinned DESC, updated_at DESC, id ASC"
    ))?;
    let rows = stmt.query_map(params![kind], read_note)?;
    rows.collect()
}

fn get_note(conn: &Connection, id: &str) -> rusqlite::Result<Option<Note>> {
    get_content(conn, id, "note")
}

fn get_content(conn: &Connection, id: &str, kind: &str) -> rusqlite::Result<Option<Note>> {
    conn.query_row(
        &format!("SELECT {NOTE_COLUMNS} FROM notes WHERE id = ?1 AND content_kind = ?2"),
        params![id, kind],
        read_note,
    )
    .optional()
}

/// A note by its `@note/<slug>` reference, so an Irgat can read what a chat
/// mentioned without looking the ID up first.
fn get_note_by_slug(conn: &Connection, slug: &str) -> rusqlite::Result<Option<Note>> {
    conn.query_row(
        &format!("SELECT {NOTE_COLUMNS} FROM notes WHERE slug = ?1 AND content_kind = 'note'"),
        params![slug],
        read_note,
    )
    .optional()
}

/// Finds notes by any of their text, with the tag and project filters the
/// agent's `notes.list` / `notes.search` take. Returns the number matching in
/// all, then the requested page, pinned notes first.
pub(crate) fn search_notes(
    conn: &Connection,
    query: Option<&str>,
    tag: Option<&str>,
    project: Option<&str>,
    limit: usize,
    offset: usize,
) -> Result<(usize, Vec<Note>), String> {
    let needle = query
        .map(fold_search)
        .map(|query| query.trim().to_string())
        .filter(|query| !query.is_empty());
    let tag = tag.map(normalize_tag_filter).filter(|tag| !tag.is_empty());
    let project = project.map(str::trim).filter(|project| !project.is_empty());
    let notes = list_notes(conn).map_err(sql)?;
    let matched: Vec<Note> = notes
        .into_iter()
        .filter(|note| {
            tag.as_ref()
                .is_none_or(|tag| note.tags.iter().any(|held| &fold_search(held) == tag))
                && project
                    .is_none_or(|project| project_matches(note.source_cwd.as_deref(), project))
                && needle
                    .as_ref()
                    .is_none_or(|needle| note_matches_text(note, needle))
        })
        .collect();
    let total = matched.len();
    let page = matched.into_iter().skip(offset).take(limit).collect();
    Ok((total, page))
}

fn note_matches_text(note: &Note, needle: &str) -> bool {
    fold_search(&note.title).contains(needle)
        || fold_search(&note.body).contains(needle)
        || fold_search(&note.tags.join(" ")).contains(needle)
}

/// Lowercase text that folds the Turkish letters (`İ`, `I` and `ı` all read
/// `i`, `ş` reads `s`) and the common Latin accents, so a search typed without
/// them still finds the note.
fn fold_search(text: &str) -> String {
    let mut folded = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            'İ' | 'I' | 'ı' => folded.push('i'),
            _ => match transliterate(ch) {
                Some(mapped) => folded.push(mapped),
                None => folded.extend(ch.to_lowercase()),
            },
        }
    }
    folded
}

/// The tag a filter names, in the shape `normalize_tags` stores.
fn normalize_tag_filter(tag: &str) -> String {
    let tag = tag
        .trim()
        .trim_start_matches('#')
        .split_whitespace()
        .collect::<Vec<_>>()
        .join("-");
    fold_search(&tag)
}

/// A note belongs to a project when its folder is that exact path, sits inside
/// it, or carries its folder name the way Irgatos labels a project.
fn project_matches(source_cwd: Option<&str>, project: &str) -> bool {
    let Some(cwd) = source_cwd.map(str::trim).filter(|cwd| !cwd.is_empty()) else {
        return false;
    };
    let project = project.trim().trim_end_matches('/').to_lowercase();
    if project.is_empty() {
        return true;
    }
    let cwd = cwd.trim_end_matches('/');
    let folded_cwd = cwd.to_lowercase();
    if folded_cwd == project || folded_cwd.starts_with(&format!("{project}/")) {
        return true;
    }
    if !project.contains('/') {
        return Path::new(cwd).components().any(|component| {
            component
                .as_os_str()
                .to_str()
                .is_some_and(|name| name.to_lowercase() == project)
        });
    }
    false
}

#[cfg(test)]
fn upsert_note(conn: &Connection, note: &NoteUpsert) -> rusqlite::Result<Note> {
    upsert_content(conn, note, "note", None)
}

pub(crate) fn upsert_content(
    conn: &Connection,
    note: &NoteUpsert,
    kind: &str,
    artifact_kind: Option<&str>,
) -> rusqlite::Result<Note> {
    let existing_kind: Option<(String, Option<String>)> = conn
        .query_row(
            "SELECT content_kind, artifact_kind FROM notes WHERE id = ?1",
            params![note.id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    if existing_kind
        .as_ref()
        .is_some_and(|(category, subtype)| category != kind || subtype.as_deref() != artifact_kind)
    {
        return Err(rusqlite::Error::InvalidParameterName(
            "Content belongs to a different kind".into(),
        ));
    }
    let title = normalize_title(&note.title);
    let body = note.body.replace("\r\n", "\n").replace('\r', "\n");
    let tags = normalize_tags(&note.tags);
    let tags_json = serde_json::to_string(&tags)
        .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?;
    let source_session_id = note
        .source_session_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let source_cwd = note
        .source_cwd
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let now = now_millis();

    if let Some(existing) = get_content(conn, &note.id, kind)? {
        // A save that started from an older copy is refused rather than
        // overwriting what the user or another agent wrote since.
        if let Some(expected) = note.expected_updated_at {
            if existing.updated_at != expected {
                return Err(rusqlite::Error::InvalidParameterName(CONFLICT.into()));
            }
        }
        let pinned = note.pinned.unwrap_or(existing.pinned);
        let project_cwd = if note.clear_source_cwd {
            None
        } else {
            source_cwd
                .map(str::to_string)
                .or_else(|| existing.source_cwd.clone())
        };
        // Project changes keep the note in its current position in the list.
        let updated_at =
            if title == existing.title && body == existing.body && tags == existing.tags {
                existing.updated_at
            } else {
                now
            };
        // A pending slug is replaced once, by the first finalizing save with
        // a real title; every other slug stays put so @note/ references keep
        // working. Nothing here sets pending back on.
        let (slug, slug_pending) =
            if note.finalize_slug && existing.slug_pending && !is_placeholder_title(&title) {
                (unique_slug(conn, &title)?, false)
            } else {
                (existing.slug, existing.slug_pending)
            };
        conn.execute(
            "UPDATE notes
             SET title = ?1, body = ?2, tags_json = ?3, updated_at = ?4,
                 source_cwd = ?6, slug = ?7, slug_pending = ?8, pinned = ?9
             WHERE id = ?5",
            params![
                title,
                body,
                tags_json,
                updated_at,
                note.id,
                project_cwd,
                slug,
                slug_pending,
                pinned
            ],
        )?;
        Ok(Note {
            id: note.id.clone(),
            slug,
            title,
            body,
            tags,
            pinned,
            source_session_id: existing.source_session_id,
            source_cwd: project_cwd,
            slug_pending,
            created_at: existing.created_at,
            updated_at,
        })
    } else {
        // Decided before normalization: a blank title gets a generated slug,
        // while an explicit "Untitled" or "Untitled 2" owns the slug it gets.
        let pinned = note.pinned.unwrap_or(false);
        let slug_pending = note.title.trim().is_empty();
        let slug = unique_slug(conn, &title)?;
        conn.execute(
            "INSERT INTO notes (
               id, slug, title, body, source_session_id, source_cwd, tags_json,
               created_at, updated_at, slug_pending, content_kind, artifact_kind, pinned
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            params![
                note.id,
                slug,
                title,
                body,
                source_session_id,
                source_cwd,
                tags_json,
                now,
                now,
                slug_pending,
                kind,
                artifact_kind,
                pinned
            ],
        )?;
        Ok(Note {
            id: note.id.clone(),
            slug,
            title,
            body,
            tags,
            pinned,
            source_session_id: source_session_id.map(str::to_string),
            source_cwd: source_cwd.map(str::to_string),
            slug_pending,
            created_at: now,
            updated_at: now,
        })
    }
}

fn delete_note(conn: &Connection, id: &str) -> rusqlite::Result<()> {
    conn.execute(
        "DELETE FROM notes WHERE id = ?1 AND content_kind = 'note'",
        params![id],
    )?;
    Ok(())
}

/// The message a caller sees for a failed content save. A stale editor's
/// conflict reads as one plain sentence instead of a SQL prefix.
fn save_error(error: rusqlite::Error) -> String {
    match &error {
        rusqlite::Error::InvalidParameterName(reason) if reason == CONFLICT => CONFLICT.to_string(),
        _ => error.to_string(),
    }
}

fn sql(error: rusqlite::Error) -> String {
    error.to_string()
}

fn read_note(row: &rusqlite::Row<'_>) -> rusqlite::Result<Note> {
    let tags_json: String = row.get(6)?;
    let tags = serde_json::from_str::<Vec<String>>(&tags_json).unwrap_or_default();
    let pinned: i64 = row.get(10)?;
    Ok(Note {
        id: row.get(0)?,
        slug: row.get(1)?,
        title: row.get(2)?,
        body: row.get(3)?,
        tags,
        pinned: pinned != 0,
        source_session_id: row.get(4)?,
        source_cwd: row.get(5)?,
        created_at: row.get(7)?,
        updated_at: row.get(8)?,
        slug_pending: row.get(9)?,
    })
}

fn normalize_tags(tags: &[String]) -> Vec<String> {
    let mut normalized = Vec::new();
    for input in tags {
        let tag = input
            .trim()
            .trim_start_matches('#')
            .split_whitespace()
            .collect::<Vec<_>>()
            .join("-")
            .to_lowercase();
        let tag: String = tag.chars().take(TAG_MAX).collect();
        let tag = tag.trim_end_matches('-').to_string();
        if tag.is_empty() || normalized.contains(&tag) {
            continue;
        }
        normalized.push(tag);
        if normalized.len() == TAGS_MAX {
            break;
        }
    }
    normalized
}

fn normalize_title(title: &str) -> String {
    let trimmed = title.trim();
    let sliced: String = trimmed.chars().take(TITLE_MAX).collect();
    let sliced = sliced.trim().to_string();
    if sliced.is_empty() {
        "Untitled".into()
    } else {
        sliced
    }
}

/// Lowercase ASCII words of `title` joined by single hyphens, untruncated.
/// One character's plain ASCII stand-in, for slugs and for searching without
/// the Turkish or accented letters a title was typed with.
fn transliterate(ch: char) -> Option<char> {
    Some(match ch {
        'ş' | 'Ş' => 's',
        'ğ' | 'Ğ' => 'g',
        'ı' | 'İ' => 'i',
        'ç' | 'Ç' => 'c',
        'ö' | 'Ö' => 'o',
        'ü' | 'Ü' => 'u',
        'â' | 'Â' | 'á' | 'Á' | 'à' | 'À' | 'ä' | 'Ä' | 'å' | 'Å' | 'ã' | 'Ã' => 'a',
        'é' | 'É' | 'è' | 'È' | 'ê' | 'Ê' | 'ë' | 'Ë' => 'e',
        'í' | 'Í' | 'ì' | 'Ì' | 'î' | 'Î' | 'ï' | 'Ï' => 'i',
        'ó' | 'Ó' | 'ò' | 'Ò' | 'ô' | 'Ô' | 'õ' | 'Õ' => 'o',
        'ú' | 'Ú' | 'ù' | 'Ù' | 'û' | 'Û' => 'u',
        'ñ' | 'Ñ' => 'n',
        'ý' | 'Ý' | 'ÿ' | 'Ÿ' => 'y',
        _ => return None,
    })
}

/// Lowercase ASCII words of `title` joined by single hyphens, untruncated.
fn slug_words(title: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for ch in title.chars() {
        let c = transliterate(ch).unwrap_or_else(|| ch.to_ascii_lowercase());
        if c.is_ascii_alphanumeric() {
            out.push(c);
            dash = false;
        } else if !out.is_empty() && !dash {
            out.push('-');
            dash = true;
        }
    }
    out.trim_end_matches('-').to_string()
}

fn slugify(title: &str) -> String {
    let words = slug_words(title);
    let slug = words[..words.len().min(48)].trim_end_matches('-');
    if slug.is_empty() {
        "note".into()
    } else {
        slug.into()
    }
}

/// "Untitled" and "Untitled 2" read like generated slugs, so finalizing a
/// pending note under such a title would just trade one placeholder for
/// another; the note stays pending until it gets a real title. Checks the
/// whole title so text past the slug length cutoff still counts.
fn is_placeholder_title(title: &str) -> bool {
    let words = slug_words(title);
    match words.strip_prefix("untitled") {
        Some("") => true,
        Some(rest) => rest
            .strip_prefix('-')
            .is_some_and(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit())),
        None => false,
    }
}

fn unique_slug(conn: &Connection, title: &str) -> rusqlite::Result<String> {
    available_slug(conn, &slugify(title), SLUG_ATTEMPTS)
}

/// The first free slug for `base`, counting from `base-2` up to `attempts`
/// candidates. Past that the timestamp names it, and that one is checked too:
/// two inserts in the same millisecond take a counter instead of colliding on
/// the UNIQUE index.
fn available_slug(conn: &Connection, base: &str, attempts: usize) -> rusqlite::Result<String> {
    for index in 0..attempts {
        let candidate = if index == 0 {
            base.to_string()
        } else {
            format!("{base}-{}", index + 1)
        };
        if !slug_taken(conn, &candidate)? {
            return Ok(candidate);
        }
    }
    let stamp = now_millis();
    let mut suffix = 0u32;
    loop {
        let candidate = if suffix == 0 {
            format!("{base}-{stamp}")
        } else {
            format!("{base}-{stamp}-{suffix}")
        };
        if !slug_taken(conn, &candidate)? {
            return Ok(candidate);
        }
        suffix = suffix.saturating_add(1);
    }
}

fn slug_taken(conn: &Connection, slug: &str) -> rusqlite::Result<bool> {
    let taken: i64 = conn.query_row(
        "SELECT COUNT(*) FROM notes WHERE slug = ?1",
        params![slug],
        |row| row.get(0),
    )?;
    Ok(taken != 0)
}

fn normalize_heading(heading: &str) -> String {
    let first = heading.lines().next().unwrap_or_default();
    let trimmed = first.trim().trim_start_matches('#').trim();
    let sliced: String = trimmed.chars().take(HEADING_MAX).collect();
    sliced.trim().to_string()
}

fn is_heading_line(line: &str) -> bool {
    let trimmed = line.trim_start();
    let indent = line.len() - trimmed.len();
    if indent > 3 {
        return false;
    }
    let hashes = trimmed.chars().take_while(|ch| *ch == '#').count();
    (1..=6).contains(&hashes) && trimmed.chars().nth(hashes) == Some(' ')
}

/// Markdown reduced to the words it shows: images dropped, links kept by their
/// label, emphasis and code markers removed.
fn unwrap_markdown(text: &str) -> String {
    let mut out = String::new();
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '*' | '_' | '`' => continue,
            '!' if chars.peek() == Some(&'[') => {
                chars.next();
                let mut alt = String::new();
                for inner in chars.by_ref() {
                    if inner == ']' {
                        break;
                    }
                    alt.push(inner);
                }
                if chars.peek() == Some(&'(') {
                    skip_parens(&mut chars);
                }
                out.push_str(&alt);
            }
            '[' => {
                let mut label = String::new();
                for inner in chars.by_ref() {
                    if inner == ']' {
                        break;
                    }
                    label.push(inner);
                }
                if chars.peek() == Some(&'(') {
                    skip_parens(&mut chars);
                }
                out.push_str(&label);
            }
            _ => out.push(ch),
        }
    }
    out.trim().to_string()
}

fn skip_parens(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) {
    let mut depth = 0usize;
    for ch in chars.by_ref() {
        match ch {
            '(' => depth += 1,
            ')' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return;
                }
            }
            _ => {}
        }
    }
}

/// The line a note is named after when an agent writes one without a title:
/// its first heading, else its first line of prose.
fn note_title_from_body(body: &str) -> String {
    let heading = body.lines().find_map(|line| {
        let trimmed = line.trim_start();
        let hashes = trimmed.chars().take_while(|ch| *ch == '#').count();
        (1..=6)
            .contains(&hashes)
            .then(|| unwrap_markdown(&trimmed[hashes..]))
            .filter(|title| !title.is_empty())
    });
    if let Some(title) = heading {
        return title.chars().take(TITLE_MAX).collect();
    }
    let mut in_fence = false;
    for line in body.lines() {
        if line.trim_start().starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed == "---" {
            continue;
        }
        let title = unwrap_markdown(trimmed);
        if !title.is_empty() {
            return title.chars().take(TITLE_MAX).collect();
        }
    }
    "Untitled".into()
}

/// The two or three lines a list row shows, with headings and code left out.
fn note_preview(body: &str, title: &str) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut in_fence = false;
    for line in body.lines() {
        if line.trim_start().starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence || is_heading_line(line) {
            continue;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed == "---" {
            continue;
        }
        let text = unwrap_markdown(trimmed.trim_start_matches(['-', '*', '+']).trim_start());
        if text.is_empty() || text == title {
            continue;
        }
        parts.push(text);
        if parts.join(" ").chars().count() >= PREVIEW_MAX {
            break;
        }
    }
    let preview = parts.join(" ");
    if preview.chars().count() <= PREVIEW_MAX {
        return preview;
    }
    let clipped: String = preview.chars().take(PREVIEW_MAX - 1).collect();
    format!("{}…", clipped.trim_end())
}

/// The short shape both `notes.list` and `notes.search` return.
fn note_summary(note: &Note) -> Value {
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

fn note_store<R: tauri::Runtime>(app: &AppHandle<R>) -> Result<State<'_, SessionStore>, String> {
    app.try_state::<SessionStore>()
        .ok_or_else(|| "The notes database is not open".to_string())
}

/// The project an agent's note belongs to: the one it named, or the project
/// this chat is working in.
fn resolve_agent_project(cwd: &str, project: Option<&str>) -> Result<Option<String>, String> {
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
fn agent_note_id(session_id: &str, request_id: &str) -> String {
    format!("{AGENT_NOTE_PREFIX}{session_id}-{request_id}")
}

const LIST_USAGE: &str = "notes.list takes {\"limit\":30,\"offset\":0,\"project\":\"<path or name>\",\"tag\":\"idea\",\"query\":\"word\"}";
const SEARCH_USAGE: &str = "notes.search takes {\"query\":\"words\",\"project\":\"<path or name>\",\"tag\":\"idea\",\"limit\":20,\"offset\":0}";
const READ_USAGE: &str = "notes.read takes {\"id\":\"...\"} or {\"slug\":\"...\"}";
const WRITE_USAGE: &str = "notes.write takes {\"id\":\"...\",\"title\":\"Plan\",\"body\":\"Markdown\",\"tags\":[\"work\"],\"project\":\"<path or name>\",\"pinned\":true,\"expectedUpdatedAt\":1730000000000}";
const APPEND_USAGE: &str = "notes.append takes {\"id\":\"...\",\"text\":\"...\",\"heading\":\"Section\",\"expectedUpdatedAt\":1730000000000}";
const DELETE_USAGE: &str = "notes.delete takes {\"id\":\"...\"}";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListInput {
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
struct SearchInput {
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
struct ReadInput {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    slug: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WriteInput {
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
struct AppendInput {
    id: String,
    text: String,
    #[serde(default)]
    heading: Option<String>,
    #[serde(default)]
    expected_updated_at: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeleteInput {
    id: String,
}

/// Notes a scoped Irgat's list or search reads before leaving out the ones
/// it may not see.
const SCOPED_SCAN_MAX: usize = 5_000;

use crate::irgat_scope::SessionIrgatScope;

fn parse_agent_input<T: serde::de::DeserializeOwned>(
    input: &Value,
    usage: &str,
) -> Result<T, String> {
    if !input.is_object() {
        return Err(usage.into());
    }
    serde_json::from_value(input.clone()).map_err(|error| format!("{usage}: {error}"))
}

fn agent_limit(value: Option<u64>, default: usize) -> Result<usize, String> {
    let Some(value) = value else {
        return Ok(default);
    };
    let limit = usize::try_from(value).unwrap_or(usize::MAX);
    if !(1..=LIMIT_MAX).contains(&limit) {
        return Err(format!("limit must be an integer from 1 to {LIMIT_MAX}"));
    }
    Ok(limit)
}

fn agent_offset(value: Option<u64>) -> Result<usize, String> {
    match value {
        None => Ok(0),
        Some(value) => {
            usize::try_from(value).map_err(|_| "offset must be a non-negative integer".to_string())
        }
    }
}

fn agent_page(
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
fn owned_by_irgat<R: tauri::Runtime>(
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
fn note_visible<R: tauri::Runtime>(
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
fn scoped_dispatch<R: tauri::Runtime>(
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

fn notes_dispatch<R: tauri::Runtime>(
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
fn note_slug(slug: &str) -> Result<String, String> {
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

fn sql_json(error: serde_json::Error) -> String {
    error.to_string()
}

fn write_action<R: tauri::Runtime>(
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_store::SessionStore;

    /// A save that only names an id, title and body; each test adds what it
    /// changes.
    fn note_input(id: &str, title: &str, body: &str) -> NoteUpsert {
        NoteUpsert {
            id: id.into(),
            title: title.into(),
            body: body.into(),
            tags: Vec::new(),
            source_session_id: None,
            source_cwd: None,
            finalize_slug: false,
            pinned: None,
            expected_updated_at: None,
            clear_source_cwd: false,
        }
    }

    fn upsert(store: &SessionStore, id: &str, title: &str, body: &str) -> Note {
        let conn = store.lock_conn().unwrap();
        upsert_note(
            &conn,
            &NoteUpsert {
                finalize_slug: true,
                ..note_input(id, title, body)
            },
        )
        .unwrap()
    }

    #[test]
    fn migrate_creates_notes_table() {
        let store = SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        let table: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'notes'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(table, 1);
        let version: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM schema_migrations WHERE version = 13",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(version, 1);
    }

    #[test]
    fn artifacts_stay_out_of_notes_and_cannot_be_reclassified() {
        let store = SessionStore::open_in_memory().unwrap();
        upsert(&store, "note-1", "Personal note", "Keep this in Notes");
        let conn = store.lock_conn().unwrap();
        let input = NoteUpsert {
            title: "PR report".into(),
            body: "# Report\n\nDetailed review".into(),
            source_session_id: Some("irgat-1".into()),
            ..note_input("doc-1", "", "")
        };
        upsert_content(&conn, &input, "artifact", Some("document")).unwrap();
        assert_eq!(list_notes(&conn).unwrap().len(), 1);
        assert_eq!(list_notes(&conn).unwrap()[0].id, "note-1");
        assert!(get_note(&conn, "doc-1").unwrap().is_none());
        assert!(get_content(&conn, "note-1", "artifact").unwrap().is_none());
        assert_eq!(list_content(&conn, "artifact").unwrap()[0].id, "doc-1");
        assert!(upsert_content(&conn, &input, "artifact", Some("code")).is_err());
        assert!(upsert_note(&conn, &input).is_err());
        assert!(upsert_content(
            &conn,
            &NoteUpsert {
                id: "note-1".into(),
                ..input.clone()
            },
            "artifact",
            Some("document"),
        )
        .is_err());
        delete_note(&conn, "doc-1").unwrap();
        assert!(get_content(&conn, "doc-1", "artifact").unwrap().is_some());
        upsert_content(
            &conn,
            &NoteUpsert {
                body: "Revised report".into(),
                ..input
            },
            "artifact",
            Some("document"),
        )
        .unwrap();
        assert_eq!(
            get_content(&conn, "doc-1", "artifact")
                .unwrap()
                .unwrap()
                .body,
            "Revised report"
        );
    }

    #[test]
    fn content_kind_migration_keeps_existing_rows_as_notes() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE notes (
               id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
               body TEXT NOT NULL DEFAULT '', source_session_id TEXT, source_cwd TEXT,
               created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
             );
             INSERT INTO notes VALUES ('old', 'personal', 'Personal', 'Kept', NULL, NULL, 1, 2);",
        )
        .unwrap();
        ensure_notes_table(&conn).unwrap();
        ensure_notes_table(&conn).unwrap();
        assert_eq!(list_notes(&conn).unwrap()[0].body, "Kept");
        assert!(list_content(&conn, "artifact").unwrap().is_empty());
    }

    #[test]
    fn ensure_table_adds_tags_to_an_existing_notes_database() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE notes (
               id TEXT PRIMARY KEY,
               slug TEXT NOT NULL UNIQUE,
               title TEXT NOT NULL,
               body TEXT NOT NULL DEFAULT '',
               source_session_id TEXT,
               source_cwd TEXT,
               created_at INTEGER NOT NULL,
               updated_at INTEGER NOT NULL
             );
             INSERT INTO notes (id, slug, title, body, source_cwd, created_at, updated_at)
               VALUES ('old', 'untitled', 'Untitled', 'kept', '/repo', 1, 2);",
        )
        .unwrap();

        ensure_notes_table(&conn).unwrap();
        ensure_notes_table(&conn).unwrap();

        let tags_column: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('notes') WHERE name = 'tags_json'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(tags_column, 1);
        let note = get_note(&conn, "old").unwrap().unwrap();
        assert_eq!(note.slug, "untitled");
        assert_eq!(note.title, "Untitled");
        assert_eq!(note.body, "kept");
        assert_eq!(note.source_cwd.as_deref(), Some("/repo"));
        assert!(note.tags.is_empty());
        assert!(!note.slug_pending);
        assert_eq!((note.created_at, note.updated_at), (1, 2));
    }

    #[test]
    fn insert_update_and_list_newest_first() {
        let store = SessionStore::open_in_memory().unwrap();
        let first = upsert(&store, "n1", "Alpha", "one");
        std::thread::sleep(std::time::Duration::from_millis(5));
        let second = upsert(&store, "n2", "Beta", "two");
        assert_eq!(first.slug, "alpha");
        assert_eq!(second.slug, "beta");

        let conn = store.lock_conn().unwrap();
        let listed = list_notes(&conn).unwrap();
        assert_eq!(
            listed
                .iter()
                .map(|note| note.id.as_str())
                .collect::<Vec<_>>(),
            vec!["n2", "n1"]
        );

        std::thread::sleep(std::time::Duration::from_millis(5));
        let updated = upsert_note(
            &conn,
            &NoteUpsert {
                title: "Alpha renamed".into(),
                body: "changed".into(),
                tags: vec!["Ideas".into(), "project docs".into(), "ideas".into()],
                source_session_id: Some("sess-1".into()),
                source_cwd: Some("/tmp/a".into()),
                ..note_input("n1", "", "")
            },
        )
        .unwrap();
        assert_eq!(updated.slug, "alpha");
        assert_eq!(updated.title, "Alpha renamed");
        assert_eq!(updated.body, "changed");
        assert_eq!(updated.tags, vec!["ideas", "project-docs"]);
        assert_eq!(updated.created_at, first.created_at);
        assert!(updated.updated_at > first.updated_at);
        // Keep the source session when changing the note's project.
        assert_eq!(updated.source_session_id, None);
        assert_eq!(updated.source_cwd.as_deref(), Some("/tmp/a"));
        assert_eq!(
            get_note(&conn, "n1")
                .unwrap()
                .unwrap()
                .source_cwd
                .as_deref(),
            Some("/tmp/a")
        );

        drop(conn);
        let edited = upsert(&store, "n1", "Alpha renamed", "another edit");
        assert_eq!(edited.source_cwd.as_deref(), Some("/tmp/a"));
    }

    #[test]
    fn changing_only_project_preserves_note_order() {
        let store = SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        let mut input = NoteUpsert {
            title: "Plan".into(),
            body: "Keep this text.".into(),
            tags: vec!["ideas".into()],
            source_session_id: Some("original-session".into()),
            source_cwd: Some("/work/Edefyn".into()),
            ..note_input("older", "", "")
        };
        let original = upsert_note(&conn, &input).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        upsert_note(
            &conn,
            &NoteUpsert {
                title: "Newer note".into(),
                body: "Another note.".into(),
                finalize_slug: true,
                ..note_input("newer", "", "")
            },
        )
        .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));

        input.source_cwd = Some("/work/portognjeeen".into());
        let moved = upsert_note(&conn, &input).unwrap();
        assert_eq!(moved.updated_at, original.updated_at);
        assert_eq!(moved.source_cwd.as_deref(), Some("/work/portognjeeen"));
        assert_eq!(moved.source_session_id, original.source_session_id);
        assert_eq!(moved.slug, original.slug);
        assert_eq!(moved.created_at, original.created_at);

        let listed = list_notes(&conn).unwrap();
        assert_eq!(listed[0].id, "newer");
        assert_eq!(listed[1].id, "older");
        assert_eq!(listed[1].updated_at, original.updated_at);
        assert_eq!(listed[1].source_cwd, moved.source_cwd);

        input.title = "Updated plan".into();
        input.source_cwd = Some("/work/Edefyn".into());
        let edited = upsert_note(&conn, &input).unwrap();
        assert!(edited.updated_at > original.updated_at);
        assert_eq!(list_notes(&conn).unwrap()[0].id, "older");
    }

    #[test]
    fn slug_collisions_get_a_numeric_suffix() {
        let store = SessionStore::open_in_memory().unwrap();
        let first = upsert(&store, "n1", "Auth approach", "a");
        let second = upsert(&store, "n2", "Auth approach", "b");
        assert_eq!(first.slug, "auth-approach");
        assert_eq!(second.slug, "auth-approach-2");
    }

    fn save(store: &SessionStore, id: &str, title: &str, finalize_slug: bool) -> Note {
        let conn = store.lock_conn().unwrap();
        upsert_note(
            &conn,
            &NoteUpsert {
                title: title.into(),
                finalize_slug,
                ..note_input(id, "", "")
            },
        )
        .unwrap()
    }

    #[test]
    fn only_a_blank_title_creates_a_pending_slug() {
        let store = SessionStore::open_in_memory().unwrap();
        let blank = save(&store, "blank", "  ", false);
        assert_eq!(
            (blank.title.as_str(), blank.slug.as_str()),
            ("Untitled", "untitled")
        );
        assert!(blank.slug_pending);
        for (id, title, slug) in [
            ("typed", "Untitled", "untitled-2"),
            ("numbered", "Untitled 2", "untitled-2-2"),
            ("named", "Plan", "plan"),
        ] {
            let created = save(&store, id, title, false);
            assert_eq!(created.slug, slug);
            assert!(!created.slug_pending);
            let finalized = save(&store, id, "Release notes", true);
            assert_eq!(finalized.slug, slug);
            assert!(!finalized.slug_pending);
        }
    }

    #[test]
    fn pending_slug_survives_debounced_saves_and_finalizes_once() {
        let store = SessionStore::open_in_memory().unwrap();
        save(&store, "n1", "", false);
        save(&store, "n1", "This i", false);
        let typed = save(&store, "n1", "This is my first note", false);
        assert_eq!(typed.slug, "untitled");
        let reopened = get_note(&store.lock_conn().unwrap(), "n1")
            .unwrap()
            .unwrap();
        assert_eq!(reopened.title, "This is my first note");
        assert!(reopened.slug_pending);

        let finalized = save(&store, "n1", "This is my first note", true);
        assert_eq!(finalized.slug, "this-is-my-first-note");
        assert!(!finalized.slug_pending);

        // Renaming or clearing an established note never makes it pending.
        for title in ["Renamed", "", "Another name"] {
            let renamed = save(&store, "n1", title, true);
            assert_eq!(renamed.slug, "this-is-my-first-note");
            assert!(!renamed.slug_pending);
        }
    }

    #[test]
    fn pending_slug_waits_for_a_real_title() {
        let store = SessionStore::open_in_memory().unwrap();
        save(&store, "n1", "", false);
        for title in ["Untitled", "   ", "Untitled 2"] {
            let saved = save(&store, "n1", title, true);
            assert_eq!(saved.slug, "untitled");
            assert!(saved.slug_pending);
        }
        assert_eq!(
            save(&store, "n1", "Auth approach", true).slug,
            "auth-approach"
        );
    }

    #[test]
    fn finalizing_a_pending_slug_avoids_collisions() {
        let store = SessionStore::open_in_memory().unwrap();
        save(&store, "n1", "Plan", false);
        save(&store, "n2", "", false);
        let second_blank = save(&store, "n3", "", false);
        assert_eq!(second_blank.slug, "untitled-2");
        assert_eq!(save(&store, "n2", "Plan", true).slug, "plan-2");
        assert_eq!(save(&store, "n3", "Plan", true).slug, "plan-3");
    }

    #[test]
    fn notes_from_before_slug_pending_keep_their_slugs() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE notes (
               id TEXT PRIMARY KEY,
               slug TEXT NOT NULL UNIQUE,
               title TEXT NOT NULL,
               body TEXT NOT NULL DEFAULT '',
               tags_json TEXT NOT NULL DEFAULT '[]',
               source_session_id TEXT,
               source_cwd TEXT,
               created_at INTEGER NOT NULL,
               updated_at INTEGER NOT NULL
             );
             INSERT INTO notes (id, slug, title, created_at, updated_at)
               VALUES ('blank', 'untitled', 'Untitled', 0, 0),
                      ('named-later', 'untitled-2', 'Auth approach', 0, 0),
                      ('numbered', 'untitled-3', 'Untitled 3', 0, 0),
                      ('titled', 'plan', 'Plan', 0, 0),
                      ('cleared', 'roadmap', 'Untitled', 0, 0);",
        )
        .unwrap();

        ensure_notes_table(&conn).unwrap();
        ensure_notes_table(&conn).unwrap();

        let rows = [
            ("blank", "untitled"),
            ("named-later", "untitled-2"),
            ("numbered", "untitled-3"),
            ("titled", "plan"),
            ("cleared", "roadmap"),
        ];
        for (id, slug) in rows {
            let note = get_note(&conn, id).unwrap().unwrap();
            assert_eq!(note.slug, slug);
            assert!(!note.slug_pending);
            for finalize_slug in [false, true] {
                let saved = upsert_note(
                    &conn,
                    &NoteUpsert {
                        title: "Release notes".into(),
                        body: "edited".into(),
                        finalize_slug,
                        ..note_input(id, "", "")
                    },
                )
                .unwrap();
                assert_eq!(saved.slug, slug);
                assert!(!saved.slug_pending);
            }
            let resolved: String = conn
                .query_row(
                    "SELECT id FROM notes WHERE slug = ?1",
                    params![slug],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(resolved, id);
        }
    }

    #[test]
    fn placeholder_title_detection() {
        assert!(is_placeholder_title("Untitled"));
        assert!(is_placeholder_title("untitled 2"));
        assert!(is_placeholder_title("Untitled-137"));
        assert!(!is_placeholder_title("Untitled draft"));
        assert!(!is_placeholder_title("Untitled2"));
        assert!(!is_placeholder_title("My untitled"));
        // The slug cuts off at 48 chars; the meaningful suffix still counts.
        let long = format!("Untitled {} draft", "1".repeat(40));
        assert!(slugify(&long).len() <= 48);
        assert!(!is_placeholder_title(&long));
        assert!(is_placeholder_title(&format!(
            "Untitled {}",
            "1".repeat(60)
        )));
    }

    #[test]
    fn real_title_past_the_slug_cutoff_finalizes() {
        let store = SessionStore::open_in_memory().unwrap();
        save(&store, "n1", "", false);
        let title = format!("Untitled {} draft", "1".repeat(40));
        let finalized = save(&store, "n1", &title, true);
        assert!(!finalized.slug_pending);
        assert_eq!(finalized.slug, slugify(&title));
    }

    #[test]
    fn empty_title_becomes_untitled() {
        let store = SessionStore::open_in_memory().unwrap();
        let note = upsert(&store, "n1", "   ", "");
        assert_eq!(note.title, "Untitled");
        assert_eq!(note.slug, "untitled");
    }

    #[test]
    fn note_image_names_are_safe_and_keep_supported_extensions() {
        assert_eq!(
            note_image_names(Path::new("/tmp/Architecture draft [2].PNG")).unwrap(),
            (
                "Architecture draft [2].PNG".into(),
                "Architecture-draft--2.png".into()
            )
        );
        assert!(note_image_names(Path::new("/tmp/archive.zip")).is_err());
    }

    #[test]
    fn note_asset_paths_cannot_escape_app_data() {
        assert_eq!(
            validate_note_asset_path("/note-assets/note-1/123-image.png").unwrap(),
            PathBuf::from("note-assets/note-1/123-image.png")
        );
        assert!(validate_note_asset_path("/note-assets/note-1/../secret.png").is_err());
        assert!(validate_note_asset_path("/other/note-1/image.png").is_err());
    }

    #[test]
    fn delete_removes_the_row() {
        let store = SessionStore::open_in_memory().unwrap();
        upsert(&store, "n1", "Gone", "bye");
        let conn = store.lock_conn().unwrap();
        delete_note(&conn, "n1").unwrap();
        assert!(get_note(&conn, "n1").unwrap().is_none());
        assert!(list_notes(&conn).unwrap().is_empty());
    }

    #[test]
    fn slugify_strips_punctuation() {
        assert_eq!(slugify("Hello, World!"), "hello-world");
        assert_eq!(slugify("***"), "note");
        assert_eq!(slugify("Ä"), "a");
    }

    fn pause() {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }

    #[test]
    fn pinned_is_optional_in_both_directions() {
        let input: NoteUpsert =
            serde_json::from_value(json!({"id": "n1", "title": "T", "body": "B"})).unwrap();
        assert_eq!(input.pinned, None);
        assert_eq!(input.expected_updated_at, None);
        assert!(!input.clear_source_cwd);
        let parsed: NoteUpsert = serde_json::from_value(json!({
            "id": "n1",
            "title": "T",
            "body": "B",
            "pinned": true,
            "expectedUpdatedAt": 7,
            "clearSourceCwd": true,
        }))
        .unwrap();
        assert_eq!(parsed.pinned, Some(true));
        assert_eq!(parsed.expected_updated_at, Some(7));
        assert!(parsed.clear_source_cwd);
        let note: Note = serde_json::from_value(json!({
            "id": "n1",
            "slug": "t",
            "title": "T",
            "body": "B",
            "tags": [],
            "slugPending": false,
            "createdAt": 1,
            "updatedAt": 2,
        }))
        .unwrap();
        assert!(!note.pinned);
    }

    #[test]
    fn pinned_column_migrates_onto_an_existing_notes_database() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE notes (
               id TEXT PRIMARY KEY,
               slug TEXT NOT NULL UNIQUE,
               title TEXT NOT NULL,
               body TEXT NOT NULL DEFAULT '',
               tags_json TEXT NOT NULL DEFAULT '[]',
               source_session_id TEXT,
               source_cwd TEXT,
               slug_pending INTEGER NOT NULL DEFAULT 0,
               created_at INTEGER NOT NULL,
               updated_at INTEGER NOT NULL
             );
             INSERT INTO notes (id, slug, title, body, created_at, updated_at)
               VALUES ('old', 'kept', 'Kept', 'text', 1, 2);",
        )
        .unwrap();

        ensure_notes_table(&conn).unwrap();
        ensure_notes_table(&conn).unwrap();

        let column: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('notes') WHERE name = 'pinned'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(column, 1);
        let note = get_note(&conn, "old").unwrap().unwrap();
        assert!(!note.pinned);
        assert_eq!(note.body, "text");
        assert_eq!((note.created_at, note.updated_at), (1, 2));
    }

    #[test]
    fn pinned_notes_sort_above_newer_ones() {
        let store = SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        let first = upsert_note(&conn, &note_input("n1", "Alpha", "one")).unwrap();
        pause();
        upsert_note(&conn, &note_input("n2", "Beta", "two")).unwrap();
        let ids = |conn: &Connection| {
            list_notes(conn)
                .unwrap()
                .iter()
                .map(|note| note.id.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(ids(&conn), vec!["n2", "n1"]);

        let pinned = upsert_note(
            &conn,
            &NoteUpsert {
                pinned: Some(true),
                ..note_input("n1", "Alpha", "one")
            },
        )
        .unwrap();
        assert!(pinned.pinned);
        // Pinning alone does not make the note look freshly written.
        assert_eq!(pinned.updated_at, first.updated_at);
        assert_eq!(ids(&conn), vec!["n1", "n2"]);

        // A save that says nothing about pinning keeps it.
        let kept = upsert_note(
            &conn,
            &NoteUpsert {
                pinned: None,
                ..note_input("n1", "Alpha", "one")
            },
        )
        .unwrap();
        assert!(kept.pinned);

        upsert_note(
            &conn,
            &NoteUpsert {
                pinned: Some(false),
                ..note_input("n1", "Alpha", "one")
            },
        )
        .unwrap();
        assert_eq!(ids(&conn), vec!["n2", "n1"]);
    }

    #[test]
    fn a_stale_save_is_refused_instead_of_overwriting() {
        let store = SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        let first = upsert_note(&conn, &note_input("n1", "Plan", "one")).unwrap();
        pause();
        let second = upsert_note(
            &conn,
            &NoteUpsert {
                body: "two".into(),
                ..note_input("n1", "Plan", "")
            },
        )
        .unwrap();
        assert!(second.updated_at > first.updated_at);

        // The editor still holds the first version: its save must not win.
        let stale = upsert_note(
            &conn,
            &NoteUpsert {
                body: "stale edit".into(),
                expected_updated_at: Some(first.updated_at),
                ..note_input("n1", "Plan", "")
            },
        )
        .unwrap_err();
        assert_eq!(save_error(stale), CONFLICT);
        assert_eq!(get_note(&conn, "n1").unwrap().unwrap().body, "two");

        // The version the editor actually loaded is accepted.
        let accepted = upsert_note(
            &conn,
            &NoteUpsert {
                body: "three".into(),
                expected_updated_at: Some(second.updated_at),
                ..note_input("n1", "Plan", "")
            },
        )
        .unwrap();
        assert_eq!(accepted.body, "three");
        // Without an expectation nothing is compared.
        assert!(upsert_note(&conn, &note_input("n1", "Plan", "four")).is_ok());
        // A note that does not exist is still created, expectation or not.
        assert!(upsert_note(
            &conn,
            &NoteUpsert {
                expected_updated_at: Some(1),
                ..note_input("n2", "New", "body")
            }
        )
        .is_ok());
    }

    #[test]
    fn clearing_a_notes_project_leaves_its_text_alone() {
        let store = SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        let created = upsert_note(
            &conn,
            &NoteUpsert {
                source_cwd: Some("/work/Edefyn".into()),
                ..note_input("n1", "Plan", "body")
            },
        )
        .unwrap();
        assert_eq!(created.source_cwd.as_deref(), Some("/work/Edefyn"));

        let kept = upsert_note(&conn, &note_input("n1", "Plan", "body")).unwrap();
        assert_eq!(kept.source_cwd.as_deref(), Some("/work/Edefyn"));

        let cleared = upsert_note(
            &conn,
            &NoteUpsert {
                clear_source_cwd: true,
                ..note_input("n1", "Plan", "body")
            },
        )
        .unwrap();
        assert_eq!(cleared.source_cwd, None);
        assert_eq!(cleared.body, "body");
        assert_eq!(cleared.updated_at, created.updated_at);
        assert_eq!(get_note(&conn, "n1").unwrap().unwrap().source_cwd, None);

        // A detached note can be given a project again.
        let reattached = upsert_note(
            &conn,
            &NoteUpsert {
                source_cwd: Some("/work/Other".into()),
                ..note_input("n1", "Plan", "body")
            },
        )
        .unwrap();
        assert_eq!(reattached.source_cwd.as_deref(), Some("/work/Other"));
    }

    #[test]
    fn turkish_and_accented_titles_become_readable_slugs() {
        assert_eq!(slugify("Şifreler"), "sifreler");
        assert_eq!(slugify("İdeal Hosting"), "ideal-hosting");
        assert_eq!(slugify("Çalışma Planı"), "calisma-plani");
        assert_eq!(slugify("Görev Ürünleri Özeti"), "gorev-urunleri-ozeti");
        assert_eq!(slugify("Café Àla Ñandú"), "cafe-ala-nandu");
        assert_eq!(slug_words("Şifreler ve Ğörev"), "sifreler-ve-gorev");

        let store = SessionStore::open_in_memory().unwrap();
        assert_eq!(upsert(&store, "n1", "Şifreler", "").slug, "sifreler");
        assert_eq!(
            upsert(&store, "n2", "İdeal Hosting", "").slug,
            "ideal-hosting"
        );
        assert_eq!(
            upsert(&store, "n3", "Çalışma Planı", "").slug,
            "calisma-plani"
        );
        // The slug still resolves the note a chat mentions.
        let conn = store.lock_conn().unwrap();
        assert_eq!(
            get_note_by_slug(&conn, "sifreler").unwrap().unwrap().id,
            "n1"
        );
        assert_eq!(
            get_note_by_slug(&conn, "calisma-plani")
                .unwrap()
                .unwrap()
                .id,
            "n3"
        );
    }

    #[test]
    fn slug_fallback_stays_unique_when_every_candidate_is_taken() {
        let store = SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        for (id, slug) in [("n1", "plan"), ("n2", "plan-2")] {
            conn.execute(
                "INSERT INTO notes (id, slug, title, created_at, updated_at)
                 VALUES (?1, ?2, 'Plan', 0, 0)",
                params![id, slug],
            )
            .unwrap();
        }
        // Two attempts are already used, so the timestamp names the slug.
        let first = available_slug(&conn, "plan", 2).unwrap();
        assert_ne!(first, "plan");
        assert_ne!(first, "plan-2");
        assert!(first.starts_with("plan-"));
        conn.execute(
            "INSERT INTO notes (id, slug, title, created_at, updated_at)
             VALUES ('n3', ?1, 'Plan', 0, 0)",
            params![first],
        )
        .unwrap();
        // A second insert in the same millisecond still gets a free slug.
        let second = available_slug(&conn, "plan", 2).unwrap();
        assert_ne!(second, first);
        assert!(get_note_by_slug(&conn, &second).unwrap().is_none());
        conn.execute(
            "INSERT INTO notes (id, slug, title, created_at, updated_at)
             VALUES ('n4', ?1, 'Plan', 0, 0)",
            params![second],
        )
        .unwrap();
        // …and the normal path is unaffected.
        assert_eq!(available_slug(&conn, "roadmap", 2).unwrap(), "roadmap");
    }

    #[test]
    fn screenshots_and_photos_are_accepted_as_notes_images() {
        for (name, stored) in [
            ("Screenshot.HEIC", "Screenshot.heic"),
            ("photo.heif", "photo.heif"),
            ("graphic.avif", "graphic.avif"),
            ("scan.BMP", "scan.bmp"),
        ] {
            let source = Path::new("/tmp").join(name);
            assert_eq!(
                note_image_names(&source).unwrap(),
                (name.to_string(), stored.to_string())
            );
        }
        for extension in ["png", "JPG", "jpeg", "gif", "webp", "svg", "heic", "avif"] {
            assert!(IMAGE_EXTENSIONS.contains(&extension.to_ascii_lowercase().as_str()));
            assert!(validate_image_extension(extension).is_ok());
        }
        assert_eq!(validate_image_extension("Heic").unwrap(), "heic");
        assert_eq!(validate_image_extension(".png").unwrap(), "png");
        assert!(validate_image_extension("zip").is_err());
        assert!(validate_image_extension("").is_err());
        let error = note_image_names(Path::new("/tmp/archive.zip")).unwrap_err();
        assert!(error.contains("HEIC"), "{error}");
    }

    #[test]
    fn pasted_images_land_in_the_notes_asset_folder() {
        let dir = tempfile::tempdir().unwrap();
        let stored = write_pasted_image(dir.path(), "PNG", b"png-bytes", 42).unwrap();
        assert_eq!(stored, "42-pasted.png");
        assert_eq!(
            std::fs::read(dir.path().join(&stored)).unwrap(),
            b"png-bytes"
        );
        // Written atomically: only the image is left, no temporary beside it.
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        assert_eq!(pasted_image_name(None), "Pasted image");
        assert_eq!(pasted_image_name(Some("  Screen\nshot  ")), "Screen shot");
        assert!(write_pasted_image(dir.path(), "zip", b"x", 1).is_err());
        assert!(write_pasted_image(dir.path(), "png", b"", 1).is_err());
        let too_big = vec![0u8; (IMAGE_MAX_BYTES + 1) as usize];
        let error = write_pasted_image(dir.path(), "png", &too_big, 2).unwrap_err();
        assert!(error.contains("too large"), "{error}");
    }

    #[test]
    fn images_need_a_note_that_exists() {
        let store = SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        upsert_note(&conn, &note_input("note-1", "Plan", "body")).unwrap();
        upsert_content(
            &conn,
            &NoteUpsert {
                title: "Report".into(),
                ..note_input("doc-1", "", "")
            },
            "artifact",
            Some("document"),
        )
        .unwrap();
        assert!(require_note(&conn, "note-1").is_ok());
        assert_eq!(
            require_note(&conn, "missing").unwrap_err(),
            "Note was not found"
        );
        // An artifact is not a note, so it cannot own note images either.
        assert!(require_note(&conn, "doc-1").is_err());
    }

    #[test]
    fn note_images_resolve_inside_the_asset_folder() {
        let body = "![a](/note-assets/note-1/1-a.png)\n\
                    ![b](/note-assets/note-2/2-b.webp)\n\
                    ![x](/note-assets/note-1/../secret.png)\n\
                    again /note-assets/note-1/1-a.png";
        assert_eq!(
            asset_references(body),
            vec![
                "/note-assets/note-1/1-a.png".to_string(),
                "/note-assets/note-2/2-b.webp".to_string()
            ]
        );
        assert!(asset_references("no images here").is_empty());
        assert!(asset_references("/note-assets/note-1/").is_empty());

        let dir = tempfile::tempdir().unwrap();
        let note_dir = dir.path().join(NOTE_ASSET_DIR).join("note-1");
        std::fs::create_dir_all(&note_dir).unwrap();
        std::fs::write(note_dir.join("1-a.png"), b"x").unwrap();
        let paths = resolve_asset_paths(dir.path(), body);
        assert_eq!(paths.len(), 1);
        assert!(paths[0].ends_with("note-assets/note-1/1-a.png"));
        assert!(paths[0].starts_with(dir.path().to_str().unwrap()));
    }

    #[test]
    fn append_adds_a_section_and_keeps_the_rest() {
        let store = SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        let original = upsert_note(
            &conn,
            &NoteUpsert {
                pinned: Some(true),
                ..note_input("n1", "Plan", "First line")
            },
        )
        .unwrap();
        pause();
        let appended = append_note(&conn, "n1", "Second line", None, None).unwrap();
        assert_eq!(appended.body, "First line\n\nSecond line");
        assert!(appended.updated_at > original.updated_at);
        assert!(appended.pinned);
        assert_eq!(appended.slug, original.slug);
        assert_eq!(appended.title, "Plan");

        let with_heading =
            append_note(&conn, "n1", "Third\r\nline", Some("## Notlar"), None).unwrap();
        assert_eq!(
            with_heading.body,
            "First line\n\nSecond line\n\n## Notlar\nThird\nline"
        );
        assert_eq!(
            get_note(&conn, "n1").unwrap().unwrap().body,
            with_heading.body
        );

        // An empty note takes the addition without a leading blank line.
        upsert_note(&conn, &note_input("n2", "Empty", "")).unwrap();
        assert_eq!(
            append_note(&conn, "n2", "Only text", None, None)
                .unwrap()
                .body,
            "Only text"
        );
        assert_eq!(
            append_note(&conn, "missing", "x", None, None).unwrap_err(),
            "Note was not found"
        );
        assert_eq!(
            append_note(&conn, "n1", "   ", None, None).unwrap_err(),
            "Nothing to append"
        );
        // A heading alone is still a section.
        assert!(append_note(&conn, "n1", "", Some("Empty section"), None)
            .unwrap()
            .body
            .ends_with("## Empty section\n"));
    }

    #[test]
    fn append_refuses_a_stale_or_oversized_write() {
        let store = SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        let created = upsert_note(&conn, &note_input("n1", "Plan", "First")).unwrap();
        pause();
        let edited = append_note(&conn, "n1", "Second", None, None).unwrap();
        let stale = append_note(&conn, "n1", "Stale", None, Some(created.updated_at)).unwrap_err();
        assert_eq!(stale, CONFLICT);
        assert_eq!(get_note(&conn, "n1").unwrap().unwrap().body, edited.body);
        // The version the writer loaded is accepted.
        assert!(append_note(&conn, "n1", "Third", None, Some(edited.updated_at)).is_ok());

        // An append past BODY_MAX changes nothing at all.
        let body = "x".repeat(BODY_MAX - 10);
        upsert_note(
            &conn,
            &NoteUpsert {
                body: body.clone(),
                ..note_input("n2", "Big", "")
            },
        )
        .unwrap();
        let too_much = "y".repeat(100);
        assert_eq!(
            append_note(&conn, "n2", &too_much, None, None).unwrap_err(),
            "Content is too large"
        );
        assert_eq!(get_note(&conn, "n2").unwrap().unwrap().body, body);
        // One that fits exactly is kept.
        let fits = "y".repeat(8);
        assert_eq!(
            append_note(&conn, "n2", &fits, None, None)
                .unwrap()
                .body
                .len(),
            BODY_MAX
        );
    }

    fn seed_search_notes(conn: &Connection) {
        upsert_note(
            conn,
            &NoteUpsert {
                title: "Şifreler".into(),
                body: "Sunucu notları burada".into(),
                tags: vec!["Güvenlik".into()],
                source_cwd: Some("/work/Edefyn".into()),
                ..note_input("n1", "", "")
            },
        )
        .unwrap();
        upsert_note(
            conn,
            &NoteUpsert {
                title: "Alışveriş".into(),
                body: "Market listesi".into(),
                tags: vec!["idea".into()],
                source_cwd: Some("/work/Edefyn/src".into()),
                ..note_input("n2", "", "")
            },
        )
        .unwrap();
        upsert_note(
            conn,
            &NoteUpsert {
                title: "Personal".into(),
                body: "Ev".into(),
                source_cwd: Some("/Users/a/Portognjeeen".into()),
                ..note_input("n3", "", "")
            },
        )
        .unwrap();
    }

    #[test]
    fn search_matches_title_body_and_tags_in_turkish() {
        let store = SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        seed_search_notes(&conn);
        for query in ["sifre", "ŞİFRELER", "şifre", "Şifre"] {
            let (total, notes) = search_notes(&conn, Some(query), None, None, 10, 0).unwrap();
            assert_eq!(total, 1, "{query}");
            assert_eq!(notes[0].id, "n1");
        }
        // A body hit, and a tag hit typed without its Turkish letters.
        assert_eq!(
            search_notes(&conn, Some("market"), None, None, 10, 0)
                .unwrap()
                .1[0]
                .id,
            "n2"
        );
        assert_eq!(
            search_notes(&conn, Some("GUVENLIK"), None, None, 10, 0)
                .unwrap()
                .0,
            1
        );
        assert_eq!(
            search_notes(&conn, Some("nothing here"), None, None, 10, 0)
                .unwrap()
                .0,
            0
        );
        // An empty query lists everything.
        assert_eq!(
            search_notes(&conn, Some("   "), None, None, 10, 0)
                .unwrap()
                .0,
            3
        );
    }

    #[test]
    fn search_filters_by_tag_and_project() {
        let store = SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        seed_search_notes(&conn);
        assert_eq!(
            search_notes(&conn, None, Some("#Idea"), None, 10, 0)
                .unwrap()
                .0,
            1
        );
        assert_eq!(
            search_notes(&conn, None, Some("guvenlik"), None, 10, 0)
                .unwrap()
                .1[0]
                .id,
            "n1"
        );
        // The exact path, the folder name, and a note saved in a subfolder.
        for project in ["/work/Edefyn", "edefyn", "/work/edefyn/"] {
            assert_eq!(
                search_notes(&conn, None, None, Some(project), 10, 0)
                    .unwrap()
                    .0,
                2,
                "{project}"
            );
        }
        assert_eq!(
            search_notes(&conn, None, None, Some("Portognjeeen"), 10, 0)
                .unwrap()
                .1[0]
                .id,
            "n3"
        );
        assert_eq!(
            search_notes(&conn, None, None, Some("/work/Nowhere"), 10, 0)
                .unwrap()
                .0,
            0
        );
        // Filters combine, and the page is taken after counting.
        assert_eq!(
            search_notes(&conn, Some("notları"), None, Some("Edefyn"), 10, 0)
                .unwrap()
                .0,
            1
        );
        let (total, page) = search_notes(&conn, None, None, None, 2, 1).unwrap();
        assert_eq!(total, 3);
        assert_eq!(page.len(), 2);
        assert_eq!(
            search_notes(&conn, None, None, None, 10, 3)
                .unwrap()
                .1
                .len(),
            0
        );
    }

    #[test]
    fn notes_are_summarised_without_their_body() {
        let note = Note {
            id: "n1".into(),
            slug: "plan".into(),
            title: "Plan".into(),
            body: "# Plan\n\nShip the release.\n\n```sh\ncargo test\n```\n- **Done** when green"
                .into(),
            tags: vec!["work".into()],
            pinned: true,
            source_session_id: None,
            source_cwd: Some("/work/Edefyn".into()),
            slug_pending: false,
            created_at: 1,
            updated_at: 2,
        };
        let summary = note_summary(&note);
        assert_eq!(summary["id"], "n1");
        assert_eq!(summary["slug"], "plan");
        assert_eq!(summary["tags"][0], "work");
        assert_eq!(summary["pinned"], json!(true));
        assert_eq!(summary["sourceCwd"], "/work/Edefyn");
        assert_eq!(summary["updatedAt"], json!(2));
        assert_eq!(
            summary["preview"],
            "Ship the release. Done when green".to_string()
        );
        assert!(summary.get("body").is_none());
        assert_eq!(note_preview("# Plan\n\n---\n", "Plan"), "");
        let long = format!("{}\n\n{}", "a".repeat(100), "b".repeat(100));
        assert_eq!(note_preview(&long, "Plan").chars().count(), PREVIEW_MAX);
    }

    #[test]
    fn a_note_without_a_title_is_named_from_its_body() {
        assert_eq!(
            note_title_from_body("# Release **notes**\n\nmore"),
            "Release notes"
        );
        assert_eq!(
            note_title_from_body("```\nnot a title\n```\n\nReal line"),
            "Real line"
        );
        assert_eq!(
            note_title_from_body("[Link](https://x.test) text"),
            "Link text"
        );
        assert_eq!(
            note_title_from_body("![image](/note-assets/a/b.png)"),
            "image"
        );
        assert_eq!(note_title_from_body(""), "Untitled");
        assert!(
            note_title_from_body(&"x".repeat(TITLE_MAX + 50))
                .chars()
                .count()
                <= TITLE_MAX
        );
    }

    #[test]
    fn note_slugs_accept_the_mention_syntax_only() {
        assert_eq!(note_slug("plan").unwrap(), "plan");
        assert_eq!(note_slug("@note/plan").unwrap(), "plan");
        assert_eq!(note_slug("note/plan-2").unwrap(), "plan-2");
        assert_eq!(note_slug("  sifreler  ").unwrap(), "sifreler");
        for bad in ["", "  ", "../plan", "plan/extra", "plan twe", "plän"] {
            assert!(note_slug(bad).is_err(), "{bad}");
        }
    }

    fn agent_app() -> tauri::App<tauri::test::MockRuntime> {
        let app = tauri::test::mock_app();
        app.manage(SessionStore::open_in_memory().unwrap());
        app
    }

    fn agent<R: tauri::Runtime>(
        app: &AppHandle<R>,
        request: &str,
        action: &str,
        input: Value,
    ) -> Result<Value, String> {
        notes_dispatch(
            app,
            None,
            "session-1",
            "/work/Edefyn",
            request,
            action,
            &input,
        )
    }

    #[test]
    fn agent_action_names_stay_in_sync_with_the_dispatch() {
        assert_eq!(NOTES_CHANGED_EVENT, "notes:changed");
        assert_eq!(AGENT_ACTIONS.len(), 6);
        let app = agent_app();
        let handle = app.handle();
        for (action, input) in [
            ("notes.list", json!({})),
            ("notes.search", json!({"query": "x"})),
            ("notes.read", json!({"id": "missing"})),
            ("notes.write", json!({"title": "T", "body": "B"})),
            ("notes.append", json!({"id": "missing", "text": "x"})),
            ("notes.delete", json!({"id": "missing"})),
        ] {
            assert!(AGENT_ACTIONS.contains(&action), "{action}");
            if let Err(error) = agent(handle, "req-contract", action, input) {
                assert!(!error.contains("Unknown notes action"), "{action}: {error}");
            }
        }
        assert!(agent(handle, "req-unknown", "notes.unknown", json!({}))
            .unwrap_err()
            .contains("Unknown notes action"));
    }

    #[test]
    fn agent_notes_round_trip_through_sqlite() {
        let app = agent_app();
        let handle = app.handle();
        let note = agent(
            handle,
            "req-1",
            "notes.write",
            json!({
                "title": "Şifreler",
                "body": "# Şifreler\n\nSunucu notu",
                "tags": ["Work"],
                "project": "Edefyn",
            }),
        )
        .unwrap();
        assert_eq!(note["id"], "app-session-1-req-1");
        assert_eq!(note["slug"], "sifreler");
        assert_eq!(note["tags"][0], "work");
        assert_eq!(note["sourceCwd"], "/work/Edefyn");
        assert_eq!(note["sourceSessionId"], "session-1");
        assert_eq!(note["pinned"], json!(false));

        // A retried create under the same request ID returns the same note…
        let again = agent(
            handle,
            "req-1",
            "notes.write",
            json!({
                "title": "Şifreler",
                "body": "# Şifreler\n\nSunucu notu",
                "tags": ["Work"],
                "project": "Edefyn",
            }),
        )
        .unwrap();
        assert_eq!(again["id"], note["id"]);
        assert_eq!(again["updatedAt"], note["updatedAt"]);
        // …and different content is refused instead of overwriting it.
        let reused = agent(handle, "req-1", "notes.write", json!({"body": "Başka"})).unwrap_err();
        assert!(reused.contains("already used"), "{reused}");

        let listed = agent(handle, "req-2", "notes.list", json!({})).unwrap();
        assert_eq!(listed["total"], json!(1));
        assert_eq!(listed["offset"], json!(0));
        assert_eq!(listed["notes"][0]["slug"], "sifreler");
        assert_eq!(listed["notes"][0]["preview"], "Sunucu notu");
        assert_eq!(listed["notes"][0]["pinned"], json!(false));
        assert_eq!(listed["notes"][0]["sourceCwd"], "/work/Edefyn");
        assert!(listed["notes"][0].get("body").is_none());

        // A chat hands over @note/<slug>; the note opens by it too.
        let read = agent(
            handle,
            "req-3",
            "notes.read",
            json!({"slug": "@note/sifreler"}),
        )
        .unwrap();
        assert_eq!(read["id"], note["id"]);
        assert_eq!(read["body"], "# Şifreler\n\nSunucu notu");
        assert!(read["assetPaths"].as_array().unwrap().is_empty());

        let found = agent(handle, "req-4", "notes.search", json!({"query": "SUNUCU"})).unwrap();
        assert_eq!(found["total"], json!(1));
        assert!(agent(handle, "req-5", "notes.search", json!({"query": "   "})).is_err());

        let appended = agent(
            handle,
            "req-6",
            "notes.append",
            json!({"id": note["id"], "text": "Eklendi", "heading": "Notlar"}),
        )
        .unwrap();
        assert!(appended["body"]
            .as_str()
            .unwrap()
            .ends_with("## Notlar\nEklendi"));

        let deleted = agent(handle, "req-7", "notes.delete", json!({"id": note["id"]})).unwrap();
        assert_eq!(deleted["deleted"], json!(true));
        assert_eq!(deleted["id"], note["id"]);
        let listed = agent(handle, "req-8", "notes.list", json!({})).unwrap();
        assert_eq!(listed["total"], json!(0));
    }

    #[test]
    fn agents_only_delete_the_notes_they_created() {
        let app = agent_app();
        let handle = app.handle();
        let store = note_store(handle).unwrap();
        {
            let conn = store.lock_conn().unwrap();
            upsert_note(&conn, &note_input("user-note", "Personal", "kept")).unwrap();
            upsert_note(
                &conn,
                &NoteUpsert {
                    source_session_id: Some("session-1".into()),
                    ..note_input("session-note", "Shared", "mine")
                },
            )
            .unwrap();
        }
        let refused =
            agent(handle, "req-1", "notes.delete", json!({"id": "user-note"})).unwrap_err();
        assert!(
            refused.contains("Agents can only delete notes they created"),
            "{refused}"
        );
        {
            let conn = store.lock_conn().unwrap();
            assert!(get_note(&conn, "user-note").unwrap().is_some());
        }
        // A note this session wrote is the agent's to delete.
        assert_eq!(
            agent(
                handle,
                "req-2",
                "notes.delete",
                json!({"id": "session-note"})
            )
            .unwrap()["deleted"],
            json!(true)
        );
        // An agent-created note belongs to the agents, whichever chat asks.
        let created = agent(
            handle,
            "req-3",
            "notes.write",
            json!({"title": "Helper", "body": "x"}),
        )
        .unwrap();
        let elsewhere = notes_dispatch(
            handle,
            None,
            "session-2",
            "/work/Edefyn",
            "req-4",
            "notes.delete",
            &json!({"id": created["id"]}),
        )
        .unwrap();
        assert_eq!(elsewhere["deleted"], json!(true));
    }

    #[test]
    fn agent_writes_link_a_project_and_respect_a_shared_edit() {
        let app = agent_app();
        let handle = app.handle();
        let created = agent(
            handle,
            "r1",
            "notes.write",
            json!({
                "title": "Plan",
                "body": "Body",
                "project": "/work/Other",
                "pinned": true,
            }),
        )
        .unwrap();
        assert_eq!(created["sourceCwd"], "/work/Other");
        assert_eq!(created["pinned"], json!(true));
        let id = created["id"].clone();
        let updated_at = created["updatedAt"].clone();
        pause();

        let edited = agent(
            handle,
            "r2",
            "notes.write",
            json!({"id": id, "body": "Edited", "expectedUpdatedAt": updated_at}),
        )
        .unwrap();
        assert_eq!(edited["body"], "Edited");
        // An expectation the note has moved past is refused, not applied.
        let stale = agent(
            handle,
            "r3",
            "notes.write",
            json!({"id": id, "body": "Stale", "expectedUpdatedAt": updated_at}),
        )
        .unwrap_err();
        assert!(stale.contains(CONFLICT), "{stale}");
        let read = agent(handle, "r4", "notes.read", json!({"id": id})).unwrap();
        assert_eq!(read["body"], "Edited");
        // A note keeps its project when a later write does not name one.
        assert_eq!(read["sourceCwd"], "/work/Other");
        assert_eq!(read["pinned"], json!(true));

        let plain = agent(
            handle,
            "r5",
            "notes.write",
            json!({"id": id, "body": "No expectation"}),
        )
        .unwrap();
        assert_eq!(plain["body"], "No expectation");
        let appended = agent(
            handle,
            "r6",
            "notes.append",
            json!({"id": id, "text": "More", "expectedUpdatedAt": updated_at}),
        )
        .unwrap_err();
        assert!(appended.contains(CONFLICT), "{appended}");
    }

    #[test]
    fn agent_note_inputs_are_checked_before_anything_is_written() {
        let app = agent_app();
        let handle = app.handle();
        assert!(agent(handle, "r", "notes.list", json!({"bogus": 1}))
            .unwrap_err()
            .contains("unknown field"));
        assert!(agent(
            handle,
            "r",
            "notes.search",
            json!({"query": "x", "limit": 0})
        )
        .unwrap_err()
        .contains("limit must be an integer from 1 to 100"));
        assert!(agent(handle, "r", "notes.list", json!({"offset": -1})).is_err());
        assert!(agent(handle, "r", "notes.read", json!({}))
            .unwrap_err()
            .contains("notes.read takes"));
        assert!(agent(handle, "r", "notes.read", json!({"slug": "../etc"}))
            .unwrap_err()
            .contains("Invalid note slug"));
        assert!(agent(handle, "r", "notes.read", json!({"id": "missing"}))
            .unwrap_err()
            .contains("Note was not found"));
        assert!(agent(handle, "r", "notes.append", json!({"id": "n1"})).is_err());
        assert!(agent(handle, "r", "notes.write", json!({"id": "n1"}))
            .unwrap_err()
            .contains("Supply a title or body"));
        assert!(agent(
            handle,
            "r",
            "notes.write",
            json!({"body": "x", "project": "Nowhere"})
        )
        .unwrap_err()
        .contains("Unknown project"));
        // A note exists now, so an update with nothing to change is refused.
        let created = agent(
            handle,
            "r2",
            "notes.write",
            json!({"title": "Plan", "body": "Body"}),
        )
        .unwrap();
        assert!(
            agent(handle, "r3", "notes.write", json!({"id": created["id"]}))
                .unwrap_err()
                .contains("Supply title, body, tags, project or pinned")
        );
        assert_eq!(
            agent(handle, "r4", "notes.list", json!({})).unwrap()["total"],
            json!(1)
        );
    }

    #[test]
    fn a_scoped_irgat_reaches_only_its_projects_notes() {
        let app = agent_app();
        let handle = app.handle();
        let write = |session: &str, cwd: &str, request: &str, title: &str| {
            notes_dispatch(
                handle,
                None,
                session,
                cwd,
                request,
                "notes.write",
                &json!({"title": title, "body": "x"}),
            )
            .unwrap()
        };
        let mine = write("user-chat", "/work/Edefyn", "a1", "Edefyn plan");
        let secret = write("user-chat", "/work/Secret", "a2", "Secret plan");
        let scope = SessionIrgatScope {
            irgat_id: "irgat-a".into(),
            projects: vec!["/work/Edefyn".into()],
            ..Default::default()
        };
        let scoped = |action: &str, input: Value| {
            notes_dispatch(
                handle,
                Some(&scope),
                "irgat-s",
                "/home/me",
                "r",
                action,
                &input,
            )
        };
        let listed = scoped("notes.list", json!({})).unwrap();
        assert_eq!(listed["total"], json!(1));
        assert!(!listed.to_string().contains("Secret plan"));
        let searched = scoped("notes.search", json!({"query": "plan"})).unwrap();
        assert_eq!(searched["total"], json!(1));
        assert!(scoped("notes.read", json!({"id": mine["id"]})).is_ok());
        let refused = crate::irgat_scope::NO_PROJECT_ACCESS;
        assert_eq!(
            scoped("notes.read", json!({"id": secret["id"]})).unwrap_err(),
            refused
        );
        assert_eq!(
            scoped("notes.append", json!({"id": secret["id"], "text": "y"})).unwrap_err(),
            refused
        );
        assert_eq!(
            scoped("notes.write", json!({"id": secret["id"], "body": "y"})).unwrap_err(),
            refused
        );
        assert_eq!(
            scoped("notes.list", json!({"project": "/work/Secret"})).unwrap_err(),
            refused
        );
        assert_eq!(
            scoped(
                "notes.write",
                json!({"body": "y", "project": "/work/Secret"})
            )
            .unwrap_err(),
            refused
        );
        // Visible is not owned: another chat's note in its project stays.
        assert!(scoped("notes.delete", json!({"id": mine["id"]})).is_err());
        let own = scoped("notes.write", json!({"title": "Own", "body": "z"})).unwrap();
        assert!(scoped("notes.read", json!({"id": own["id"]})).is_ok());
        assert_eq!(
            scoped("notes.delete", json!({"id": own["id"]})).unwrap()["deleted"],
            json!(true)
        );
    }
}
