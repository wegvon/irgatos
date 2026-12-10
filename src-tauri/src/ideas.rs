//! Ideas: a Planka-style board for loose ideas, separate from the agents'
//! Kanban. Boards hold lists, lists hold cards, and each board has its own
//! colored labels. Cards are also embedded for meaning-based search when
//! semantic search is on (see `semantic_index::sync_documents`).

use std::collections::HashMap;

use std::sync::atomic::{AtomicBool, Ordering};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::session_store::{now_millis, validate_id, SessionStore};

mod agent;
mod normalize;
mod search;
mod store;
#[cfg(test)]
mod tests;

pub use agent::*;
use normalize::*;
pub(crate) use search::*;
pub(crate) use store::*;

pub(crate) const CHANGED: &str = "irgat:ideas-changed";
const DEFAULT_BOARD: &str = "Ideas";
const DEFAULT_LISTS: [&str; 4] = ["Inbox", "Exploring", "Next up", "Parked"];
pub(crate) const LABEL_COLORS: [&str; 9] = [
    "red", "orange", "yellow", "green", "teal", "blue", "purple", "pink", "gray",
];
const TITLE_MAX: usize = 200;
const NAME_MAX: usize = 60;
const DESCRIPTION_MAX: usize = 100_000;
const TASKS_MAX: usize = 100;
const TASK_MAX: usize = 300;
const LABELS_PER_BOARD_MAX: usize = 40;
const LISTS_MAX: usize = 30;
const BOARDS_MAX: usize = 30;
const PROJECT_MAX: usize = 4096;
const URL_MAX: usize = 2048;
const AUTHOR_MAX: usize = 200;
/// Where an idea came from: typed by hand, or filed from the Feed, a mail, a
/// note or by an agent.
pub(crate) const SOURCE_TYPES: [&str; 5] = ["manual", "feed", "mail", "note", "agent"];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeasState {
    pub boards: Vec<IdeaBoard>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeaBoard {
    pub id: String,
    pub title: String,
    pub lists: Vec<IdeaList>,
    pub labels: Vec<IdeaLabel>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeaList {
    pub id: String,
    pub title: String,
    pub cards: Vec<IdeaCard>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeaLabel {
    pub id: String,
    pub name: String,
    pub color: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeaTask {
    pub id: String,
    pub text: String,
    #[serde(default)]
    pub done: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeaCard {
    pub id: String,
    pub list_id: String,
    pub title: String,
    pub description: String,
    pub label_ids: Vec<String>,
    /// Project folder the idea is about; None for ideas about anything else.
    pub project: Option<String>,
    pub tasks: Vec<IdeaTask>,
    pub due_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    /// "manual", "feed", "mail", "note" or "agent"; None reads as manual.
    #[serde(default)]
    pub source_type: Option<String>,
    #[serde(default)]
    pub source_url: Option<String>,
    #[serde(default)]
    pub source_author: Option<String>,
    /// The Irgat looking into the idea, if any.
    #[serde(default)]
    pub assigned_irgat_id: Option<String>,
    /// The chat that works on the idea, if any.
    #[serde(default)]
    pub session_id: Option<String>,
    /// Archived ideas leave the board but stay recoverable.
    #[serde(default)]
    pub archived: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeaCardInput {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub label_ids: Vec<String>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub tasks: Vec<IdeaTask>,
    #[serde(default)]
    pub due_at: Option<i64>,
    /// For the fields below, None keeps what the card has on an update and
    /// an empty string clears it.
    #[serde(default)]
    pub source_type: Option<String>,
    #[serde(default)]
    pub source_url: Option<String>,
    #[serde(default)]
    pub source_author: Option<String>,
    #[serde(default)]
    pub assigned_irgat_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub archived: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeaSearchHit {
    pub card_id: String,
    pub score: f64,
    /// Found by meaning only: no query word appears in the card.
    pub semantic_only: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeaSearchResult {
    pub hits: Vec<IdeaSearchHit>,
    /// "on", "off" (not set up) or "unavailable" (the endpoint failed).
    pub semantic: &'static str,
    pub note: Option<String>,
}

pub(crate) fn ensure_tables(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS idea_boards (
           id TEXT PRIMARY KEY,
           title TEXT NOT NULL,
           position INTEGER NOT NULL,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS idea_lists (
           id TEXT PRIMARY KEY,
           board_id TEXT NOT NULL REFERENCES idea_boards(id) ON DELETE CASCADE,
           title TEXT NOT NULL,
           position INTEGER NOT NULL,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idea_lists_board ON idea_lists (board_id, position);
         CREATE TABLE IF NOT EXISTS idea_labels (
           id TEXT PRIMARY KEY,
           board_id TEXT NOT NULL REFERENCES idea_boards(id) ON DELETE CASCADE,
           name TEXT NOT NULL,
           color TEXT NOT NULL,
           position INTEGER NOT NULL,
           created_at INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idea_labels_board ON idea_labels (board_id, position);
         CREATE TABLE IF NOT EXISTS idea_cards (
           id TEXT PRIMARY KEY,
           list_id TEXT NOT NULL REFERENCES idea_lists(id) ON DELETE CASCADE,
           title TEXT NOT NULL,
           description TEXT NOT NULL DEFAULT '',
           label_ids_json TEXT NOT NULL DEFAULT '[]',
           project TEXT,
           tasks_json TEXT NOT NULL DEFAULT '[]',
           due_at INTEGER,
           position INTEGER NOT NULL,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idea_cards_list ON idea_cards (list_id, position);",
    )?;
    add_missing_card_columns(conn)
}

/// Columns added after the first release, added in place on older databases.
fn add_missing_card_columns(conn: &Connection) -> rusqlite::Result<()> {
    let existing: Vec<String> = conn
        .prepare("PRAGMA table_info(idea_cards)")?
        .query_map([], |row| row.get(1))?
        .collect::<rusqlite::Result<_>>()?;
    for (name, definition) in [
        ("source_type", "TEXT"),
        ("source_url", "TEXT"),
        ("source_author", "TEXT"),
        ("assigned_irgat_id", "TEXT"),
        ("session_id", "TEXT"),
        ("archived", "INTEGER NOT NULL DEFAULT 0"),
    ] {
        if !existing.iter().any(|column| column == name) {
            conn.execute_batch(&format!(
                "ALTER TABLE idea_cards ADD COLUMN {name} {definition}"
            ))?;
        }
    }
    Ok(())
}

// ---- commands ----------------------------------------------------------

#[tauri::command(async)]
pub fn ideas_load(app: AppHandle, store: State<'_, SessionStore>) -> Result<IdeasState, String> {
    let mut conn = store.lock_conn()?;
    let state = load_state(&mut conn)?;
    drop(conn);
    // Every change reindexes on its own; a load only catches up once per run,
    // so windows reloading after each change never pile up reindexes.
    if !INDEXED_ONCE.swap(true, Ordering::SeqCst) {
        reindex_state(&app, &state);
    }
    Ok(state)
}

static INDEXED_ONCE: AtomicBool = AtomicBool::new(false);

#[tauri::command(async)]
pub fn ideas_board_create(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
    title: String,
) -> Result<(), String> {
    create_board(&mut *store.lock_conn()?, &id, &title, now_millis())?;
    notify(&app, false);
    Ok(())
}

#[tauri::command(async)]
pub fn ideas_board_rename(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
    title: String,
) -> Result<(), String> {
    rename(
        &*store.lock_conn()?,
        "idea_boards",
        &id,
        &normalize_name(&title, "board")?,
    )?;
    notify(&app, false);
    Ok(())
}

#[tauri::command(async)]
pub fn ideas_board_delete(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
) -> Result<(), String> {
    delete_board(&mut *store.lock_conn()?, &id)?;
    notify(&app, true);
    Ok(())
}

#[tauri::command(async)]
pub fn ideas_list_create(
    app: AppHandle,
    store: State<'_, SessionStore>,
    board_id: String,
    id: String,
    title: String,
) -> Result<(), String> {
    create_list(
        &mut *store.lock_conn()?,
        &board_id,
        &id,
        &title,
        now_millis(),
    )?;
    notify(&app, false);
    Ok(())
}

#[tauri::command(async)]
pub fn ideas_list_rename(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
    title: String,
) -> Result<(), String> {
    rename(
        &*store.lock_conn()?,
        "idea_lists",
        &id,
        &normalize_name(&title, "list")?,
    )?;
    notify(&app, false);
    Ok(())
}

#[tauri::command(async)]
pub fn ideas_list_move(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
    index: usize,
) -> Result<(), String> {
    move_list(&mut *store.lock_conn()?, &id, index)?;
    notify(&app, false);
    Ok(())
}

#[tauri::command(async)]
pub fn ideas_list_delete(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
) -> Result<(), String> {
    delete_list(&mut *store.lock_conn()?, &id)?;
    notify(&app, true);
    Ok(())
}

#[tauri::command(async)]
pub fn ideas_card_create(
    app: AppHandle,
    store: State<'_, SessionStore>,
    list_id: String,
    card: IdeaCardInput,
    index: Option<usize>,
) -> Result<IdeaCard, String> {
    let card = create_card(
        &mut *store.lock_conn()?,
        &list_id,
        &card,
        index,
        now_millis(),
    )?;
    notify(&app, true);
    Ok(card)
}

#[tauri::command(async)]
pub fn ideas_card_update(
    app: AppHandle,
    store: State<'_, SessionStore>,
    card: IdeaCardInput,
) -> Result<IdeaCard, String> {
    let card = update_card(&mut *store.lock_conn()?, &card, now_millis())?;
    notify(&app, true);
    Ok(card)
}

#[tauri::command(async)]
pub fn ideas_card_move(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
    list_id: String,
    index: usize,
) -> Result<(), String> {
    let crossed = move_card(&mut *store.lock_conn()?, &id, &list_id, index, now_millis())?;
    // Another board drops the card's labels, which its embedded text carries.
    notify(&app, crossed);
    Ok(())
}

#[tauri::command(async)]
pub fn ideas_card_delete(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
) -> Result<(), String> {
    delete_card(&mut *store.lock_conn()?, &id)?;
    notify(&app, true);
    Ok(())
}

/// Undo for a deletion: the card comes back with its identity and times.
#[tauri::command(async)]
pub fn ideas_card_restore(
    app: AppHandle,
    store: State<'_, SessionStore>,
    card: IdeaCard,
    index: usize,
) -> Result<(), String> {
    restore_card(&mut *store.lock_conn()?, &card, index)?;
    notify(&app, true);
    Ok(())
}

#[tauri::command(async)]
pub fn ideas_label_save(
    app: AppHandle,
    store: State<'_, SessionStore>,
    board_id: String,
    label: IdeaLabel,
) -> Result<IdeaLabel, String> {
    let label = save_label(&mut *store.lock_conn()?, &board_id, &label, now_millis())?;
    notify(&app, true);
    Ok(label)
}

#[tauri::command(async)]
pub fn ideas_label_delete(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
) -> Result<(), String> {
    delete_label(&mut *store.lock_conn()?, &id)?;
    notify(&app, true);
    Ok(())
}

/// Ranks every card against `query`: words that appear in the card, fused
/// with meaning when semantic search is set up. Works without it.
#[tauri::command]
pub async fn ideas_search(
    app: AppHandle,
    query: String,
    limit: Option<usize>,
) -> Result<IdeaSearchResult, String> {
    let limit = limit.unwrap_or(20).clamp(1, 100);
    tauri::async_runtime::spawn_blocking(move || search(&app, &query, limit))
        .await
        .map_err(|e| e.to_string())?
}

fn search(app: &AppHandle, query: &str, limit: usize) -> Result<IdeaSearchResult, String> {
    let cards = {
        let store = app.state::<SessionStore>();
        let mut conn = store.lock_conn()?;
        all_cards(&mut conn)?
    };
    let query = query.trim();
    if query.is_empty() {
        return Ok(IdeaSearchResult {
            hits: Vec::new(),
            semantic: "off",
            note: None,
        });
    }
    let words = word_ranking(&cards, query);
    let (semantic, ranked, note) = match crate::semantic_index::rank_documents(
        app,
        IDEAS_CORPUS,
        IDEAS_SCOPE,
        &scrub_text(app, query),
        limit * 2,
    ) {
        Ok(Some(ranked)) => ("on", ranked, None),
        Ok(None) => ("off", Vec::new(), None),
        Err(error) => (
            "unavailable",
            Vec::new(),
            Some(format!(
                "Search by meaning is unavailable ({error}); showing word matches only."
            )),
        ),
    };
    Ok(IdeaSearchResult {
        hits: fuse(&cards, &words, &ranked, limit),
        semantic,
        note,
    })
}
