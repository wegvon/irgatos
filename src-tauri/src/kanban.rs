use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::session_store::{now_millis, validate_id, SessionStore};

mod agent;
mod boards;
mod cards;
mod columns;
mod normalize;
mod sessions;
#[cfg(test)]
mod tests;

pub(crate) use agent::*;
use boards::*;
use cards::*;
use columns::*;
use normalize::*;
use sessions::*;

pub(crate) const CHANGED: &str = "irgat:kanban-changed";
/// Emitted after every successful write, for the windows that follow boards
/// the user does not have open.
pub const KANBAN_CHANGED_EVENT: &str = "kanban:changed";
const DEFAULT_COLUMNS: [&str; 4] = ["Backlog", "In progress", "Review", "Done"];
/// A board the user or an agent made for itself, with no project behind it.
const CUSTOM_BOARD_COLUMNS: [&str; 3] = ["To Do", "In Progress", "Done"];
/// Virtual board keys: `board:<slug>`, stored like a project but never a path.
const CUSTOM_BOARD_PREFIX: &str = "board:";
/// Where a projectless Irgat files its work when it names no board.
const DEFAULT_CUSTOM_BOARD: &str = "board:general";
const CARD_TITLE_MAX: usize = 200;
const BOARD_TITLE_MAX: usize = 80;
const CUSTOM_SLUG_MAX: usize = 48;
const COLUMN_TITLE_MAX: usize = 60;
const NOTES_MAX: usize = 100_000;
const LABEL_MAX: usize = 32;
const LABELS_MAX: usize = 3;
const COLUMNS_MAX: usize = 24;
/// A card's brief is a small JSON object agents keep current.
const BRIEF_MAX: usize = 8_000;
const BLOCKERS_MAX: usize = 12;
/// How far up a parent chain may reach; deeper is treated as a loop.
const PARENT_DEPTH_MAX: usize = 16;
const PROJECT_MAX: usize = 4096;
const PRIORITIES: [&str; 4] = ["low", "normal", "high", "urgent"];
const CHECKLIST_MAX: usize = 50;
const CHECKLIST_TEXT_MAX: usize = 500;
const ASSIGNEE_MAX: usize = 128;
/// Notes are cut this short in a list; `kanban.read` returns them whole.
const LIST_NOTES_PREVIEW: usize = 400;
/// Cards an agent filed carry this prefix, which is also what lets
/// `kanban.delete` tell an agent's own card from the user's.
const AGENT_CARD_PREFIX: &str = "app-";
const SESSION_STATUSES: [&str; 6] = [
    "running",
    "needs-input",
    "finished",
    "failed",
    "stopped",
    "draft",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KanbanBoard {
    pub id: String,
    pub project: String,
    /// What the board is called: its own name, or its project's folder name.
    pub title: String,
    /// True for a board the user or an agent made, which has no project.
    pub is_custom: bool,
    pub columns: Vec<KanbanColumn>,
    pub created_at: i64,
}

/// The board a window opens.
pub type Board = KanbanBoard;

/// One line of the board list the windows and the agents read.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardSummary {
    pub id: String,
    pub project: String,
    pub title: String,
    pub is_custom: bool,
    /// Cards that are not archived.
    pub card_count: usize,
    /// Those of them that are not in a Done column.
    pub open_count: usize,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KanbanColumn {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub cards: Vec<KanbanCard>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// One line of a card's checklist.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChecklistItem {
    /// Filled in when the caller leaves it out.
    #[serde(default)]
    pub id: String,
    pub text: String,
    #[serde(default)]
    pub done: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KanbanCard {
    pub id: String,
    pub column_id: String,
    pub title: String,
    pub notes: String,
    pub labels: Vec<String>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub session: Option<KanbanCardSession>,
    /// Present on cards the board filed for their session by itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_title: Option<String>,
    /// The card this one is a sub-task of, on the same board.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    /// Cards on the same board that must be done before this one starts.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blocked_by: Vec<String>,
    /// JSON object with the goal, where things stand, open questions and
    /// assumptions; written by agents, read by the board.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brief: Option<String>,
    /// The Irgat this card is for, by id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assignee_irgat_id: Option<String>,
    /// `low`, `normal`, `high` or `urgent`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<String>,
    /// When the card is due, in Unix milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub checklist: Vec<ChecklistItem>,
    /// Archived cards stay in the database but leave the board.
    #[serde(default)]
    pub archived: bool,
}

/// The agent session a card is linked to. `status` is the last state the app
/// saw, so a card can show it before the session is loaded again.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KanbanCardSession {
    pub id: String,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub harness: Option<String>,
    /// False until the session has been saved, or after it was deleted.
    #[serde(default)]
    pub saved: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KanbanSessionLink {
    pub session_id: String,
    pub card_id: String,
    pub project: String,
    pub status: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KanbanCardInput {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub labels: Vec<String>,
    /// Unset leaves the field as it was; an empty name, `""` for the
    /// priority and `0` for the due date clear it.
    #[serde(default)]
    pub assignee_irgat_id: Option<String>,
    #[serde(default)]
    pub priority: Option<String>,
    #[serde(default)]
    pub due_at: Option<i64>,
    /// Unset leaves the checklist as it was; an empty list clears it.
    #[serde(default)]
    pub checklist: Option<Vec<ChecklistItem>>,
    #[serde(default)]
    pub archived: Option<bool>,
}

/// One session the board should show. Live sessions report their state; the
/// rest are read from their saved transcript.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KanbanSessionSync {
    pub session_id: String,
    pub title: String,
    #[serde(default)]
    pub status: Option<String>,
    /// Only file a missing card: a saved transcript can lag a live session,
    /// so it never moves a card or touches a dismissal.
    #[serde(default)]
    pub backfill: bool,
    /// The user asked for this card, which overrides an earlier dismissal.
    #[serde(default)]
    pub force: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ChangedPayload {
    project: String,
}

/// The `kanban.*` actions the app answers itself, for any agent turn started
/// in Irgatos — a 24/7 background or habit run with no window included, which
/// is what lets an Infra or Asistan Irgat keep the board without a project.
pub const AGENT_ACTIONS: [&str; 8] = [
    "kanban.boards",
    "kanban.list",
    "kanban.read",
    "kanban.add",
    "kanban.update",
    "kanban.move",
    "kanban.done",
    "kanban.delete",
];

pub(crate) fn ensure_tables(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS kanban_boards (
           id TEXT PRIMARY KEY,
           project TEXT NOT NULL UNIQUE,
           title TEXT,
           created_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS kanban_columns (
           id TEXT PRIMARY KEY,
           board_id TEXT NOT NULL REFERENCES kanban_boards(id) ON DELETE CASCADE,
           title TEXT NOT NULL,
           position INTEGER NOT NULL,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS kanban_columns_board
           ON kanban_columns (board_id, position);
         CREATE TABLE IF NOT EXISTS kanban_cards (
           id TEXT PRIMARY KEY,
           column_id TEXT NOT NULL REFERENCES kanban_columns(id) ON DELETE CASCADE,
           title TEXT NOT NULL,
           notes TEXT NOT NULL DEFAULT '',
           labels_json TEXT NOT NULL DEFAULT '[]',
           position INTEGER NOT NULL,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS kanban_cards_column
           ON kanban_cards (column_id, position);",
    )?;
    // A board the user or an agent made carries its own name.
    ensure_board_column(conn, "title", "TEXT")?;
    ensure_card_column(conn, "session_id", "TEXT")?;
    ensure_card_column(conn, "session_status", "TEXT")?;
    // Set on cards the board filed for a session: the title it last wrote, so
    // a title the user typed is never replaced.
    ensure_card_column(conn, "auto_title", "TEXT")?;
    // Sub-tasks, ordering between cards, and the agents' brief.
    ensure_card_column(conn, "parent_id", "TEXT")?;
    ensure_card_column(conn, "blocked_by_json", "TEXT")?;
    ensure_card_column(conn, "brief", "TEXT")?;
    // An employee-ready card: who it is for, how urgent, when it is due, what
    // it takes, and whether it left the board.
    ensure_card_column(conn, "assignee_irgat_id", "TEXT")?;
    ensure_card_column(conn, "priority", "TEXT")?;
    ensure_card_column(conn, "due_at", "INTEGER")?;
    ensure_card_column(conn, "checklist_json", "TEXT")?;
    ensure_card_column(conn, "archived", "INTEGER NOT NULL DEFAULT 0")?;
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS kanban_cards_session
           ON kanban_cards (session_id) WHERE session_id IS NOT NULL;
         CREATE INDEX IF NOT EXISTS kanban_cards_assignee
           ON kanban_cards (assignee_irgat_id) WHERE assignee_irgat_id IS NOT NULL;
         CREATE TABLE IF NOT EXISTS kanban_session_dismissals (
           session_id TEXT PRIMARY KEY,
           status TEXT,
           dismissed_at INTEGER NOT NULL
         );",
    )
}

fn ensure_board_column(conn: &Connection, column: &str, decl: &str) -> rusqlite::Result<()> {
    let present: i64 = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('kanban_boards') WHERE name = ?1",
        [column],
        |row| row.get(0),
    )?;
    if present == 0 {
        conn.execute(
            &format!("ALTER TABLE kanban_boards ADD COLUMN {column} {decl}"),
            [],
        )?;
    }
    Ok(())
}

fn ensure_card_column(conn: &Connection, column: &str, decl: &str) -> rusqlite::Result<()> {
    let present: i64 = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('kanban_cards') WHERE name = ?1",
        [column],
        |row| row.get(0),
    )?;
    if present == 0 {
        conn.execute(
            &format!("ALTER TABLE kanban_cards ADD COLUMN {column} {decl}"),
            [],
        )?;
    }
    Ok(())
}

#[tauri::command(async)]
pub fn kanban_board(
    store: State<'_, SessionStore>,
    project: String,
    include_archived: Option<bool>,
) -> Result<Board, String> {
    let mut conn = store.lock_conn()?;
    load_board_with(&mut conn, &project, include_archived.unwrap_or(false))
}

#[tauri::command(async)]
pub fn kanban_boards_list(store: State<'_, SessionStore>) -> Result<Vec<BoardSummary>, String> {
    let conn = store.lock_conn()?;
    list_boards(&conn)
}

#[tauri::command(async)]
pub fn kanban_board_create(
    app: AppHandle,
    store: State<'_, SessionStore>,
    title: String,
    key: Option<String>,
) -> Result<Board, String> {
    let mut conn = store.lock_conn()?;
    let board = create_board(&mut conn, &title, key.as_deref(), now_millis())?;
    drop(conn);
    let _ = app.emit(KANBAN_CHANGED_EVENT, ());
    Ok(board)
}

#[tauri::command(async)]
pub fn kanban_board_delete(
    app: AppHandle,
    store: State<'_, SessionStore>,
    project: String,
) -> Result<(), String> {
    let mut conn = store.lock_conn()?;
    delete_board(&mut conn, &project)?;
    drop(conn);
    let _ = app.emit(KANBAN_CHANGED_EVENT, ());
    Ok(())
}

/// Renames a board when the project it belongs to is renamed, so the board
/// follows the folder instead of being orphaned under the old path.
#[tauri::command(async)]
pub fn kanban_rename_project(
    app: AppHandle,
    store: State<'_, SessionStore>,
    old_project: String,
    new_project: String,
) -> Result<(), String> {
    let conn = store.lock_conn()?;
    let renamed = rename_project(&conn, &old_project, &new_project)?;
    drop(conn);
    if renamed {
        let _ = app.emit(KANBAN_CHANGED_EVENT, ());
    }
    Ok(())
}

#[tauri::command(async)]
pub fn kanban_card_create(
    app: AppHandle,
    store: State<'_, SessionStore>,
    column_id: String,
    card: KanbanCardInput,
    index: Option<usize>,
) -> Result<KanbanCard, String> {
    let mut conn = store.lock_conn()?;
    let created = create_card(&mut conn, &column_id, &card, index, now_millis())?;
    notify_column(&app, &conn, &created.column_id);
    Ok(created)
}

#[tauri::command(async)]
pub fn kanban_card_update(
    app: AppHandle,
    store: State<'_, SessionStore>,
    card: KanbanCardInput,
) -> Result<KanbanCard, String> {
    let conn = store.lock_conn()?;
    let updated = update_card(&conn, &card, now_millis())?;
    notify_column(&app, &conn, &updated.column_id);
    Ok(updated)
}

/// Sets just the employee fields of a card, leaving its text alone. Each
/// `None` keeps what the card already has; an empty name, `""` for the
/// priority and `0` for the due date clear them, and an empty checklist list
/// clears the checklist.
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
pub fn kanban_card_set_meta(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
    assignee_irgat_id: Option<String>,
    priority: Option<String>,
    due_at: Option<i64>,
    checklist: Option<Vec<ChecklistItem>>,
    archived: Option<bool>,
) -> Result<KanbanCard, String> {
    let conn = store.lock_conn()?;
    let updated = set_card_meta(
        &conn,
        &id,
        assignee_irgat_id.as_deref(),
        priority.as_deref(),
        due_at,
        checklist.as_deref(),
        archived,
        now_millis(),
    )?;
    notify_column(&app, &conn, &updated.column_id);
    Ok(updated)
}

#[tauri::command(async)]
pub fn kanban_card_move(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
    column_id: String,
    index: usize,
) -> Result<(), String> {
    let mut conn = store.lock_conn()?;
    move_card(&mut conn, &id, &column_id, index, now_millis())?;
    notify_column(&app, &conn, &column_id);
    Ok(())
}

#[tauri::command(async)]
pub fn kanban_card_delete(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
) -> Result<(), String> {
    let mut conn = store.lock_conn()?;
    let project = card_project(&conn, &id)?;
    delete_card(&mut conn, &id)?;
    notify(&app, project);
    Ok(())
}

#[tauri::command(async)]
pub fn kanban_card_restore(
    app: AppHandle,
    store: State<'_, SessionStore>,
    card: KanbanCard,
    index: usize,
) -> Result<KanbanCard, String> {
    let mut conn = store.lock_conn()?;
    let restored = restore_card(&mut conn, &card, index)?;
    notify_column(&app, &conn, &restored.column_id);
    Ok(restored)
}

#[tauri::command(async)]
pub fn kanban_card_relate(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
    parent_id: Option<String>,
    blocked_by: Vec<String>,
) -> Result<KanbanCard, String> {
    let conn = store.lock_conn()?;
    let updated = relate_card(&conn, &id, parent_id.as_deref(), &blocked_by, now_millis())?;
    notify_column(&app, &conn, &updated.column_id);
    Ok(updated)
}

#[tauri::command(async)]
pub fn kanban_card_brief(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
    brief: Option<String>,
) -> Result<KanbanCard, String> {
    let conn = store.lock_conn()?;
    let updated = set_card_brief(&conn, &id, brief.as_deref(), now_millis())?;
    notify_column(&app, &conn, &updated.column_id);
    Ok(updated)
}

#[tauri::command(async)]
pub fn kanban_column_create(
    app: AppHandle,
    store: State<'_, SessionStore>,
    board_id: String,
    id: String,
    title: String,
) -> Result<KanbanColumn, String> {
    let mut conn = store.lock_conn()?;
    let column = create_column(&mut conn, &board_id, &id, &title, now_millis())?;
    notify_column(&app, &conn, &column.id);
    Ok(column)
}

#[tauri::command(async)]
pub fn kanban_column_rename(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
    title: String,
) -> Result<(), String> {
    let conn = store.lock_conn()?;
    rename_column(&conn, &id, &title, now_millis())?;
    notify_column(&app, &conn, &id);
    Ok(())
}

#[tauri::command(async)]
pub fn kanban_column_move(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
    index: usize,
) -> Result<(), String> {
    let mut conn = store.lock_conn()?;
    move_column(&mut conn, &id, index)?;
    notify_column(&app, &conn, &id);
    Ok(())
}

#[tauri::command(async)]
pub fn kanban_column_delete(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
) -> Result<(), String> {
    let mut conn = store.lock_conn()?;
    let project = column_project(&conn, &id)?;
    delete_column(&mut conn, &id)?;
    notify(&app, project);
    Ok(())
}

#[tauri::command(async)]
pub fn kanban_column_restore(
    app: AppHandle,
    store: State<'_, SessionStore>,
    board_id: String,
    column: KanbanColumn,
    index: usize,
) -> Result<(), String> {
    let mut conn = store.lock_conn()?;
    restore_column(&mut conn, &board_id, &column, index)?;
    notify_column(&app, &conn, &column.id);
    Ok(())
}

#[tauri::command(async)]
pub fn kanban_card_link_session(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
    session_id: Option<String>,
) -> Result<KanbanCard, String> {
    let conn = store.lock_conn()?;
    let card = link_session(&conn, &id, session_id.as_deref(), now_millis())?;
    if let Some(session_id) = session_id.as_deref() {
        for project in absorb_auto_cards(&conn, session_id, &card.id)? {
            notify(&app, Some(project));
        }
    }
    notify_column(&app, &conn, &card.column_id);
    Ok(card)
}

#[tauri::command(async)]
pub fn kanban_sync_sessions(
    app: AppHandle,
    store: State<'_, SessionStore>,
    project: String,
    sessions: Vec<KanbanSessionSync>,
) -> Result<Vec<String>, String> {
    let mut conn = store.lock_conn()?;
    let changed = sync_sessions(&mut conn, &project, &sessions, now_millis())?;
    for project in &changed {
        notify(&app, Some(project.clone()));
    }
    Ok(changed)
}

#[tauri::command(async)]
pub fn kanban_session_status(
    app: AppHandle,
    store: State<'_, SessionStore>,
    session_id: String,
    status: String,
) -> Result<(), String> {
    let conn = store.lock_conn()?;
    for project in record_session_status(&conn, &session_id, &status)? {
        notify(&app, Some(project));
    }
    Ok(())
}

#[tauri::command(async)]
pub fn kanban_session_links(
    store: State<'_, SessionStore>,
) -> Result<Vec<KanbanSessionLink>, String> {
    let conn = store.lock_conn()?;
    session_links(&conn)
}

fn notify(app: &AppHandle, project: Option<String>) {
    if let Some(project) = project {
        let _ = app.emit(CHANGED, ChangedPayload { project });
    }
    // Every window, opened board or not, keeps its board list current.
    let _ = app.emit(KANBAN_CHANGED_EVENT, ());
}

fn notify_column(app: &AppHandle, conn: &Connection, column_id: &str) {
    notify(app, column_project(conn, column_id).ok().flatten());
}

fn sql(error: rusqlite::Error) -> String {
    error.to_string()
}
