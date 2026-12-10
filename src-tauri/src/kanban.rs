use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::session_store::{now_millis, validate_id, SessionStore};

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

/// A key is virtual when it names a board the user made instead of a folder.
fn is_custom_project(project: &str) -> bool {
    project
        .get(..CUSTOM_BOARD_PREFIX.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(CUSTOM_BOARD_PREFIX))
}

/// Folds Turkish letters into ASCII, so every board key is typeable and stays
/// the same however the title was typed.
fn fold_latin(text: &str) -> String {
    let mut folded = String::with_capacity(text.len());
    for character in text.chars() {
        let lowered = character.to_lowercase().next().unwrap_or(character);
        folded.push(match lowered {
            'ç' => 'c',
            'ğ' => 'g',
            'ı' | 'î' => 'i',
            'ö' => 'o',
            'ş' => 's',
            'ü' | 'û' => 'u',
            'â' => 'a',
            other => other,
        });
    }
    folded
}

/// The slug of a `board:<slug>` key: lower-case latin letters, digits and
/// single dashes.
fn custom_board_slug(text: &str) -> String {
    let mut slug = String::with_capacity(text.len());
    for character in fold_latin(text).chars() {
        if character.is_ascii_alphanumeric() {
            slug.push(character);
        } else if !slug.is_empty() && !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let slug: String = slug
        .trim_matches('-')
        .chars()
        .take(CUSTOM_SLUG_MAX)
        .collect();
    slug.trim_end_matches('-').to_string()
}

/// `server-hop` reads as "Server Hop" on the board.
fn title_from_key(project: &str) -> String {
    let slug = project.get(CUSTOM_BOARD_PREFIX.len()..).unwrap_or_default();
    let title = slug
        .split('-')
        .filter(|word| !word.is_empty())
        .map(|word| {
            let mut letters = word.chars();
            match letters.next() {
                Some(first) => first.to_uppercase().collect::<String>() + letters.as_str(),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ");
    if title.is_empty() {
        "Board".to_string()
    } else {
        title
    }
}

/// What a board is called on screen: the name it was given, or its folder.
fn project_title(project: &str, stored: &str) -> String {
    let stored = stored.trim();
    if !stored.is_empty() {
        return stored.to_string();
    }
    if is_custom_project(project) {
        return title_from_key(project);
    }
    std::path::Path::new(project)
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| project.to_string())
}

fn normalize_project(project: &str) -> Result<String, String> {
    let trimmed = project.trim();
    if trimmed.is_empty() || trimmed.len() > PROJECT_MAX {
        return Err("Choose a project for this board.".into());
    }
    // A board the user or an agent made lives under a key, never a folder.
    if is_custom_project(trimmed) {
        let slug = custom_board_slug(&trimmed[CUSTOM_BOARD_PREFIX.len()..]);
        if slug.is_empty() {
            return Err("Name the board with letters or digits.".into());
        }
        return Ok(format!("{CUSTOM_BOARD_PREFIX}{slug}"));
    }
    let trimmed = if trimmed.len() > 1 {
        trimmed.trim_end_matches(['/', '\\'])
    } else {
        trimmed
    };
    if trimmed.is_empty() {
        return Err("Choose a project for this board.".into());
    }
    Ok(trimmed.to_string())
}

/// The stored form of a project key, refusing one a board could not carry.
fn validate_project(project: &str) -> Result<String, String> {
    let normalized = normalize_project(project)?;
    if normalized.chars().any(char::is_control) {
        return Err("That is not a usable board name.".into());
    }
    Ok(normalized)
}

/// The project a chat works in, when `cwd` names one. A 24/7 run and an ops
/// Irgat report an empty folder, `~` or the home directory instead.
fn project_from_cwd(cwd: &str) -> Option<String> {
    let trimmed = cwd.trim();
    let trimmed = if trimmed.len() > 1 {
        trimmed.trim_end_matches(['/', '\\'])
    } else {
        trimmed
    };
    if trimmed.is_empty() || trimmed == "~" || trimmed == "/" {
        return None;
    }
    let home = crate::fs::expand_home("~");
    let home = home.to_string_lossy();
    let home = home.trim_end_matches(['/', '\\']);
    if !home.is_empty() && trimmed.eq_ignore_ascii_case(home) {
        return None;
    }
    Some(trimmed.to_string())
}

fn normalize_board_title(title: &str) -> Result<String, String> {
    let single_line = title.split_whitespace().collect::<Vec<_>>().join(" ");
    let sliced: String = single_line.chars().take(BOARD_TITLE_MAX).collect();
    let sliced = sliced.trim();
    if sliced.is_empty() {
        return Err("Name the board first.".into());
    }
    Ok(sliced.to_string())
}

fn normalize_card_title(title: &str) -> String {
    let single_line = title.split_whitespace().collect::<Vec<_>>().join(" ");
    let sliced: String = single_line.chars().take(CARD_TITLE_MAX).collect();
    let sliced = sliced.trim();
    if sliced.is_empty() {
        "Untitled".into()
    } else {
        sliced.to_string()
    }
}

fn normalize_column_title(title: &str) -> Result<String, String> {
    let single_line = title.split_whitespace().collect::<Vec<_>>().join(" ");
    let sliced: String = single_line.chars().take(COLUMN_TITLE_MAX).collect();
    let sliced = sliced.trim();
    if sliced.is_empty() {
        return Err("Name the column first.".into());
    }
    Ok(sliced.to_string())
}

fn normalize_notes(notes: &str) -> Result<String, String> {
    if notes.len() > NOTES_MAX {
        return Err("Card notes are too long.".into());
    }
    Ok(notes.replace("\r\n", "\n").replace('\r', "\n"))
}

fn normalize_labels(labels: &[String]) -> Vec<String> {
    let mut normalized = Vec::new();
    for input in labels {
        let label = input
            .trim()
            .trim_start_matches('#')
            .split_whitespace()
            .collect::<Vec<_>>()
            .join("-")
            .to_lowercase();
        let label: String = label.chars().take(LABEL_MAX).collect();
        let label = label.trim_end_matches('-').to_string();
        if label.is_empty() || normalized.contains(&label) {
            continue;
        }
        normalized.push(label);
        if normalized.len() == LABELS_MAX {
            break;
        }
    }
    normalized
}

fn normalize_assignee(value: &str) -> Result<Option<String>, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > ASSIGNEE_MAX || trimmed.chars().any(char::is_control) {
        return Err("That is not a usable Irgat name.".into());
    }
    Ok(Some(trimmed.to_string()))
}

/// `low`, `normal`, `high` or `urgent`; an empty name or `none` clears it.
fn normalize_priority(value: &str) -> Result<Option<String>, String> {
    let lowered = value.trim().to_lowercase();
    if lowered.is_empty() || lowered == "none" {
        return Ok(None);
    }
    if !PRIORITIES.contains(&lowered.as_str()) {
        return Err(format!("Priority is one of {}.", PRIORITIES.join(", ")));
    }
    Ok(Some(lowered))
}

/// A due date is Unix milliseconds; zero or a negative one clears it.
fn normalize_due_at(due_at: i64) -> Option<i64> {
    (due_at > 0).then_some(due_at)
}

fn normalize_checklist(items: &[ChecklistItem]) -> Result<Vec<ChecklistItem>, String> {
    if items.len() > CHECKLIST_MAX {
        return Err(format!("A checklist can have up to {CHECKLIST_MAX} items."));
    }
    let mut normalized = Vec::with_capacity(items.len());
    for item in items {
        let text = item.text.replace("\r\n", "\n").replace('\r', "\n");
        let text = text.trim();
        if text.is_empty() {
            return Err("Checklist items need text.".into());
        }
        let text: String = text.chars().take(CHECKLIST_TEXT_MAX).collect();
        let id = item.id.trim();
        let id = if id.is_empty() {
            uuid::Uuid::new_v4().to_string()
        } else {
            validate_id(id, "checklist item")?;
            id.to_string()
        };
        normalized.push(ChecklistItem {
            id,
            text,
            done: item.done,
        });
    }
    Ok(normalized)
}

fn checklist_json(items: &[ChecklistItem]) -> Result<Option<String>, String> {
    if items.is_empty() {
        return Ok(None);
    }
    serde_json::to_string(items)
        .map(Some)
        .map_err(|error| error.to_string())
}

/// The employee fields of a card, resolved: every one holds what the card
/// should have after the write.
#[derive(Debug, Clone, PartialEq)]
struct CardMeta {
    assignee_irgat_id: Option<String>,
    priority: Option<String>,
    due_at: Option<i64>,
    checklist: Vec<ChecklistItem>,
    archived: bool,
}

impl CardMeta {
    fn of(card: &KanbanCard) -> Self {
        Self {
            assignee_irgat_id: card.assignee_irgat_id.clone(),
            priority: card.priority.clone(),
            due_at: card.due_at,
            checklist: card.checklist.clone(),
            archived: card.archived,
        }
    }
}

/// Applies whichever employee fields `input` carries, keeping the rest.
fn meta_from_input(card: &KanbanCard, input: &KanbanCardInput) -> Result<CardMeta, String> {
    let mut meta = CardMeta::of(card);
    if let Some(assignee) = input.assignee_irgat_id.as_deref() {
        meta.assignee_irgat_id = normalize_assignee(assignee)?;
    }
    if let Some(priority) = input.priority.as_deref() {
        meta.priority = normalize_priority(priority)?;
    }
    if let Some(due_at) = input.due_at {
        meta.due_at = normalize_due_at(due_at);
    }
    if let Some(checklist) = input.checklist.as_deref() {
        meta.checklist = normalize_checklist(checklist)?;
    }
    if let Some(archived) = input.archived {
        meta.archived = archived;
    }
    Ok(meta)
}

fn column_project(conn: &Connection, column_id: &str) -> Result<Option<String>, String> {
    conn.query_row(
        "SELECT b.project FROM kanban_columns c
         JOIN kanban_boards b ON b.id = c.board_id
         WHERE c.id = ?1",
        [column_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(sql)
}

fn card_project(conn: &Connection, card_id: &str) -> Result<Option<String>, String> {
    conn.query_row(
        "SELECT b.project FROM kanban_cards k
         JOIN kanban_columns c ON c.id = k.column_id
         JOIN kanban_boards b ON b.id = c.board_id
         WHERE k.id = ?1",
        [card_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(sql)
}

fn column_board(conn: &Connection, column_id: &str) -> Result<String, String> {
    conn.query_row(
        "SELECT board_id FROM kanban_columns WHERE id = ?1",
        [column_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(sql)?
    .ok_or_else(|| "This column no longer exists.".to_string())
}

/// The board for `project`, created with the default columns on first use.
/// With `include_archived` the archived cards are read too, each one still
/// flagged, so the board can show or hide it.
pub(crate) fn load_board_with(
    conn: &mut Connection,
    project: &str,
    include_archived: bool,
) -> Result<KanbanBoard, String> {
    let project = normalize_project(project)?;
    let tx = conn.transaction().map_err(sql)?;
    ensure_board(&tx, &project)?;
    tx.commit().map_err(sql)?;
    read_board(conn, &project, include_archived)
}

/// The board stored for `project`; an error when it was deleted meanwhile.
fn read_board(
    conn: &Connection,
    project: &str,
    include_archived: bool,
) -> Result<KanbanBoard, String> {
    let (id, title, created_at): (String, String, i64) = conn
        .query_row(
            "SELECT id, IFNULL(title, ''), created_at FROM kanban_boards WHERE project = ?1",
            [project],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(sql)?
        .ok_or_else(|| "This board no longer exists.".to_string())?;
    let columns = read_columns(conn, &id, include_archived).map_err(sql)?;
    Ok(KanbanBoard {
        id,
        project: project.to_string(),
        title: project_title(project, &title),
        is_custom: is_custom_project(project),
        columns,
        created_at,
    })
}

/// Id and creation time of the board for a normalized `project`.
fn ensure_board(conn: &Connection, project: &str) -> Result<(String, i64), String> {
    ensure_board_titled(conn, project, None)
}

/// [`ensure_board`] for a board that should carry a name, as custom boards do.
fn ensure_board_titled(
    conn: &Connection,
    project: &str,
    title: Option<&str>,
) -> Result<(String, i64), String> {
    let existing: Option<(String, i64)> = conn
        .query_row(
            "SELECT id, created_at FROM kanban_boards WHERE project = ?1",
            [project],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(sql)?;
    if let Some(board) = existing {
        return Ok(board);
    }
    insert_board(conn, project, title, now_millis())
}

/// Writes a board and its first columns, choosing them for what it is.
fn insert_board(
    conn: &Connection,
    project: &str,
    title: Option<&str>,
    now: i64,
) -> Result<(String, i64), String> {
    let custom = is_custom_project(project);
    let id = uuid::Uuid::new_v4().to_string();
    let title = match (custom, title) {
        (true, Some(title)) => Some(title.to_string()),
        (true, None) => Some(title_from_key(project)),
        (false, _) => None,
    };
    conn.execute(
        "INSERT INTO kanban_boards (id, project, title, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![id, project, title, now],
    )
    .map_err(sql)?;
    let columns: &[&str] = if custom {
        &CUSTOM_BOARD_COLUMNS
    } else {
        &DEFAULT_COLUMNS
    };
    for (position, title) in columns.iter().enumerate() {
        conn.execute(
            "INSERT INTO kanban_columns (id, board_id, title, position, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
            params![
                uuid::Uuid::new_v4().to_string(),
                id,
                title,
                position as i64,
                now
            ],
        )
        .map_err(sql)?;
    }
    Ok((id, now))
}

fn board_id_for(conn: &Connection, project: &str) -> Result<Option<String>, String> {
    conn.query_row(
        "SELECT id FROM kanban_boards WHERE project = ?1",
        [project],
        |row| row.get(0),
    )
    .optional()
    .map_err(sql)
}

/// The board an agent or a window asked for, made with the columns a board of
/// its kind starts with.
fn ensure_custom_board(conn: &Connection, project: &str) -> Result<String, String> {
    Ok(ensure_board_titled(conn, project, None)?.0)
}

/// Every board, newest first: the custom ones an Irgat keeps and the ones in
/// the user's project folders.
fn list_boards(conn: &Connection) -> Result<Vec<BoardSummary>, String> {
    let base = conn
        .prepare("SELECT id, project, IFNULL(title, ''), created_at FROM kanban_boards")
        .map_err(sql)?
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })
        .map_err(sql)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql)?;
    let cards: Vec<(String, String, i64, bool)> = conn
        .prepare(
            "SELECT c.board_id, c.title, k.updated_at, k.archived
             FROM kanban_columns c JOIN kanban_cards k ON k.column_id = c.id",
        )
        .map_err(sql)?
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)? != 0,
            ))
        })
        .map_err(sql)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql)?;
    let done = status_column_titles("finished");
    let mut boards: Vec<BoardSummary> = base
        .into_iter()
        .map(|(id, project, title, created_at)| {
            let mut summary = BoardSummary {
                id: id.clone(),
                project: project.clone(),
                title: project_title(&project, &title),
                is_custom: is_custom_project(&project),
                card_count: 0,
                open_count: 0,
                updated_at: created_at,
            };
            for (board_id, column, updated_at, archived) in &cards {
                if *board_id != id {
                    continue;
                }
                summary.updated_at = summary.updated_at.max(*updated_at);
                if *archived {
                    continue;
                }
                summary.card_count += 1;
                if !done.contains(&column.trim().to_lowercase().as_str()) {
                    summary.open_count += 1;
                }
            }
            summary
        })
        .collect();
    boards.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
            .then_with(|| a.project.cmp(&b.project))
    });
    Ok(boards)
}

/// A custom board of the user's own, with the columns a new board starts with.
pub(crate) fn create_board(
    conn: &mut Connection,
    title: &str,
    key: Option<&str>,
    now: i64,
) -> Result<KanbanBoard, String> {
    let title = normalize_board_title(title)?;
    let slug = match key.map(str::trim).filter(|key| !key.is_empty()) {
        Some(key) => custom_board_slug(key.trim_start_matches("board:")),
        None => custom_board_slug(&title),
    };
    if slug.is_empty() {
        return Err("Name the board with letters or digits.".into());
    }
    let tx = conn.transaction().map_err(sql)?;
    let project = unique_custom_project(&tx, &slug)?;
    let (id, created_at) = insert_board(&tx, &project, Some(&title), now)?;
    let columns = read_columns(&tx, &id, false).map_err(sql)?;
    tx.commit().map_err(sql)?;
    Ok(KanbanBoard {
        id,
        project,
        title,
        is_custom: true,
        columns,
        created_at,
    })
}

/// `board:<slug>`, or the first free `board:<slug>-2`, `-3`… after it.
fn unique_custom_project(conn: &Connection, slug: &str) -> Result<String, String> {
    let mut candidate = format!("{CUSTOM_BOARD_PREFIX}{slug}");
    let mut attempt = 2;
    while board_id_for(conn, &candidate)?.is_some() {
        candidate = format!("{CUSTOM_BOARD_PREFIX}{slug}-{attempt}");
        attempt += 1;
        if attempt > 1000 {
            return Err("Too many boards with that name.".into());
        }
    }
    Ok(candidate)
}

/// Deletes a board and everything on it. Only a board the user made can go,
/// and a project's board only while it is empty: an Irgat may not wipe a
/// project's work.
pub(crate) fn delete_board(conn: &mut Connection, project: &str) -> Result<(), String> {
    let project = validate_project(project)?;
    let tx = conn.transaction().map_err(sql)?;
    let Some(board_id) = board_id_for(&tx, &project)? else {
        return Ok(());
    };
    if !is_custom_project(&project) {
        let cards: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM kanban_cards k
                 JOIN kanban_columns c ON c.id = k.column_id WHERE c.board_id = ?1",
                [&board_id],
                |row| row.get(0),
            )
            .map_err(sql)?;
        if cards > 0 {
            return Err("Only an empty project board can be deleted here.".into());
        }
    }
    dismiss_board_sessions(&tx, &board_id)?;
    tx.execute("DELETE FROM kanban_boards WHERE id = ?1", [&board_id])
        .map_err(sql)?;
    tx.commit().map_err(sql)
}

/// Forgets every session a board's cards were filed for, so syncing does not
/// file them again after the cards go.
fn dismiss_board_sessions(conn: &Connection, board_id: &str) -> Result<(), String> {
    let sessions = conn
        .prepare(
            "SELECT k.session_id, k.session_status FROM kanban_cards k
             JOIN kanban_columns c ON c.id = k.column_id
             WHERE c.board_id = ?1 AND k.session_id IS NOT NULL",
        )
        .map_err(sql)?
        .query_map([board_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })
        .map_err(sql)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql)?;
    for (session_id, status) in sessions {
        dismiss_session(conn, &session_id, status.as_deref())?;
    }
    Ok(())
}

/// Moves a board's key with its project folder. Renaming onto a board that
/// already exists changes nothing, so two projects never share a board.
pub(crate) fn rename_project(
    conn: &Connection,
    old_project: &str,
    new_project: &str,
) -> Result<bool, String> {
    let old_project = normalize_project(old_project)?;
    let new_project = normalize_project(new_project)?;
    if old_project == new_project {
        return Ok(false);
    }
    let Some(board_id) = board_id_for(conn, &old_project)? else {
        return Ok(false);
    };
    if board_id_for(conn, &new_project)?.is_some() {
        return Ok(false);
    }
    let changed = conn
        .execute(
            "UPDATE kanban_boards SET project = ?1 WHERE id = ?2",
            params![new_project, board_id],
        )
        .map_err(sql)?;
    Ok(changed > 0)
}

fn read_columns(
    conn: &Connection,
    board_id: &str,
    include_archived: bool,
) -> rusqlite::Result<Vec<KanbanColumn>> {
    let mut columns = conn
        .prepare(
            "SELECT id, title, created_at, updated_at FROM kanban_columns
             WHERE board_id = ?1 ORDER BY position, created_at, id",
        )?
        .query_map([board_id], |row| {
            Ok(KanbanColumn {
                id: row.get(0)?,
                title: row.get(1)?,
                cards: Vec::new(),
                created_at: row.get(2)?,
                updated_at: row.get(3)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let archived = if include_archived {
        ""
    } else {
        "AND k.archived = 0"
    };
    let mut statement = conn.prepare(&format!(
        "{CARD_SELECT} WHERE k.column_id = ?1 {archived} ORDER BY k.position, k.created_at, k.id"
    ))?;
    for column in &mut columns {
        column.cards = statement
            .query_map([&column.id], read_card)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
    }
    Ok(columns)
}

const CARD_SELECT: &str = "SELECT k.id, k.column_id, k.title, k.notes, k.labels_json,
       k.created_at, k.updated_at, k.session_id, k.session_status,
       s.title, s.harness, s.id IS NOT NULL, k.auto_title,
       k.parent_id, k.blocked_by_json, k.brief,
       k.assignee_irgat_id, k.priority, k.due_at, k.checklist_json, k.archived
     FROM kanban_cards k LEFT JOIN sessions s ON s.id = k.session_id";

fn read_card(row: &rusqlite::Row<'_>) -> rusqlite::Result<KanbanCard> {
    let labels_json: String = row.get(4)?;
    let session_id: Option<String> = row.get(7)?;
    Ok(KanbanCard {
        id: row.get(0)?,
        column_id: row.get(1)?,
        title: row.get(2)?,
        notes: row.get(3)?,
        labels: serde_json::from_str(&labels_json).unwrap_or_default(),
        created_at: row.get(5)?,
        updated_at: row.get(6)?,
        session: match session_id {
            Some(id) => Some(KanbanCardSession {
                id,
                status: row.get(8)?,
                title: row.get(9)?,
                harness: row.get(10)?,
                saved: row.get(11)?,
            }),
            None => None,
        },
        auto_title: row.get(12)?,
        parent_id: row.get(13)?,
        blocked_by: row
            .get::<_, Option<String>>(14)?
            .and_then(|json| serde_json::from_str(&json).ok())
            .unwrap_or_default(),
        brief: row.get(15)?,
        assignee_irgat_id: row.get(16)?,
        priority: row.get(17)?,
        due_at: row.get(18)?,
        checklist: row
            .get::<_, Option<String>>(19)?
            .and_then(|json| serde_json::from_str(&json).ok())
            .unwrap_or_default(),
        archived: row.get::<_, i64>(20)? != 0,
    })
}

fn get_card(conn: &Connection, id: &str) -> Result<KanbanCard, String> {
    optional_card(conn, id)?.ok_or_else(|| "This card no longer exists.".to_string())
}

fn optional_card(conn: &Connection, id: &str) -> Result<Option<KanbanCard>, String> {
    conn.query_row(&format!("{CARD_SELECT} WHERE k.id = ?1"), [id], read_card)
        .optional()
        .map_err(sql)
}

fn card_ids(conn: &Connection, column_id: &str, excluding: &str) -> rusqlite::Result<Vec<String>> {
    conn.prepare(
        "SELECT id FROM kanban_cards WHERE column_id = ?1 AND id != ?2
         ORDER BY position, created_at, id",
    )?
    .query_map(params![column_id, excluding], |row| row.get(0))?
    .collect()
}

fn write_card_positions(
    conn: &Connection,
    column_id: &str,
    ids: &[String],
) -> rusqlite::Result<()> {
    let mut statement =
        conn.prepare("UPDATE kanban_cards SET column_id = ?1, position = ?2 WHERE id = ?3")?;
    for (position, id) in ids.iter().enumerate() {
        statement.execute(params![column_id, position as i64, id])?;
    }
    Ok(())
}

fn labels_json(labels: &[String]) -> Result<String, String> {
    serde_json::to_string(labels).map_err(|error| error.to_string())
}

pub(crate) fn create_card(
    conn: &mut Connection,
    column_id: &str,
    input: &KanbanCardInput,
    index: Option<usize>,
    now: i64,
) -> Result<KanbanCard, String> {
    validate_id(&input.id, "card")?;
    validate_id(column_id, "column")?;
    let title = normalize_card_title(&input.title);
    let notes = normalize_notes(&input.notes)?;
    let labels = normalize_labels(&input.labels);
    let tx = conn.transaction().map_err(sql)?;
    column_board(&tx, column_id)?;
    tx.execute(
        "INSERT INTO kanban_cards (id, column_id, title, notes, labels_json, position, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, -1, ?6, ?6)",
        params![input.id, column_id, title, notes, labels_json(&labels)?, now],
    )
    .map_err(sql)?;
    let mut ids = card_ids(&tx, column_id, &input.id).map_err(sql)?;
    let at = index.unwrap_or(ids.len()).min(ids.len());
    ids.insert(at, input.id.clone());
    write_card_positions(&tx, column_id, &ids).map_err(sql)?;
    let card = get_card(&tx, &input.id)?;
    tx.commit().map_err(sql)?;
    Ok(card)
}

pub(crate) fn update_card(
    conn: &Connection,
    input: &KanbanCardInput,
    now: i64,
) -> Result<KanbanCard, String> {
    validate_id(&input.id, "card")?;
    let existing = get_card(conn, &input.id)?;
    let title = normalize_card_title(&input.title);
    let notes = normalize_notes(&input.notes)?;
    let labels = normalize_labels(&input.labels);
    let meta = meta_from_input(&existing, input)?;
    let title_changed = title != existing.title;
    if !title_changed
        && notes == existing.notes
        && labels == existing.labels
        && meta == CardMeta::of(&existing)
    {
        return Ok(existing);
    }
    // A title the user typed is theirs for good: dropping the auto title here
    // means a later sync never takes it back.
    let auto_title = if title_changed {
        None
    } else {
        existing.auto_title.clone()
    };
    conn.execute(
        "UPDATE kanban_cards SET title = ?1, notes = ?2, labels_json = ?3, auto_title = ?4,
           assignee_irgat_id = ?5, priority = ?6, due_at = ?7, checklist_json = ?8,
           archived = ?9, updated_at = ?10
         WHERE id = ?11",
        params![
            title,
            notes,
            labels_json(&labels)?,
            auto_title,
            meta.assignee_irgat_id,
            meta.priority,
            meta.due_at,
            checklist_json(&meta.checklist)?,
            i64::from(meta.archived),
            now,
            input.id
        ],
    )
    .map_err(sql)?;
    get_card(conn, &input.id)
}

/// Writes just the employee fields of a card: who it is for, how urgent it
/// is, when it is due, what it takes and whether it is archived. Each `None`
/// keeps what the card has; an empty name, `""` for the priority and `0` for
/// the due date clear them, and an empty checklist clears the checklist.
#[allow(clippy::too_many_arguments)]
pub(crate) fn set_card_meta(
    conn: &Connection,
    id: &str,
    assignee_irgat_id: Option<&str>,
    priority: Option<&str>,
    due_at: Option<i64>,
    checklist: Option<&[ChecklistItem]>,
    archived: Option<bool>,
    now: i64,
) -> Result<KanbanCard, String> {
    validate_id(id, "card")?;
    let existing = get_card(conn, id)?;
    let meta = CardMeta {
        assignee_irgat_id: match assignee_irgat_id {
            Some(value) => normalize_assignee(value)?,
            None => existing.assignee_irgat_id.clone(),
        },
        priority: match priority {
            Some(value) => normalize_priority(value)?,
            None => existing.priority.clone(),
        },
        due_at: due_at.map_or(existing.due_at, normalize_due_at),
        checklist: match checklist {
            Some(items) => normalize_checklist(items)?,
            None => existing.checklist.clone(),
        },
        archived: archived.unwrap_or(existing.archived),
    };
    if meta == CardMeta::of(&existing) {
        return Ok(existing);
    }
    conn.execute(
        "UPDATE kanban_cards SET assignee_irgat_id = ?1, priority = ?2, due_at = ?3,
           checklist_json = ?4, archived = ?5, updated_at = ?6
         WHERE id = ?7",
        params![
            meta.assignee_irgat_id,
            meta.priority,
            meta.due_at,
            checklist_json(&meta.checklist)?,
            i64::from(meta.archived),
            now,
            id
        ],
    )
    .map_err(sql)?;
    get_card(conn, id)
}

pub(crate) fn move_card(
    conn: &mut Connection,
    id: &str,
    column_id: &str,
    index: usize,
    now: i64,
) -> Result<(), String> {
    validate_id(id, "card")?;
    validate_id(column_id, "column")?;
    let tx = conn.transaction().map_err(sql)?;
    let card = get_card(&tx, id)?;
    let from_board = column_board(&tx, &card.column_id)?;
    let to_board = column_board(&tx, column_id)?;
    let mut ids = card_ids(&tx, column_id, id).map_err(sql)?;
    ids.insert(index.min(ids.len()), id.to_string());
    write_card_positions(&tx, column_id, &ids).map_err(sql)?;
    if card.column_id != column_id {
        let rest = card_ids(&tx, &card.column_id, id).map_err(sql)?;
        write_card_positions(&tx, &card.column_id, &rest).map_err(sql)?;
        tx.execute(
            "UPDATE kanban_cards SET updated_at = ?1 WHERE id = ?2",
            params![now, id],
        )
        .map_err(sql)?;
    }
    if from_board != to_board {
        // A card that changes board keeps nothing that pointed at the old one,
        // and nothing on the old board keeps pointing at it.
        tx.execute(
            "UPDATE kanban_cards SET parent_id = NULL, blocked_by_json = NULL WHERE id = ?1",
            [id],
        )
        .map_err(sql)?;
        scrub_card_references(&tx, &from_board, &[id.to_string()])?;
    }
    tx.commit().map_err(sql)
}

/// Forgets cards that are gone everywhere else on their board: a sub-task
/// loses its parent, and a waiting card drops the blockers that no longer
/// exist instead of waiting forever.
fn scrub_card_references(conn: &Connection, board_id: &str, ids: &[String]) -> Result<(), String> {
    if ids.is_empty() {
        return Ok(());
    }
    for id in ids {
        conn.execute(
            "UPDATE kanban_cards SET parent_id = NULL WHERE parent_id = ?1",
            [id],
        )
        .map_err(sql)?;
    }
    let waiting = conn
        .prepare(
            "SELECT k.id, k.blocked_by_json FROM kanban_cards k
             JOIN kanban_columns c ON c.id = k.column_id
             WHERE c.board_id = ?1 AND k.blocked_by_json IS NOT NULL",
        )
        .map_err(sql)?
        .query_map([board_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(sql)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql)?;
    for (card_id, json) in waiting {
        let Ok(blockers) = serde_json::from_str::<Vec<String>>(&json) else {
            continue;
        };
        let before = blockers.len();
        let kept: Vec<String> = blockers
            .into_iter()
            .filter(|blocker| !ids.contains(blocker))
            .collect();
        if kept.len() == before {
            continue;
        }
        if kept.is_empty() {
            conn.execute(
                "UPDATE kanban_cards SET blocked_by_json = NULL WHERE id = ?1",
                [&card_id],
            )
            .map_err(sql)?;
        } else {
            let json = serde_json::to_string(&kept).map_err(|error| error.to_string())?;
            conn.execute(
                "UPDATE kanban_cards SET blocked_by_json = ?1 WHERE id = ?2",
                params![json, card_id],
            )
            .map_err(sql)?;
        }
    }
    Ok(())
}

pub(crate) fn delete_card(conn: &mut Connection, id: &str) -> Result<(), String> {
    validate_id(id, "card")?;
    let tx = conn.transaction().map_err(sql)?;
    let Some((column_id, session_id, session_status)) = tx
        .query_row(
            "SELECT column_id, session_id, session_status FROM kanban_cards WHERE id = ?1",
            [id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()
        .map_err(sql)?
    else {
        return Ok(());
    };
    if let Some(session_id) = session_id {
        dismiss_session(&tx, &session_id, session_status.as_deref())?;
    }
    tx.execute("DELETE FROM kanban_cards WHERE id = ?1", [id])
        .map_err(sql)?;
    if let Ok(board_id) = column_board(&tx, &column_id) {
        scrub_card_references(&tx, &board_id, &[id.to_string()])?;
    }
    let rest = card_ids(&tx, &column_id, id).map_err(sql)?;
    write_card_positions(&tx, &column_id, &rest).map_err(sql)?;
    tx.commit().map_err(sql)
}

/// Undo for a deletion: the card comes back with its original identity and times.
pub(crate) fn restore_card(
    conn: &mut Connection,
    card: &KanbanCard,
    index: usize,
) -> Result<KanbanCard, String> {
    validate_id(&card.id, "card")?;
    validate_id(&card.column_id, "column")?;
    let tx = conn.transaction().map_err(sql)?;
    column_board(&tx, &card.column_id)
        .map_err(|_| "The column for this card was deleted.".to_string())?;
    insert_card_row(&tx, card)?;
    let mut ids = card_ids(&tx, &card.column_id, &card.id).map_err(sql)?;
    ids.insert(index.min(ids.len()), card.id.clone());
    write_card_positions(&tx, &card.column_id, &ids).map_err(sql)?;
    let restored = get_card(&tx, &card.id)?;
    tx.commit().map_err(sql)?;
    Ok(restored)
}

fn insert_card_row(conn: &Connection, card: &KanbanCard) -> Result<(), String> {
    let title = normalize_card_title(&card.title);
    let notes = normalize_notes(&card.notes)?;
    let labels = normalize_labels(&card.labels);
    let session = card.session.as_ref();
    if let Some(session) = session {
        validate_id(&session.id, "session")?;
        undismiss_session(conn, &session.id)?;
    }
    conn.execute(
        "INSERT INTO kanban_cards (id, column_id, title, notes, labels_json, position, created_at, updated_at, session_id, session_status, auto_title, parent_id, blocked_by_json, brief, assignee_irgat_id, priority, due_at, checklist_json, archived)
         VALUES (?1, ?2, ?3, ?4, ?5, -1, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
        params![
            card.id,
            card.column_id,
            title,
            notes,
            labels_json(&labels)?,
            card.created_at,
            card.updated_at,
            session.map(|session| session.id.as_str()),
            session
                .and_then(|session| session.status.as_deref())
                .filter(|status| SESSION_STATUSES.contains(status)),
            session.and(card.auto_title.as_deref()),
            card.parent_id
                .as_deref()
                .filter(|parent| validate_id(parent, "card").is_ok() && *parent != card.id),
            blockers_json(&card.id, &card.blocked_by)?,
            match card.brief.as_deref() {
                Some(brief) => normalize_brief(brief)?,
                None => None,
            },
            card.assignee_irgat_id
                .as_deref()
                .and_then(|assignee| normalize_assignee(assignee).ok().flatten()),
            card.priority
                .as_deref()
                .and_then(|priority| normalize_priority(priority).ok().flatten()),
            card.due_at.and_then(normalize_due_at),
            checklist_json(&restored_checklist(&card.checklist))?,
            i64::from(card.archived),
        ],
    )
    .map_err(sql)?;
    Ok(())
}

/// Undo restores what the card had; the limits only trim, they never fail.
fn restored_checklist(items: &[ChecklistItem]) -> Vec<ChecklistItem> {
    items
        .iter()
        .take(CHECKLIST_MAX)
        .filter_map(|item| {
            let text: String = item.text.chars().take(CHECKLIST_TEXT_MAX).collect();
            let text = text.trim();
            if text.is_empty() {
                return None;
            }
            let id = item.id.trim();
            let id = if validate_id(id, "checklist item").is_ok() {
                id.to_string()
            } else {
                uuid::Uuid::new_v4().to_string()
            };
            Some(ChecklistItem {
                id,
                text: text.to_string(),
                done: item.done,
            })
        })
        .collect()
}

/// Stored form of a blocker list: None when empty, ids checked and deduplicated.
fn blockers_json(card_id: &str, blocked_by: &[String]) -> Result<Option<String>, String> {
    let mut ids: Vec<&str> = Vec::new();
    for id in blocked_by {
        let id = id.trim();
        if id == card_id || ids.contains(&id) {
            continue;
        }
        validate_id(id, "card")?;
        ids.push(id);
    }
    if ids.len() > BLOCKERS_MAX {
        return Err(format!("A card can wait on at most {BLOCKERS_MAX} cards."));
    }
    if ids.is_empty() {
        return Ok(None);
    }
    serde_json::to_string(&ids)
        .map(Some)
        .map_err(|error| error.to_string())
}

/// A brief must be a JSON object of a modest size; an empty one clears it.
fn normalize_brief(brief: &str) -> Result<Option<String>, String> {
    let brief = brief.trim();
    if brief.is_empty() {
        return Ok(None);
    }
    if brief.len() > BRIEF_MAX {
        return Err(format!("The brief is longer than {BRIEF_MAX} characters."));
    }
    match serde_json::from_str::<serde_json::Value>(brief) {
        Ok(serde_json::Value::Object(map)) if map.is_empty() => Ok(None),
        Ok(serde_json::Value::Object(map)) => serde_json::to_string(&map)
            .map(Some)
            .map_err(|error| error.to_string()),
        _ => Err("The brief must be a JSON object.".into()),
    }
}

/// The card a sub-task sits under, if any.
fn card_parent(conn: &Connection, id: &str) -> Result<Option<String>, String> {
    conn.query_row(
        "SELECT parent_id FROM kanban_cards WHERE id = ?1",
        [id],
        |row| row.get(0),
    )
    .optional()
    .map_err(sql)
    .map(Option::flatten)
}

/// The cards `id` waits on, as stored.
fn card_blockers(conn: &Connection, id: &str) -> Result<Vec<String>, String> {
    let stored: Option<String> = conn
        .query_row(
            "SELECT blocked_by_json FROM kanban_cards WHERE id = ?1",
            [id],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql)?
        .flatten();
    Ok(stored
        .and_then(|json| serde_json::from_str(&json).ok())
        .unwrap_or_default())
}

/// Whether `id` is reachable by following `blocked_by` from the cards it
/// would wait on. A card that waits, directly or through others, on itself
/// would never be startable.
fn blockers_would_cycle(conn: &Connection, id: &str, blockers: &[String]) -> Result<bool, String> {
    let mut seen: Vec<String> = Vec::new();
    let mut queue: Vec<String> = blockers.to_vec();
    while let Some(current) = queue.pop() {
        if current == id {
            return Ok(true);
        }
        if seen.contains(&current) {
            continue;
        }
        seen.push(current.clone());
        queue.extend(card_blockers(conn, &current)?);
    }
    Ok(false)
}

/// Checks a card's parent and blockers before they are written: every card
/// named is on `board`, the parent chain ends above it in reasonable depth,
/// and nothing would end up waiting on itself.
fn validate_relations(
    conn: &Connection,
    board: &str,
    id: &str,
    parent_id: Option<&str>,
    blockers: &[String],
) -> Result<(), String> {
    let same_board = |other: &str| -> Result<(), String> {
        let found = get_card(conn, other)
            .map_err(|_| format!("Card {other} was not found on this board."))?;
        if column_board(conn, &found.column_id)? != board {
            return Err(format!("Card {other} is on another board."));
        }
        Ok(())
    };
    if let Some(parent) = parent_id {
        validate_id(parent, "card")?;
        if parent == id {
            return Err("A card can't be its own sub-task.".into());
        }
        same_board(parent)?;
        let mut current = parent.to_string();
        let mut steps = 0;
        loop {
            // A chain this deep is a loop that does not reach the card, or a
            // sub-task tree nobody could read; never commit either.
            if steps >= PARENT_DEPTH_MAX {
                return Err("Sub-task nesting is too deep or forms a loop.".into());
            }
            match card_parent(conn, &current)? {
                Some(above) => {
                    if above == id {
                        return Err("That would make the card a sub-task of itself.".into());
                    }
                    current = above;
                    steps += 1;
                }
                None => break,
            }
        }
    }
    for blocker in blockers {
        same_board(blocker)?;
    }
    if blockers_would_cycle(conn, id, blockers)? {
        return Err("That would create a waiting cycle between cards.".into());
    }
    Ok(())
}

/// Sets which card `id` is a sub-task of and which cards it waits on. Every
/// card named must be on the same board, a card is never its own ancestor,
/// and waiting relationships never form a cycle.
pub(crate) fn relate_card(
    conn: &Connection,
    id: &str,
    parent_id: Option<&str>,
    blocked_by: &[String],
    now: i64,
) -> Result<KanbanCard, String> {
    validate_id(id, "card")?;
    let card = get_card(conn, id)?;
    let board = column_board(conn, &card.column_id)?;
    let parent_id = parent_id.map(str::trim).filter(|parent| !parent.is_empty());
    let blockers = blockers_json(id, blocked_by)?;
    let parsed: Vec<String> = blockers
        .as_deref()
        .and_then(|json| serde_json::from_str(json).ok())
        .unwrap_or_default();
    validate_relations(conn, &board, id, parent_id, &parsed)?;
    if parent_id == card.parent_id.as_deref() && parsed == card.blocked_by {
        return Ok(card);
    }
    conn.execute(
        "UPDATE kanban_cards SET parent_id = ?1, blocked_by_json = ?2, updated_at = ?3
         WHERE id = ?4",
        params![parent_id, blockers, now, id],
    )
    .map_err(sql)?;
    get_card(conn, id)
}

/// Replaces a card's brief, or clears it with `None` or an empty object.
pub(crate) fn set_card_brief(
    conn: &Connection,
    id: &str,
    brief: Option<&str>,
    now: i64,
) -> Result<KanbanCard, String> {
    validate_id(id, "card")?;
    let card = get_card(conn, id)?;
    let brief = match brief {
        Some(brief) => normalize_brief(brief)?,
        None => None,
    };
    if brief == card.brief {
        return Ok(card);
    }
    conn.execute(
        "UPDATE kanban_cards SET brief = ?1, updated_at = ?2 WHERE id = ?3",
        params![brief, now, id],
    )
    .map_err(sql)?;
    get_card(conn, id)
}

/// Link `id` to a session, or clear the link with `None`. The status starts
/// from the saved transcript so a card linked to an old session reads right.
pub(crate) fn link_session(
    conn: &Connection,
    id: &str,
    session_id: Option<&str>,
    now: i64,
) -> Result<KanbanCard, String> {
    validate_id(id, "card")?;
    let existing = get_card(conn, id)?;
    let Some(session_id) = session_id else {
        if let Some(old) = &existing.session {
            dismiss_session(conn, &old.id, old.status.as_deref())?;
            conn.execute(
                "UPDATE kanban_cards SET session_id = NULL, session_status = NULL, updated_at = ?1
                 WHERE id = ?2",
                params![now, id],
            )
            .map_err(sql)?;
        }
        return get_card(conn, id);
    };
    validate_id(session_id, "session")?;
    if existing.session.as_ref().map(|session| session.id.as_str()) == Some(session_id) {
        return Ok(existing);
    }
    let blocks: Option<String> = conn
        .query_row(
            "SELECT blocks_json FROM sessions WHERE id = ?1",
            [session_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql)?;
    let status = blocks.as_deref().map_or("draft", status_from_blocks);
    if let Some(old) = &existing.session {
        dismiss_session(conn, &old.id, old.status.as_deref())?;
    }
    undismiss_session(conn, session_id)?;
    conn.execute(
        "UPDATE kanban_cards SET session_id = ?1, session_status = ?2, updated_at = ?3
         WHERE id = ?4",
        params![session_id, status, now, id],
    )
    .map_err(sql)?;
    get_card(conn, id)
}

/// Remember that the user took `session_id` off the board, so syncing does
/// not file it again until the session starts working or asks for input.
fn dismiss_session(
    conn: &Connection,
    session_id: &str,
    status: Option<&str>,
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO kanban_session_dismissals (session_id, status, dismissed_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(session_id) DO UPDATE SET status = excluded.status,
           dismissed_at = excluded.dismissed_at",
        params![session_id, status, now_millis()],
    )
    .map_err(sql)?;
    Ok(())
}

fn undismiss_session(conn: &Connection, session_id: &str) -> Result<(), String> {
    conn.execute(
        "DELETE FROM kanban_session_dismissals WHERE session_id = ?1",
        [session_id],
    )
    .map_err(sql)?;
    Ok(())
}

/// Cards the board filed for `session_id` and nobody has touched since give
/// way when the user links that session to a card of their own. A card that
/// was enriched — a brief, a sub-task, blockers, an assignee, a priority, a
/// due date or a checklist — is somebody's work and stays. Returns the
/// projects whose boards lost a card.
pub(crate) fn absorb_auto_cards(
    conn: &Connection,
    session_id: &str,
    keep: &str,
) -> Result<Vec<String>, String> {
    let doomed = conn
        .prepare(
            "SELECT k.id, k.column_id, b.project FROM kanban_cards k
             JOIN kanban_columns c ON c.id = k.column_id
             JOIN kanban_boards b ON b.id = c.board_id
             WHERE k.session_id = ?1 AND k.id != ?2
               AND k.auto_title IS NOT NULL AND k.title = k.auto_title
               AND k.notes = '' AND k.labels_json = '[]'
               AND k.brief IS NULL AND k.parent_id IS NULL
               AND k.blocked_by_json IS NULL AND k.assignee_irgat_id IS NULL
               AND k.priority IS NULL AND k.due_at IS NULL
               AND (k.checklist_json IS NULL OR k.checklist_json IN ('', '[]'))",
        )
        .map_err(sql)?
        .query_map(params![session_id, keep], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(sql)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql)?;
    let mut projects = Vec::new();
    for (id, column_id, project) in doomed {
        conn.execute("DELETE FROM kanban_cards WHERE id = ?1", [&id])
            .map_err(sql)?;
        if let Ok(board_id) = column_board(conn, &column_id) {
            scrub_card_references(conn, &board_id, std::slice::from_ref(&id))?;
        }
        let rest = card_ids(conn, &column_id, &id).map_err(sql)?;
        write_card_positions(conn, &column_id, &rest).map_err(sql)?;
        if !projects.contains(&project) {
            projects.push(project);
        }
    }
    Ok(projects)
}

/// Column titles each session state files into, matched without case so
/// renamed or hand-made boards still sync when their names agree.
fn status_column_titles(status: &str) -> &'static [&'static str] {
    match status {
        "running" | "stopped" => &["in progress", "doing", "in-progress", "wip", "working"],
        "needs-input" | "failed" => &[
            "review",
            "in review",
            "needs review",
            "needs input",
            "needs approval",
            "waiting",
        ],
        "finished" => &["done", "finished", "complete", "completed"],
        _ => &["backlog", "todo", "to do", "to-do", "not started"],
    }
}

fn status_column(columns: &[(String, String)], status: &str) -> Option<String> {
    let wanted = status_column_titles(status);
    columns
        .iter()
        .find(|(_, title)| wanted.contains(&title.trim().to_lowercase().as_str()))
        .map(|(id, _)| id.clone())
}

fn board_columns(conn: &Connection, board_id: &str) -> rusqlite::Result<Vec<(String, String)>> {
    conn.prepare("SELECT id, title FROM kanban_columns WHERE board_id = ?1 ORDER BY position, created_at, id")?
        .query_map([board_id], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect()
}

fn saved_session_status(
    conn: &Connection,
    session_id: &str,
) -> Result<Option<&'static str>, String> {
    let blocks: Option<String> = conn
        .query_row(
            "SELECT blocks_json FROM sessions WHERE id = ?1",
            [session_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql)?;
    Ok(blocks.as_deref().map(status_from_blocks))
}

struct LinkedCard {
    id: String,
    column_id: String,
    board_id: String,
    project: String,
    title: String,
    auto_title: Option<String>,
    status: Option<String>,
}

fn linked_cards(conn: &Connection, session_id: &str) -> rusqlite::Result<Vec<LinkedCard>> {
    conn.prepare(
        "SELECT k.id, k.column_id, c.board_id, b.project, k.title, k.auto_title, k.session_status
         FROM kanban_cards k
         JOIN kanban_columns c ON c.id = k.column_id
         JOIN kanban_boards b ON b.id = c.board_id
         WHERE k.session_id = ?1",
    )?
    .query_map([session_id], |row| {
        Ok(LinkedCard {
            id: row.get(0)?,
            column_id: row.get(1)?,
            board_id: row.get(2)?,
            project: row.get(3)?,
            title: row.get(4)?,
            auto_title: row.get(5)?,
            status: row.get(6)?,
        })
    })?
    .collect()
}

fn place_card(
    conn: &Connection,
    id: &str,
    from: &str,
    to: &str,
    index: usize,
) -> rusqlite::Result<()> {
    let mut ids = card_ids(conn, to, id)?;
    ids.insert(index.min(ids.len()), id.to_string());
    write_card_positions(conn, to, &ids)?;
    if from != to {
        let rest = card_ids(conn, from, id)?;
        write_card_positions(conn, from, &rest)?;
    }
    Ok(())
}

/// A linked card follows its session: a change of state moves it to the top
/// of that state's column, while a card the user placed stays put until the
/// session changes state again. Returns whether anything changed.
fn follow_session(
    conn: &Connection,
    card: &LinkedCard,
    status: &str,
    title: &str,
    now: i64,
) -> Result<bool, String> {
    let mut changed = false;
    if card.status.as_deref() != Some(status) {
        conn.execute(
            "UPDATE kanban_cards SET session_status = ?1 WHERE id = ?2",
            params![status, card.id],
        )
        .map_err(sql)?;
        changed = true;
        let columns = board_columns(conn, &card.board_id).map_err(sql)?;
        if let Some(target) = status_column(&columns, status) {
            if target != card.column_id {
                place_card(conn, &card.id, &card.column_id, &target, 0).map_err(sql)?;
                conn.execute(
                    "UPDATE kanban_cards SET updated_at = ?1 WHERE id = ?2",
                    params![now, card.id],
                )
                .map_err(sql)?;
            }
        }
    }
    if card.auto_title.as_deref() == Some(card.title.as_str()) && card.title != title {
        conn.execute(
            "UPDATE kanban_cards SET title = ?1, auto_title = ?1 WHERE id = ?2",
            params![title, card.id],
        )
        .map_err(sql)?;
        changed = true;
    }
    Ok(changed)
}

/// Whether a session with no card should get one. A dismissal holds while the
/// session keeps the state it was dismissed in, follows it through settled
/// states, and lapses once the session starts working or needs input again.
fn wants_card(conn: &Connection, session_id: &str, status: &str) -> Result<bool, String> {
    let dismissed: Option<Option<String>> = conn
        .query_row(
            "SELECT status FROM kanban_session_dismissals WHERE session_id = ?1",
            [session_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql)?;
    let Some(previous) = dismissed else {
        return Ok(true);
    };
    if previous.as_deref() == Some(status) {
        return Ok(false);
    }
    if status == "running" || status == "needs-input" {
        undismiss_session(conn, session_id)?;
        return Ok(true);
    }
    conn.execute(
        "UPDATE kanban_session_dismissals SET status = ?1 WHERE session_id = ?2",
        params![status, session_id],
    )
    .map_err(sql)?;
    Ok(false)
}

/// Put `sessions` on `project`'s board: file a card for each one that has
/// none, and move linked cards when their session changes state. Entries are
/// applied in order and new cards go on top, so pass the newest last. Returns
/// the projects whose boards changed.
pub(crate) fn sync_sessions(
    conn: &mut Connection,
    project: &str,
    sessions: &[KanbanSessionSync],
    now: i64,
) -> Result<Vec<String>, String> {
    let project = normalize_project(project)?;
    for entry in sessions {
        validate_id(&entry.session_id, "session")?;
        if let Some(status) = entry.status.as_deref() {
            if !SESSION_STATUSES.contains(&status) {
                return Err(format!("Unknown session status: {status}"));
            }
        }
    }
    let tx = conn.transaction().map_err(sql)?;
    let (board_id, _) = ensure_board(&tx, &project)?;
    let mut changed: Vec<String> = Vec::new();
    let mut mark = |project: &str| {
        if !changed.iter().any(|known| known == project) {
            changed.push(project.to_string());
        }
    };
    for entry in sessions {
        let status = match entry.status.as_deref() {
            Some(status) => status,
            None => match saved_session_status(&tx, &entry.session_id)? {
                Some(status) => status,
                None => continue,
            },
        };
        let title = normalize_card_title(&entry.title);
        let linked = linked_cards(&tx, &entry.session_id).map_err(sql)?;
        if !linked.is_empty() {
            if entry.backfill {
                continue;
            }
            for card in &linked {
                if follow_session(&tx, card, status, &title, now)? {
                    mark(&card.project);
                }
            }
            continue;
        }
        if entry.force {
            undismiss_session(&tx, &entry.session_id)?;
        } else if entry.backfill {
            let dismissed: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM kanban_session_dismissals WHERE session_id = ?1)",
                    [&entry.session_id],
                    |row| row.get(0),
                )
                .map_err(sql)?;
            if dismissed {
                continue;
            }
        } else if !wants_card(&tx, &entry.session_id, status)? {
            continue;
        }
        let columns = board_columns(&tx, &board_id).map_err(sql)?;
        let Some(column_id) =
            status_column(&columns, status).or_else(|| columns.first().map(|(id, _)| id.clone()))
        else {
            continue;
        };
        let id = uuid::Uuid::new_v4().to_string();
        tx.execute(
            "INSERT INTO kanban_cards (id, column_id, title, notes, labels_json, position,
               created_at, updated_at, session_id, session_status, auto_title)
             VALUES (?1, ?2, ?3, '', '[]', -1, ?4, ?4, ?5, ?6, ?3)",
            params![id, column_id, title, now, entry.session_id, status],
        )
        .map_err(sql)?;
        place_card(&tx, &id, &column_id, &column_id, 0).map_err(sql)?;
        mark(&project);
    }
    tx.commit().map_err(sql)?;
    Ok(changed)
}

/// The settled state of a saved transcript: whether its last sent turn ended
/// in an error, was stopped, or finished.
pub(crate) fn status_from_blocks(blocks_json: &str) -> &'static str {
    let blocks: Vec<serde_json::Value> = serde_json::from_str(blocks_json).unwrap_or_default();
    let is_sent_user = |block: &serde_json::Value| {
        block.get("role").and_then(serde_json::Value::as_str) == Some("user")
            && block.get("draft").and_then(serde_json::Value::as_bool) != Some(true)
    };
    let Some(last_turn) = blocks.iter().rposition(is_sent_user) else {
        return "draft";
    };
    let mut status = "finished";
    for block in &blocks[last_turn + 1..] {
        if block.get("role").and_then(serde_json::Value::as_str) != Some("system") {
            continue;
        }
        match block.get("notice").and_then(serde_json::Value::as_str) {
            Some("error") => status = "failed",
            Some("interrupt") => status = "stopped",
            _ => {}
        }
    }
    status
}

/// Store the latest status for every card linked to `session_id`, returning the
/// projects whose boards changed.
pub(crate) fn record_session_status(
    conn: &Connection,
    session_id: &str,
    status: &str,
) -> Result<Vec<String>, String> {
    validate_id(session_id, "session")?;
    if !SESSION_STATUSES.contains(&status) {
        return Err(format!("Unknown session status: {status}"));
    }
    let projects = conn
        .prepare(
            "SELECT DISTINCT b.project FROM kanban_cards k
             JOIN kanban_columns c ON c.id = k.column_id
             JOIN kanban_boards b ON b.id = c.board_id
             WHERE k.session_id = ?1 AND IFNULL(k.session_status, '') != ?2",
        )
        .map_err(sql)?
        .query_map(params![session_id, status], |row| row.get(0))
        .map_err(sql)?
        .collect::<rusqlite::Result<Vec<String>>>()
        .map_err(sql)?;
    if !projects.is_empty() {
        conn.execute(
            "UPDATE kanban_cards SET session_status = ?1
             WHERE session_id = ?2 AND IFNULL(session_status, '') != ?1",
            params![status, session_id],
        )
        .map_err(sql)?;
    }
    Ok(projects)
}

pub(crate) fn session_links(conn: &Connection) -> Result<Vec<KanbanSessionLink>, String> {
    conn.prepare(
        "SELECT k.session_id, k.id, b.project, k.session_status FROM kanban_cards k
         JOIN kanban_columns c ON c.id = k.column_id
         JOIN kanban_boards b ON b.id = c.board_id
         WHERE k.session_id IS NOT NULL
         ORDER BY b.project, c.position, k.position",
    )
    .map_err(sql)?
    .query_map([], |row| {
        Ok(KanbanSessionLink {
            session_id: row.get(0)?,
            card_id: row.get(1)?,
            project: row.get(2)?,
            status: row.get(3)?,
        })
    })
    .map_err(sql)?
    .collect::<rusqlite::Result<Vec<_>>>()
    .map_err(sql)
}

fn column_ids(conn: &Connection, board_id: &str, excluding: &str) -> rusqlite::Result<Vec<String>> {
    conn.prepare(
        "SELECT id FROM kanban_columns WHERE board_id = ?1 AND id != ?2
         ORDER BY position, created_at, id",
    )?
    .query_map(params![board_id, excluding], |row| row.get(0))?
    .collect()
}

fn write_column_positions(conn: &Connection, ids: &[String]) -> rusqlite::Result<()> {
    let mut statement = conn.prepare("UPDATE kanban_columns SET position = ?1 WHERE id = ?2")?;
    for (position, id) in ids.iter().enumerate() {
        statement.execute(params![position as i64, id])?;
    }
    Ok(())
}

pub(crate) fn create_column(
    conn: &mut Connection,
    board_id: &str,
    id: &str,
    title: &str,
    now: i64,
) -> Result<KanbanColumn, String> {
    validate_id(board_id, "board")?;
    validate_id(id, "column")?;
    let title = normalize_column_title(title)?;
    let tx = conn.transaction().map_err(sql)?;
    let existing = column_ids(&tx, board_id, id).map_err(sql)?;
    if existing.len() >= COLUMNS_MAX {
        return Err(format!("A board can have up to {COLUMNS_MAX} columns."));
    }
    tx.execute(
        "INSERT INTO kanban_columns (id, board_id, title, position, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
        params![id, board_id, title, existing.len() as i64, now],
    )
    .map_err(sql)?;
    tx.commit().map_err(sql)?;
    Ok(KanbanColumn {
        id: id.to_string(),
        title,
        cards: Vec::new(),
        created_at: now,
        updated_at: now,
    })
}

pub(crate) fn rename_column(
    conn: &Connection,
    id: &str,
    title: &str,
    now: i64,
) -> Result<(), String> {
    validate_id(id, "column")?;
    let title = normalize_column_title(title)?;
    let changed = conn
        .execute(
            "UPDATE kanban_columns SET title = ?1, updated_at = ?2 WHERE id = ?3 AND title != ?1",
            params![title, now, id],
        )
        .map_err(sql)?;
    if changed == 0 {
        column_board(conn, id)?;
    }
    Ok(())
}

pub(crate) fn move_column(conn: &mut Connection, id: &str, index: usize) -> Result<(), String> {
    validate_id(id, "column")?;
    let tx = conn.transaction().map_err(sql)?;
    let board_id = column_board(&tx, id)?;
    let mut ids = column_ids(&tx, &board_id, id).map_err(sql)?;
    ids.insert(index.min(ids.len()), id.to_string());
    write_column_positions(&tx, &ids).map_err(sql)?;
    tx.commit().map_err(sql)
}

pub(crate) fn delete_column(conn: &mut Connection, id: &str) -> Result<(), String> {
    validate_id(id, "column")?;
    let tx = conn.transaction().map_err(sql)?;
    let Ok(board_id) = column_board(&tx, id) else {
        return Ok(());
    };
    let sessions = tx
        .prepare(
            "SELECT session_id, session_status FROM kanban_cards
             WHERE column_id = ?1 AND session_id IS NOT NULL",
        )
        .map_err(sql)?
        .query_map([id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })
        .map_err(sql)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql)?;
    for (session_id, status) in sessions {
        dismiss_session(&tx, &session_id, status.as_deref())?;
    }
    let doomed = tx
        .prepare("SELECT id FROM kanban_cards WHERE column_id = ?1")
        .map_err(sql)?
        .query_map([id], |row| row.get::<_, String>(0))
        .map_err(sql)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql)?;
    tx.execute("DELETE FROM kanban_columns WHERE id = ?1", [id])
        .map_err(sql)?;
    // The board must not keep waiting on, or nesting under, cards that are
    // gone with this column.
    scrub_card_references(&tx, &board_id, &doomed)?;
    let rest = column_ids(&tx, &board_id, id).map_err(sql)?;
    write_column_positions(&tx, &rest).map_err(sql)?;
    tx.commit().map_err(sql)
}

/// Undo for a column deletion, including the cards it held.
pub(crate) fn restore_column(
    conn: &mut Connection,
    board_id: &str,
    column: &KanbanColumn,
    index: usize,
) -> Result<(), String> {
    validate_id(board_id, "board")?;
    validate_id(&column.id, "column")?;
    let title = normalize_column_title(&column.title)?;
    let tx = conn.transaction().map_err(sql)?;
    let board_exists: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM kanban_boards WHERE id = ?1)",
            [board_id],
            |row| row.get(0),
        )
        .map_err(sql)?;
    if !board_exists {
        return Err("This board no longer exists.".into());
    }
    tx.execute(
        "INSERT INTO kanban_columns (id, board_id, title, position, created_at, updated_at)
         VALUES (?1, ?2, ?3, -1, ?4, ?5)",
        params![
            column.id,
            board_id,
            title,
            column.created_at,
            column.updated_at
        ],
    )
    .map_err(sql)?;
    let mut ids = column_ids(&tx, board_id, &column.id).map_err(sql)?;
    ids.insert(index.min(ids.len()), column.id.clone());
    write_column_positions(&tx, &ids).map_err(sql)?;
    let mut card_order = Vec::with_capacity(column.cards.len());
    for card in &column.cards {
        validate_id(&card.id, "card")?;
        insert_card_row(
            &tx,
            &KanbanCard {
                column_id: column.id.clone(),
                ..card.clone()
            },
        )?;
        card_order.push(card.id.clone());
    }
    write_card_positions(&tx, &column.id, &card_order).map_err(sql)?;
    tx.commit().map_err(sql)
}

// ---- The `kanban.*` agent CLI -------------------------------------------
//
// The app answers these itself, against SQLite, so a 24/7 `local_engine`
// background Irgat and a projectless ops Irgat (Infra, Asistan, Server Hop)
// keep the board without an open window or a checkout.

const BOARDS_USAGE: &str = "kanban.boards takes no fields";
const LIST_USAGE: &str = "kanban.list takes board, project, assignee and includeArchived";
const READ_USAGE: &str = "kanban.read takes a cardId";
const ADD_USAGE: &str = "kanban.add takes a title and optionally board, project, column, notes, \
                         labels, sessionId, parentId, blockedBy, brief, assigneeIrgatId, priority, \
                         dueAt and checklist";
const UPDATE_USAGE: &str = "kanban.update takes a cardId and optionally title, notes, labels, \
                            sessionId, parentId, blockedBy, brief, assigneeIrgatId, priority, \
                            dueAt, checklist and archived";
const MOVE_USAGE: &str = "kanban.move takes a cardId, a column and optionally board or project";
const DONE_USAGE: &str = "kanban.done takes a cardId and optionally a note";
const DELETE_USAGE: &str = "kanban.delete takes a cardId and optionally permanent";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BoardsInput {}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListInput {
    #[serde(default)]
    board: Option<String>,
    #[serde(default)]
    project: Option<String>,
    #[serde(default)]
    assignee: Option<String>,
    #[serde(default)]
    include_archived: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReadInput {
    card_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AddInput {
    title: String,
    #[serde(default)]
    board: Option<String>,
    #[serde(default)]
    project: Option<String>,
    #[serde(default)]
    column: Option<String>,
    #[serde(default)]
    notes: Option<String>,
    #[serde(default)]
    labels: Option<Vec<String>>,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    parent_id: Option<String>,
    #[serde(default)]
    blocked_by: Option<Vec<String>>,
    #[serde(default)]
    brief: Option<Value>,
    #[serde(default)]
    assignee_irgat_id: Option<String>,
    #[serde(default)]
    priority: Option<String>,
    #[serde(default)]
    due_at: Option<i64>,
    #[serde(default)]
    checklist: Option<Vec<ChecklistItem>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateInput {
    card_id: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    notes: Option<String>,
    #[serde(default)]
    labels: Option<Vec<String>>,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    parent_id: Option<String>,
    #[serde(default)]
    blocked_by: Option<Vec<String>>,
    #[serde(default)]
    brief: Option<Value>,
    #[serde(default)]
    assignee_irgat_id: Option<String>,
    #[serde(default)]
    priority: Option<String>,
    #[serde(default)]
    due_at: Option<i64>,
    #[serde(default)]
    checklist: Option<Vec<ChecklistItem>>,
    #[serde(default)]
    archived: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MoveInput {
    card_id: String,
    column: String,
    #[serde(default)]
    board: Option<String>,
    #[serde(default)]
    project: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DoneInput {
    card_id: String,
    #[serde(default)]
    note: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeleteInput {
    card_id: String,
    #[serde(default)]
    permanent: Option<bool>,
}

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

fn kanban_store<R: tauri::Runtime>(app: &AppHandle<R>) -> Result<State<'_, SessionStore>, String> {
    app.try_state::<SessionStore>()
        .ok_or_else(|| "The board database is not open".to_string())
}

/// `kanban.*` for the agent of `session_id`. Everything the agent sends is
/// scrubbed of saved secret values before it can reach SQLite, so a title, a
/// note, a label, a brief or a checklist item never stores a secret.
pub(crate) fn agent_action(
    app: &AppHandle,
    session_id: &str,
    cwd: &str,
    request_id: &str,
    action: &str,
    input: &Value,
) -> Result<Value, String> {
    if !AGENT_ACTIONS.contains(&action) {
        return Err(format!("Unknown kanban action: {action}"));
    }
    let mut scrubbed = input.clone();
    crate::secrets::scrub_saved(app, &mut scrubbed);
    let scope = crate::irgat_scope::restricted_scope(app, session_id);
    kanban_dispatch(
        app,
        scope.as_ref(),
        session_id,
        cwd,
        request_id,
        action,
        &scrubbed,
    )
}

/// A board a scoped Irgat may read: one of its projects', General, or a
/// custom board holding a card assigned to it.
fn board_allowed(
    conn: &Connection,
    scope: &SessionIrgatScope,
    project: &str,
) -> Result<bool, String> {
    if scope.allows_path(project) || project.eq_ignore_ascii_case(DEFAULT_CUSTOM_BOARD) {
        return Ok(true);
    }
    if !is_custom_project(project) {
        return Ok(false);
    }
    conn.query_row(
        "SELECT 1 FROM kanban_cards k
         JOIN kanban_columns c ON c.id = k.column_id
         JOIN kanban_boards b ON b.id = c.board_id
         WHERE b.project = ?1 AND k.assignee_irgat_id = ?2 LIMIT 1",
        params![project, scope.irgat_id],
        |_| Ok(()),
    )
    .optional()
    .map(|found| found.is_some())
    .map_err(sql)
}

/// A board name that points at a project board the Irgat was not given.
/// Checked before resolving, which could make the board.
fn project_board_denied(
    conn: &Connection,
    scope: &SessionIrgatScope,
    name: &str,
) -> Result<bool, String> {
    let name = name.trim();
    if is_custom_project(name) {
        return Ok(false);
    }
    if looks_like_project_path(name) {
        return Ok(!scope.allows_path(&normalize_project(name)?));
    }
    Ok(find_board_key(conn, name)?
        .is_some_and(|key| !is_custom_project(&key) && !scope.allows_path(&key)))
}

/// `kanban.*` for an Irgat that works on some projects only. Answers
/// `kanban.boards` and the wide `kanban.list` itself; for everything else
/// it refuses a board or card out of reach and lets the action run.
fn scoped_kanban<R: tauri::Runtime>(
    app: &AppHandle<R>,
    scope: &SessionIrgatScope,
    session_id: &str,
    cwd: &str,
    action: &str,
    input: &Value,
) -> Result<Option<Value>, String> {
    fn refuse<T>() -> Result<T, String> {
        Err(crate::irgat_scope::NO_PROJECT_ACCESS.into())
    }
    let store = kanban_store(app)?;
    let conn = store.lock_conn()?;
    let named = |field: &str| input.get(field).and_then(Value::as_str);
    let board_name = named("board")
        .or(named("project"))
        .map(str::trim)
        .filter(|n| !n.is_empty());
    let allowed_boards = || -> Result<Vec<String>, String> {
        let mut allowed = Vec::new();
        for project in all_board_projects(&conn)? {
            if board_allowed(&conn, scope, &project)? {
                allowed.push(project);
            }
        }
        Ok(allowed)
    };
    match action {
        "kanban.boards" => {
            let _: BoardsInput = parse_agent_input(input, BOARDS_USAGE)?;
            let allowed = allowed_boards()?;
            let boards: Vec<BoardSummary> = list_boards(&conn)?
                .into_iter()
                .filter(|board| allowed.contains(&board.project))
                .collect();
            Ok(Some(json!({ "boards": boards })))
        }
        "kanban.list" => {
            let list: ListInput = parse_agent_input(input, LIST_USAGE)?;
            let here = project_from_cwd(cwd).filter(|project| scope.allows_path(project));
            match board_name {
                Some("*") => {}
                Some(name) => {
                    let key = find_board_key(&conn, name)?;
                    if project_board_denied(&conn, scope, name)?
                        || key
                            .is_some_and(|key| !board_allowed(&conn, scope, &key).unwrap_or(false))
                    {
                        return refuse();
                    }
                    return Ok(None);
                }
                None if here.is_some() => return Ok(None),
                None => {}
            }
            let mut projects = allowed_boards()?;
            if projects.is_empty() {
                ensure_custom_board(&conn, DEFAULT_CUSTOM_BOARD)?;
                projects.push(DEFAULT_CUSTOM_BOARD.to_string());
            }
            let include_archived = list.include_archived.unwrap_or(false);
            let boards = projects
                .iter()
                .map(|project| {
                    agent_board_view(&conn, project, include_archived, list.assignee.as_deref())
                })
                .collect::<Result<Vec<_>, _>>()?;
            Ok(Some(json!({ "boards": boards })))
        }
        "kanban.add" => {
            let denied = match board_name {
                Some(name) => project_board_denied(&conn, scope, name)?,
                None => project_from_cwd(cwd).is_some_and(|project| {
                    normalize_project(&project).is_ok_and(|project| !scope.allows_path(&project))
                }),
            };
            if denied {
                return refuse();
            }
            Ok(None)
        }
        "kanban.read" | "kanban.update" | "kanban.move" | "kanban.done" | "kanban.delete" => {
            let Some(card_id) = named("cardId") else {
                return Ok(None);
            };
            validate_id(card_id, "card")?;
            let card = get_card(&conn, card_id)?;
            let assigned = card.assignee_irgat_id.as_deref() == Some(scope.irgat_id.as_str());
            let on_allowed_board = match card_project(&conn, card_id)? {
                Some(project) => board_allowed(&conn, scope, &project)?,
                None => false,
            };
            if !assigned && !on_allowed_board {
                return refuse();
            }
            if action == "kanban.move" {
                if let Some(name) = board_name {
                    if project_board_denied(&conn, scope, name)? {
                        return refuse();
                    }
                }
            }
            // `app-<session>-<request>`: a card this very chat filed.
            let filed_here = agent_card_id(session_id, "x");
            let filed_here = &filed_here[..filed_here.len() - 1];
            if action == "kanban.delete" && !assigned && !card.id.starts_with(filed_here) {
                return Err(
                    "An Irgat deletes only cards it filed in this chat or cards assigned to it."
                        .into(),
                );
            }
            Ok(None)
        }
        _ => Ok(None),
    }
}

fn kanban_dispatch<R: tauri::Runtime>(
    app: &AppHandle<R>,
    scope: Option<&SessionIrgatScope>,
    session_id: &str,
    cwd: &str,
    request_id: &str,
    action: &str,
    input: &Value,
) -> Result<Value, String> {
    if let Some(scope) = scope {
        if let Some(answer) = scoped_kanban(app, scope, session_id, cwd, action, input)? {
            return Ok(answer);
        }
    }
    match action {
        "kanban.boards" => {
            let _: BoardsInput = parse_agent_input(input, BOARDS_USAGE)?;
            let store = kanban_store(app)?;
            let conn = store.lock_conn()?;
            Ok(json!({ "boards": list_boards(&conn)? }))
        }
        "kanban.list" => {
            let input: ListInput = parse_agent_input(input, LIST_USAGE)?;
            let store = kanban_store(app)?;
            let mut conn = store.lock_conn()?;
            let mut projects: Vec<String> =
                match requested_board(&input.board, &input.project).as_deref() {
                    Some("*") => all_board_projects(&conn)?,
                    Some(name) => vec![resolve_agent_board(&mut conn, name)?],
                    None => match project_from_cwd(cwd) {
                        Some(project) => vec![resolve_agent_board(&mut conn, &project)?],
                        None => all_board_projects(&conn)?,
                    },
                };
            if projects.is_empty() {
                // Nothing on the board yet: General is there for the ops
                // Irgats, so nobody ever reads "no boards".
                ensure_custom_board(&conn, DEFAULT_CUSTOM_BOARD)?;
                projects.push(DEFAULT_CUSTOM_BOARD.to_string());
            }
            let include_archived = input.include_archived.unwrap_or(false);
            let boards = projects
                .iter()
                .map(|project| {
                    agent_board_view(&conn, project, include_archived, input.assignee.as_deref())
                })
                .collect::<Result<Vec<_>, _>>()?;
            Ok(json!({ "boards": boards }))
        }
        "kanban.read" => {
            let input: ReadInput = parse_agent_input(input, READ_USAGE)?;
            validate_id(&input.card_id, "card")?;
            let store = kanban_store(app)?;
            let conn = store.lock_conn()?;
            let card = get_card(&conn, &input.card_id)?;
            card_response(&conn, &card)
        }
        "kanban.add" => {
            let input: AddInput = parse_agent_input(input, ADD_USAGE)?;
            add_action(app, session_id, cwd, request_id, &input)
        }
        "kanban.update" => {
            let input: UpdateInput = parse_agent_input(input, UPDATE_USAGE)?;
            update_action(app, &input)
        }
        "kanban.move" => {
            let input: MoveInput = parse_agent_input(input, MOVE_USAGE)?;
            move_action(app, &input)
        }
        "kanban.done" => {
            let input: DoneInput = parse_agent_input(input, DONE_USAGE)?;
            done_action(app, &input)
        }
        "kanban.delete" => {
            let input: DeleteInput = parse_agent_input(input, DELETE_USAGE)?;
            delete_action(app, now_millis(), &input)
        }
        _ => Err("Unknown kanban action".into()),
    }
}

/// The board an agent named, with `board` winning over `project`.
fn requested_board(board: &Option<String>, project: &Option<String>) -> Option<String> {
    board
        .as_deref()
        .or(project.as_deref())
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string)
}

fn all_board_projects(conn: &Connection) -> Result<Vec<String>, String> {
    Ok(list_boards(conn)?
        .into_iter()
        .map(|board| board.project)
        .collect())
}

fn board_names(conn: &Connection) -> Result<Vec<(String, String)>, String> {
    conn.prepare("SELECT project, IFNULL(title, '') FROM kanban_boards")
        .map_err(sql)?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(sql)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql)
}

/// A name a board could only read as a project folder, so making its board
/// from it is safe; a bare word could be a typo for a board title.
fn looks_like_project_path(name: &str) -> bool {
    name.starts_with('/')
        || name.starts_with('~')
        || name.contains('/')
        || name.contains('\\')
        || name.contains(':')
}

/// The board a name refers to: an exact key, a `board:<slug>` key, a board's
/// title, or a project folder's name, all without case.
fn find_board_key(conn: &Connection, name: &str) -> Result<Option<String>, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if let Ok(normalized) = normalize_project(trimmed) {
        if board_id_for(conn, &normalized)?.is_some() {
            return Ok(Some(normalized));
        }
    }
    let needle = trimmed.trim_end_matches(['/', '\\']).to_lowercase();
    for (project, title) in board_names(conn)? {
        if project.to_lowercase() == needle
            || project_title(&project, &title).to_lowercase() == needle
        {
            return Ok(Some(project));
        }
    }
    Ok(None)
}

/// The board an agent meant, made when the name can only be a board of its
/// own: a custom key, or a project folder. Anything else is a typo.
fn resolve_agent_board(conn: &mut Connection, name: &str) -> Result<String, String> {
    if let Some(found) = find_board_key(conn, name)? {
        return Ok(found);
    }
    let normalized = normalize_project(name)?;
    if is_custom_project(&normalized) {
        ensure_custom_board(conn, &normalized)?;
        return Ok(normalized);
    }
    if looks_like_project_path(&normalized) {
        ensure_board(conn, &normalized)?;
        return Ok(normalized);
    }
    Err(format!(
        "No board is named {}. kanban.boards lists them.",
        name.trim()
    ))
}

/// Where an agent files when it names no board: its own project when it has
/// one, and the General board otherwise, so an ops Irgat always has a place
/// for the work it was given.
fn agent_default_board(conn: &mut Connection, cwd: &str) -> Result<String, String> {
    match project_from_cwd(cwd) {
        Some(project) => {
            let project = normalize_project(&project)?;
            ensure_board(conn, &project)?;
            Ok(project)
        }
        None => {
            ensure_custom_board(conn, DEFAULT_CUSTOM_BOARD)?;
            Ok(DEFAULT_CUSTOM_BOARD.to_string())
        }
    }
}

/// Adds a column at the end of a board, for the columns an agent expects to
/// find: a board with no columns at all, or one with no Done.
fn add_column(conn: &Connection, board_id: &str, title: &str, now: i64) -> Result<String, String> {
    let position = board_columns(conn, board_id).map_err(sql)?.len() as i64;
    let id = uuid::Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO kanban_columns (id, board_id, title, position, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
        params![id, board_id, title, position, now],
    )
    .map_err(sql)?;
    Ok(id)
}

/// The column an agent named: its id, or its title without case.
fn column_on_board(conn: &Connection, project: &str, name: &str) -> Result<String, String> {
    let board_id =
        board_id_for(conn, project)?.ok_or_else(|| "This board no longer exists.".to_string())?;
    let needle = name.trim().to_lowercase();
    if needle.is_empty() {
        return Err("Name the column.".into());
    }
    board_columns(conn, &board_id)
        .map_err(sql)?
        .iter()
        .find(|(id, title)| id.as_str() == name.trim() || title.trim().to_lowercase() == needle)
        .map(|(id, _)| id.clone())
        .ok_or_else(|| format!("No column is named {} on this board.", name.trim()))
}

/// The first column of a board, making "To Do" when it has none.
fn first_column(conn: &Connection, project: &str, now: i64) -> Result<String, String> {
    let board_id =
        board_id_for(conn, project)?.ok_or_else(|| "This board no longer exists.".to_string())?;
    let columns = board_columns(conn, &board_id).map_err(sql)?;
    match columns.first() {
        Some((id, _)) => Ok(id.clone()),
        None => add_column(conn, &board_id, "To Do", now),
    }
}

/// The column a finished card belongs in, made when the board has none.
fn done_column(conn: &Connection, project: &str, now: i64) -> Result<String, String> {
    let board_id =
        board_id_for(conn, project)?.ok_or_else(|| "This board no longer exists.".to_string())?;
    let columns = board_columns(conn, &board_id).map_err(sql)?;
    match status_column(&columns, "finished") {
        Some(found) => Ok(found),
        None => add_column(conn, &board_id, "Done", now),
    }
}

/// The id an agent's card is filed under: the same request always reaches the
/// same card, so a retry never files a second one.
fn agent_card_id(session_id: &str, request_id: &str) -> String {
    let allowed =
        |character: char| character.is_ascii_alphanumeric() || matches!(character, '-' | '_');
    let session: String = session_id
        .chars()
        .filter(|c| allowed(*c))
        .take(48)
        .collect();
    let mut request: String = request_id
        .chars()
        .filter(|c| allowed(*c))
        .take(64)
        .collect();
    if request.is_empty() {
        request = uuid::Uuid::new_v4().simple().to_string();
    }
    let session = if session.is_empty() {
        uuid::Uuid::new_v4().simple().to_string()
    } else {
        session
    };
    format!("{AGENT_CARD_PREFIX}{session}-{request}")
}

/// A brief arrives as an object from an agent; the board stores its JSON.
fn brief_argument(value: &Value) -> Result<Option<String>, String> {
    match value {
        Value::Null => Ok(None),
        Value::String(text) => normalize_brief(text),
        Value::Object(_) => normalize_brief(&value.to_string()),
        _ => Err("The brief must be a JSON object.".into()),
    }
}

/// The card's brief with where it stands now replaced by `note`.
fn brief_with_note(brief: Option<&str>, note: &str) -> Result<Option<String>, String> {
    let mut object = brief
        .and_then(|brief| serde_json::from_str::<serde_json::Map<String, Value>>(brief).ok())
        .unwrap_or_default();
    object.insert("now".into(), json!(note));
    normalize_brief(&Value::Object(object).to_string())
}

/// One card as it appears in a list: enough to choose by, never the whole
/// notes. `kanban.read` returns the card whole.
fn agent_card_summary(card: &KanbanCard, column: &str) -> Value {
    let shown: String = card.notes.chars().take(LIST_NOTES_PREVIEW).collect();
    let truncated = shown.chars().count() < card.notes.chars().count();
    let done = card.checklist.iter().filter(|item| item.done).count();
    json!({
        "id": card.id,
        "column": column,
        "title": card.title,
        "notes": shown,
        "notesTruncated": truncated,
        "labels": card.labels,
        "assigneeIrgatId": card.assignee_irgat_id,
        "priority": card.priority,
        "dueAt": card.due_at,
        "archived": card.archived,
        "sessionId": card.session.as_ref().map(|session| session.id.clone()),
        "parentId": card.parent_id,
        "blockedBy": card.blocked_by,
        "checklist": { "done": done, "total": card.checklist.len() },
        "updatedAt": card.updated_at,
    })
}

/// One board as an agent reads it: its columns, and its cards.
fn agent_board_view(
    conn: &Connection,
    project: &str,
    include_archived: bool,
    assignee: Option<&str>,
) -> Result<Value, String> {
    let board = read_board(conn, project, include_archived)?;
    let columns = board
        .columns
        .iter()
        .map(|column| {
            let cards: Vec<Value> = column
                .cards
                .iter()
                .filter(|card| match assignee {
                    Some(assignee) => card.assignee_irgat_id.as_deref() == Some(assignee),
                    None => true,
                })
                .map(|card| agent_card_summary(card, &column.title))
                .collect();
            json!({ "id": column.id, "title": column.title, "cards": cards })
        })
        .collect::<Vec<_>>();
    Ok(json!({
        "id": board.id,
        "project": board.project,
        "title": board.title,
        "isCustom": board.is_custom,
        "columns": columns,
    }))
}

/// The whole card, with the board and the column it sits in.
fn card_response(conn: &Connection, card: &KanbanCard) -> Result<Value, String> {
    let board_id = column_board(conn, &card.column_id)?;
    let (project, title): (String, String) = conn
        .query_row(
            "SELECT project, IFNULL(title, '') FROM kanban_boards WHERE id = ?1",
            [&board_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(sql)?
        .ok_or_else(|| "This board no longer exists.".to_string())?;
    let column: Option<String> = conn
        .query_row(
            "SELECT title FROM kanban_columns WHERE id = ?1",
            [&card.column_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql)?;
    let mut value = serde_json::to_value(card).map_err(|error| error.to_string())?;
    if let Some(object) = value.as_object_mut() {
        object.insert(
            "sessionId".into(),
            json!(card.session.as_ref().map(|session| session.id.clone())),
        );
        object.insert("columnTitle".into(), json!(column));
        object.insert("boardProject".into(), json!(project));
        object.insert("boardTitle".into(), json!(project_title(&project, &title)));
    }
    Ok(value)
}

fn add_action<R: tauri::Runtime>(
    app: &AppHandle<R>,
    session_id: &str,
    cwd: &str,
    request_id: &str,
    input: &AddInput,
) -> Result<Value, String> {
    let store = kanban_store(app)?;
    let mut conn = store.lock_conn()?;
    let now = now_millis();
    let project = match requested_board(&input.board, &input.project) {
        Some(name) => resolve_agent_board(&mut conn, &name)?,
        None => agent_default_board(&mut conn, cwd)?,
    };
    let card_id = agent_card_id(session_id, request_id);
    let title = normalize_card_title(&input.title);
    let notes = normalize_notes(input.notes.as_deref().unwrap_or_default())?;
    let labels = normalize_labels(input.labels.as_deref().unwrap_or_default());
    let brief = match input.brief.as_ref() {
        Some(value) => brief_argument(value)?,
        None => None,
    };
    let assignee = match input.assignee_irgat_id.as_deref() {
        Some(value) => normalize_assignee(value)?,
        None => None,
    };
    let priority = match input.priority.as_deref() {
        Some(value) => normalize_priority(value)?,
        None => None,
    };
    let due_at = input.due_at.and_then(normalize_due_at);
    let checklist = match input.checklist.as_deref() {
        Some(items) => normalize_checklist(items)?,
        None => Vec::new(),
    };
    let tx = conn.transaction().map_err(sql)?;
    // A retried request finds the card it already filed, whole.
    if let Some(existing) = optional_card(&tx, &card_id)? {
        let response = card_response(&tx, &existing)?;
        tx.commit().map_err(sql)?;
        return Ok(response);
    }
    let board_id =
        board_id_for(&tx, &project)?.ok_or_else(|| "This board no longer exists.".to_string())?;
    let column_id = match input
        .column
        .as_deref()
        .map(str::trim)
        .filter(|c| !c.is_empty())
    {
        Some(name) => column_on_board(&tx, &project, name)?,
        None => first_column(&tx, &project, now)?,
    };
    let parent_id = input
        .parent_id
        .as_deref()
        .map(str::trim)
        .filter(|parent| !parent.is_empty());
    let blockers = blockers_json(&card_id, input.blocked_by.as_deref().unwrap_or_default())?;
    let parsed_blockers: Vec<String> = blockers
        .as_deref()
        .and_then(|json| serde_json::from_str(json).ok())
        .unwrap_or_default();
    validate_relations(&tx, &board_id, &card_id, parent_id, &parsed_blockers)?;
    let session = match input
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        Some(id) => {
            validate_id(id, "session")?;
            undismiss_session(&tx, id)?;
            Some(KanbanCardSession {
                id: id.to_string(),
                status: Some(session_status_for(&tx, id)?.to_string()),
                title: None,
                harness: None,
                saved: false,
            })
        }
        None => None,
    };
    let card = KanbanCard {
        id: card_id.clone(),
        column_id: column_id.clone(),
        title,
        notes,
        labels,
        created_at: now,
        updated_at: now,
        session,
        auto_title: None,
        parent_id: parent_id.map(str::to_string),
        blocked_by: parsed_blockers,
        brief,
        assignee_irgat_id: assignee,
        priority,
        due_at,
        checklist,
        archived: false,
    };
    insert_card_row(&tx, &card)?;
    place_card(&tx, &card_id, &column_id, &column_id, 0).map_err(sql)?;
    let stored = get_card(&tx, &card_id)?;
    let response = card_response(&tx, &stored)?;
    tx.commit().map_err(sql)?;
    let _ = app.emit(KANBAN_CHANGED_EVENT, ());
    Ok(response)
}

/// The state a session's saved transcript last settled in.
fn session_status_for(conn: &Connection, session_id: &str) -> Result<&'static str, String> {
    Ok(saved_session_status(conn, session_id)?.unwrap_or("draft"))
}

fn update_action<R: tauri::Runtime>(
    app: &AppHandle<R>,
    input: &UpdateInput,
) -> Result<Value, String> {
    validate_id(&input.card_id, "card")?;
    let store = kanban_store(app)?;
    let mut conn = store.lock_conn()?;
    let now = now_millis();
    let tx = conn.transaction().map_err(sql)?;
    let existing = get_card(&tx, &input.card_id)?;
    let text = KanbanCardInput {
        id: existing.id.clone(),
        title: input
            .title
            .clone()
            .unwrap_or_else(|| existing.title.clone()),
        notes: input
            .notes
            .clone()
            .unwrap_or_else(|| existing.notes.clone()),
        labels: input
            .labels
            .clone()
            .unwrap_or_else(|| existing.labels.clone()),
        assignee_irgat_id: input.assignee_irgat_id.clone(),
        priority: input.priority.clone(),
        due_at: input.due_at,
        checklist: input.checklist.clone(),
        archived: input.archived,
    };
    update_card(&tx, &text, now)?;
    if input.parent_id.is_some() || input.blocked_by.is_some() {
        let parent = match input.parent_id.as_deref() {
            Some(parent) => Some(parent.trim()).filter(|parent| !parent.is_empty()),
            None => existing.parent_id.as_deref(),
        };
        let blocked = input
            .blocked_by
            .clone()
            .unwrap_or_else(|| existing.blocked_by.clone());
        relate_card(&tx, &input.card_id, parent, &blocked, now)?;
    }
    if let Some(brief) = input.brief.as_ref() {
        let brief = brief_argument(brief)?;
        set_card_brief(&tx, &input.card_id, brief.as_deref(), now)?;
    }
    if let Some(session_id) = input.session_id.as_deref() {
        let session_id = session_id.trim();
        link_session(
            &tx,
            &input.card_id,
            Some(session_id).filter(|id| !id.is_empty()),
            now,
        )?;
    }
    let updated = get_card(&tx, &input.card_id)?;
    let response = card_response(&tx, &updated)?;
    tx.commit().map_err(sql)?;
    let _ = app.emit(KANBAN_CHANGED_EVENT, ());
    Ok(response)
}

fn move_action<R: tauri::Runtime>(app: &AppHandle<R>, input: &MoveInput) -> Result<Value, String> {
    validate_id(&input.card_id, "card")?;
    let store = kanban_store(app)?;
    let mut conn = store.lock_conn()?;
    let now = now_millis();
    let project = match requested_board(&input.board, &input.project) {
        Some(name) => resolve_agent_board(&mut conn, &name)?,
        None => card_project(&conn, &input.card_id)?
            .ok_or_else(|| "This card no longer exists.".to_string())?,
    };
    let column_id = column_on_board(&conn, &project, &input.column)?;
    move_card(&mut conn, &input.card_id, &column_id, 0, now)?;
    let moved = get_card(&conn, &input.card_id)?;
    let response = card_response(&conn, &moved)?;
    drop(conn);
    let _ = app.emit(KANBAN_CHANGED_EVENT, ());
    Ok(response)
}

fn done_action<R: tauri::Runtime>(app: &AppHandle<R>, input: &DoneInput) -> Result<Value, String> {
    validate_id(&input.card_id, "card")?;
    let store = kanban_store(app)?;
    let mut conn = store.lock_conn()?;
    let now = now_millis();
    let tx = conn.transaction().map_err(sql)?;
    let card = get_card(&tx, &input.card_id)?;
    let project = column_project(&tx, &card.column_id)?
        .ok_or_else(|| "This card no longer exists.".to_string())?;
    let column_id = done_column(&tx, &project, now)?;
    let mut ids = card_ids(&tx, &column_id, &input.card_id).map_err(sql)?;
    ids.insert(0, input.card_id.clone());
    write_card_positions(&tx, &column_id, &ids).map_err(sql)?;
    if card.column_id != column_id {
        let rest = card_ids(&tx, &card.column_id, &input.card_id).map_err(sql)?;
        write_card_positions(&tx, &card.column_id, &rest).map_err(sql)?;
        tx.execute(
            "UPDATE kanban_cards SET updated_at = ?1 WHERE id = ?2",
            params![now, input.card_id],
        )
        .map_err(sql)?;
    }
    if let Some(note) = input
        .note
        .as_deref()
        .map(str::trim)
        .filter(|note| !note.is_empty())
    {
        let brief = brief_with_note(card.brief.as_deref(), note)?;
        tx.execute(
            "UPDATE kanban_cards SET brief = ?1, updated_at = ?2 WHERE id = ?3",
            params![brief, now, input.card_id],
        )
        .map_err(sql)?;
    }
    let done = get_card(&tx, &input.card_id)?;
    let response = card_response(&tx, &done)?;
    tx.commit().map_err(sql)?;
    let _ = app.emit(KANBAN_CHANGED_EVENT, ());
    Ok(response)
}

fn delete_action<R: tauri::Runtime>(
    app: &AppHandle<R>,
    now: i64,
    input: &DeleteInput,
) -> Result<Value, String> {
    validate_id(&input.card_id, "card")?;
    let store = kanban_store(app)?;
    let mut conn = store.lock_conn()?;
    let card = get_card(&conn, &input.card_id)?;
    // Only a card this agent filed can be dropped for good: a card the user
    // wrote is archived, and stays recoverable.
    let permanent = input.permanent == Some(true) && card.id.starts_with(AGENT_CARD_PREFIX);
    if permanent {
        delete_card(&mut conn, &input.card_id)?;
    } else if !card.archived {
        set_card_meta(
            &conn,
            &input.card_id,
            None,
            None,
            None,
            None,
            Some(true),
            now,
        )?;
    }
    drop(conn);
    let _ = app.emit(KANBAN_CHANGED_EVENT, ());
    Ok(json!({
        "id": input.card_id,
        "archived": !permanent,
        "deleted": permanent,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The board a window opens: no archived cards.
    fn load_board(conn: &mut Connection, project: &str) -> Result<KanbanBoard, String> {
        load_board_with(conn, project, false)
    }

    fn input(id: &str, title: &str) -> KanbanCardInput {
        KanbanCardInput {
            id: id.into(),
            title: title.into(),
            notes: String::new(),
            labels: Vec::new(),
            assignee_irgat_id: None,
            priority: None,
            due_at: None,
            checklist: None,
            archived: None,
        }
    }

    fn titles(column: &KanbanColumn) -> Vec<&str> {
        column
            .cards
            .iter()
            .map(|card| card.title.as_str())
            .collect()
    }

    #[test]
    fn a_board_starts_with_the_default_columns_once() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let first = load_board(&mut conn, "/work/app/").unwrap();
        assert_eq!(first.project, "/work/app");
        assert_eq!(
            first
                .columns
                .iter()
                .map(|column| column.title.as_str())
                .collect::<Vec<_>>(),
            DEFAULT_COLUMNS
        );
        let again = load_board(&mut conn, "/work/app").unwrap();
        assert_eq!(again.id, first.id);
        assert_eq!(again.columns.len(), 4);
        assert!(load_board(&mut conn, "  ").is_err());
    }

    #[test]
    fn boards_are_scoped_per_project() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let app = load_board(&mut conn, "/work/app").unwrap();
        let api = load_board(&mut conn, "/work/api").unwrap();
        assert_ne!(app.id, api.id);
        create_card(&mut conn, &app.columns[0].id, &input("c1", "Ship"), None, 1).unwrap();
        assert_eq!(
            load_board(&mut conn, "/work/app").unwrap().columns[0]
                .cards
                .len(),
            1
        );
        assert!(load_board(&mut conn, "/work/api").unwrap().columns[0]
            .cards
            .is_empty());
        // Moving across boards transfers the card cleanly to the target column.
        move_card(&mut conn, "c1", &api.columns[1].id, 0, 2).unwrap();
        assert!(load_board(&mut conn, "/work/app").unwrap().columns[0]
            .cards
            .is_empty());
        assert_eq!(
            load_board(&mut conn, "/work/api").unwrap().columns[1].cards[0].id,
            "c1"
        );
    }

    #[test]
    fn cards_are_created_in_place_and_normalized() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let board = load_board(&mut conn, "/work/app").unwrap();
        let backlog = &board.columns[0].id;
        create_card(&mut conn, backlog, &input("a", "First"), None, 1).unwrap();
        create_card(&mut conn, backlog, &input("b", "Second"), None, 1).unwrap();
        let top = create_card(
            &mut conn,
            backlog,
            &KanbanCardInput {
                id: "c".into(),
                title: "  Fix\nlogin   flow ".into(),
                notes: "line\r\nnext".into(),
                labels: vec![
                    "Bug".into(),
                    "#bug".into(),
                    "needs review".into(),
                    "p1".into(),
                    "extra".into(),
                ],
                ..input("c", "")
            },
            Some(0),
            5,
        )
        .unwrap();
        assert_eq!(top.title, "Fix login flow");
        assert_eq!(top.notes, "line\nnext");
        assert_eq!(top.labels, vec!["bug", "needs-review", "p1"]);
        assert_eq!((top.created_at, top.updated_at), (5, 5));
        let board = load_board(&mut conn, "/work/app").unwrap();
        assert_eq!(
            titles(&board.columns[0]),
            vec!["Fix login flow", "First", "Second"]
        );
        assert!(create_card(&mut conn, "missing", &input("d", "Lost"), None, 1).is_err());
        assert!(create_card(&mut conn, backlog, &input("bad id", "Nope"), None, 1).is_err());
    }

    #[test]
    fn updates_only_touch_the_timestamp_when_something_changed() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let board = load_board(&mut conn, "/work/app").unwrap();
        create_card(
            &mut conn,
            &board.columns[0].id,
            &input("a", "Plan"),
            None,
            10,
        )
        .unwrap();
        let same = update_card(&conn, &input("a", "Plan"), 20).unwrap();
        assert_eq!(same.updated_at, 10);
        let edited = update_card(
            &conn,
            &KanbanCardInput {
                notes: "## Steps".into(),
                ..input("a", "")
            },
            30,
        )
        .unwrap();
        assert_eq!(edited.title, "Untitled");
        assert_eq!(edited.notes, "## Steps");
        assert_eq!((edited.created_at, edited.updated_at), (10, 30));
        assert!(update_card(&conn, &input("gone", "x"), 40).is_err());
        let huge = KanbanCardInput {
            notes: "x".repeat(NOTES_MAX + 1),
            ..input("a", "Plan")
        };
        assert!(update_card(&conn, &huge, 50).is_err());
    }

    #[test]
    fn moving_cards_renumbers_both_columns() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let board = load_board(&mut conn, "/work/app").unwrap();
        let (backlog, doing) = (&board.columns[0].id, &board.columns[1].id);
        for (id, title) in [("a", "A"), ("b", "B"), ("c", "C")] {
            create_card(&mut conn, backlog, &input(id, title), None, 1).unwrap();
        }
        move_card(&mut conn, "c", backlog, 0, 2).unwrap();
        let board_now = load_board(&mut conn, "/work/app").unwrap();
        assert_eq!(titles(&board_now.columns[0]), vec!["C", "A", "B"]);
        assert_eq!(board_now.columns[0].cards[0].updated_at, 1);

        move_card(&mut conn, "a", doing, 99, 3).unwrap();
        move_card(&mut conn, "b", doing, 0, 4).unwrap();
        let board_now = load_board(&mut conn, "/work/app").unwrap();
        assert_eq!(titles(&board_now.columns[0]), vec!["C"]);
        assert_eq!(titles(&board_now.columns[1]), vec!["B", "A"]);
        assert_eq!(board_now.columns[1].cards[1].updated_at, 3);
        let positions: Vec<i64> = conn
            .prepare("SELECT position FROM kanban_cards WHERE column_id = ?1 ORDER BY position")
            .unwrap()
            .query_map([doing], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(positions, vec![0, 1]);
    }

    #[test]
    fn a_deleted_card_restores_with_its_identity_and_place() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let board = load_board(&mut conn, "/work/app").unwrap();
        let backlog = &board.columns[0].id;
        for (id, title) in [("a", "A"), ("b", "B"), ("c", "C")] {
            create_card(&mut conn, backlog, &input(id, title), None, 7).unwrap();
        }
        let deleted = load_board(&mut conn, "/work/app").unwrap().columns[0].cards[1].clone();
        delete_card(&mut conn, "b").unwrap();
        delete_card(&mut conn, "b").unwrap();
        assert_eq!(
            titles(&load_board(&mut conn, "/work/app").unwrap().columns[0]),
            vec!["A", "C"]
        );
        let restored = restore_card(&mut conn, &deleted, 1).unwrap();
        assert_eq!(restored.created_at, 7);
        assert_eq!(
            titles(&load_board(&mut conn, "/work/app").unwrap().columns[0]),
            vec!["A", "B", "C"]
        );
        assert!(restore_card(&mut conn, &deleted, 1).is_err());
    }

    #[test]
    fn deleting_a_column_takes_its_cards_and_undo_brings_both_back() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let board = load_board(&mut conn, "/work/app").unwrap();
        let review = board.columns[2].id.clone();
        create_card(&mut conn, &review, &input("a", "A"), None, 1).unwrap();
        create_card(&mut conn, &review, &input("b", "B"), None, 1).unwrap();
        let snapshot = load_board(&mut conn, "/work/app").unwrap().columns[2].clone();
        delete_column(&mut conn, &review).unwrap();
        let after = load_board(&mut conn, "/work/app").unwrap();
        assert_eq!(after.columns.len(), 3);
        let orphans: i64 = conn
            .query_row("SELECT COUNT(*) FROM kanban_cards", [], |row| row.get(0))
            .unwrap();
        assert_eq!(orphans, 0);

        restore_column(&mut conn, &board.id, &snapshot, 2).unwrap();
        let restored = load_board(&mut conn, "/work/app").unwrap();
        assert_eq!(restored.columns[2].title, "Review");
        assert_eq!(titles(&restored.columns[2]), vec!["A", "B"]);
        assert_eq!(restored.columns[3].title, "Done");
    }

    #[test]
    fn columns_can_be_added_renamed_and_reordered() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let board = load_board(&mut conn, "/work/app").unwrap();
        let blocked = create_column(&mut conn, &board.id, "blocked", " Blocked ", 3).unwrap();
        assert_eq!(blocked.title, "Blocked");
        move_column(&mut conn, "blocked", 1).unwrap();
        rename_column(&conn, "blocked", "Waiting", 4).unwrap();
        assert!(rename_column(&conn, "blocked", "   ", 5).is_err());
        assert!(rename_column(&conn, "missing", "Name", 5).is_err());
        let names: Vec<String> = load_board(&mut conn, "/work/app")
            .unwrap()
            .columns
            .into_iter()
            .map(|column| column.title)
            .collect();
        assert_eq!(
            names,
            vec!["Backlog", "Waiting", "In progress", "Review", "Done"]
        );
        for index in names.len()..COLUMNS_MAX {
            create_column(&mut conn, &board.id, &format!("col-{index}"), "More", 6).unwrap();
        }
        assert!(create_column(&mut conn, &board.id, "one-too-many", "More", 7).is_err());
    }

    #[test]
    fn the_board_survives_reopening_the_database() {
        let path = std::env::temp_dir().join(format!(
            "irgat-kanban-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let board_id = {
            let store = SessionStore::open(path.join("test.db")).unwrap();
            let mut conn = store.lock_conn().unwrap();
            let board = load_board(&mut conn, "/work/app").unwrap();
            create_card(
                &mut conn,
                &board.columns[1].id,
                &input("a", "Kept"),
                None,
                1,
            )
            .unwrap();
            board.id
        };
        {
            let store = SessionStore::open(path.join("test.db")).unwrap();
            let mut conn = store.lock_conn().unwrap();
            let board = load_board(&mut conn, "/work/app").unwrap();
            assert_eq!(board.id, board_id);
            assert_eq!(titles(&board.columns[1]), vec!["Kept"]);
        }
        std::fs::remove_dir_all(path).unwrap();
    }

    fn save_session(conn: &Connection, id: &str, title: &str, blocks: serde_json::Value) {
        conn.execute(
            "INSERT INTO sessions (id, cwd, harness, model, runtime_mode, title, blocks_json, created_at, updated_at)
             VALUES (?1, '/work/app', 'claude', 'default', 'default', ?2, ?3, 1, 1)",
            params![id, title, blocks.to_string()],
        )
        .unwrap();
    }

    #[test]
    fn status_comes_from_the_last_sent_turn() {
        let turn = |extra: serde_json::Value| {
            let mut blocks = vec![
                serde_json::json!({ "id": "u0", "role": "user", "text": "first" }),
                serde_json::json!({ "id": "e0", "role": "system", "notice": "error", "text": "old" }),
                serde_json::json!({ "id": "u1", "role": "user", "text": "again" }),
            ];
            if !extra.is_null() {
                blocks.push(extra);
            }
            serde_json::Value::Array(blocks).to_string()
        };
        assert_eq!(status_from_blocks("[]"), "draft");
        assert_eq!(
            status_from_blocks(
                &serde_json::json!([{ "id": "d", "role": "user", "draft": true }]).to_string()
            ),
            "draft"
        );
        assert_eq!(
            status_from_blocks(&turn(serde_json::Value::Null)),
            "finished"
        );
        assert_eq!(
            status_from_blocks(&turn(
                serde_json::json!({ "id": "e1", "role": "system", "notice": "error" })
            )),
            "failed"
        );
        assert_eq!(
            status_from_blocks(&turn(
                serde_json::json!({ "id": "i1", "role": "system", "notice": "interrupt" })
            )),
            "stopped"
        );
        assert_eq!(status_from_blocks("not json"), "draft");
    }

    #[test]
    fn cards_link_to_sessions_and_read_their_titles() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let board = load_board(&mut conn, "/work/app").unwrap();
        create_card(
            &mut conn,
            &board.columns[0].id,
            &input("a", "Fix login"),
            None,
            1,
        )
        .unwrap();
        save_session(
            &conn,
            "s1",
            "Login redirect",
            serde_json::json!([
                { "id": "u", "role": "user", "text": "fix it" },
                { "id": "e", "role": "system", "notice": "error", "text": "boom" }
            ]),
        );

        let linked = link_session(&conn, "a", Some("s1"), 5).unwrap();
        assert_eq!(
            linked.session,
            Some(KanbanCardSession {
                id: "s1".into(),
                status: Some("failed".into()),
                title: Some("Login redirect".into()),
                harness: Some("claude".into()),
                saved: true,
            })
        );
        assert_eq!(linked.updated_at, 5);

        let draft = link_session(&conn, "a", Some("unsaved"), 6).unwrap();
        let session = draft.session.unwrap();
        assert_eq!(session.status.as_deref(), Some("draft"));
        assert!(!session.saved);
        assert_eq!(session.title, None);

        let cleared = link_session(&conn, "a", None, 7).unwrap();
        assert_eq!(cleared.session, None);
        assert!(link_session(&conn, "a", Some("bad id!"), 8).is_err());
        assert!(link_session(&conn, "missing", Some("s1"), 8).is_err());
    }

    #[test]
    fn session_status_updates_every_linked_card_once() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let app = load_board(&mut conn, "/work/app").unwrap();
        let api = load_board(&mut conn, "/work/api").unwrap();
        create_card(&mut conn, &app.columns[0].id, &input("a", "One"), None, 1).unwrap();
        create_card(&mut conn, &api.columns[0].id, &input("b", "Two"), None, 1).unwrap();
        create_card(&mut conn, &api.columns[1].id, &input("c", "Other"), None, 1).unwrap();
        link_session(&conn, "a", Some("s1"), 2).unwrap();
        link_session(&conn, "b", Some("s1"), 2).unwrap();
        link_session(&conn, "c", Some("s2"), 2).unwrap();

        let mut changed = record_session_status(&conn, "s1", "running").unwrap();
        changed.sort();
        assert_eq!(changed, vec!["/work/api", "/work/app"]);
        assert!(record_session_status(&conn, "s1", "running")
            .unwrap()
            .is_empty());
        assert!(record_session_status(&conn, "s1", "exploded").is_err());
        assert_eq!(
            get_card(&conn, "a")
                .unwrap()
                .session
                .unwrap()
                .status
                .as_deref(),
            Some("running")
        );
        assert_eq!(get_card(&conn, "a").unwrap().updated_at, 2);
        assert_eq!(
            get_card(&conn, "c")
                .unwrap()
                .session
                .unwrap()
                .status
                .as_deref(),
            Some("draft")
        );

        let links = session_links(&conn).unwrap();
        assert_eq!(
            links
                .iter()
                .map(|link| (
                    link.session_id.as_str(),
                    link.card_id.as_str(),
                    link.project.as_str()
                ))
                .collect::<Vec<_>>(),
            vec![
                ("s1", "b", "/work/api"),
                ("s2", "c", "/work/api"),
                ("s1", "a", "/work/app")
            ]
        );
    }

    #[test]
    fn restoring_a_card_or_column_keeps_its_session() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let board = load_board(&mut conn, "/work/app").unwrap();
        let column = board.columns[0].id.clone();
        create_card(&mut conn, &column, &input("a", "Linked"), None, 1).unwrap();
        let card = link_session(&conn, "a", Some("s1"), 2).unwrap();
        record_session_status(&conn, "s1", "finished").unwrap();
        let card = KanbanCard {
            session: get_card(&conn, "a").unwrap().session,
            ..card
        };
        delete_card(&mut conn, "a").unwrap();
        let restored = restore_card(&mut conn, &card, 0).unwrap();
        assert_eq!(restored.session, card.session);

        let full = load_board(&mut conn, "/work/app").unwrap().columns[0].clone();
        delete_column(&mut conn, &column).unwrap();
        restore_column(&mut conn, &board.id, &full, 0).unwrap();
        let again = get_card(&conn, "a").unwrap();
        assert_eq!(again.session.unwrap().status.as_deref(), Some("finished"));
    }

    fn live(id: &str, title: &str, status: &str) -> KanbanSessionSync {
        KanbanSessionSync {
            session_id: id.into(),
            title: title.into(),
            status: Some(status.into()),
            backfill: false,
            force: false,
        }
    }

    fn saved(id: &str, title: &str) -> KanbanSessionSync {
        KanbanSessionSync {
            status: None,
            backfill: true,
            ..live(id, title, "draft")
        }
    }

    fn column_of(board: &KanbanBoard, session_id: &str) -> Option<String> {
        board.columns.iter().find_map(|column| {
            column
                .cards
                .iter()
                .any(|card| card.session.as_ref().map(|s| s.id.as_str()) == Some(session_id))
                .then(|| column.title.clone())
        })
    }

    fn card_for(board: &KanbanBoard, session_id: &str) -> KanbanCard {
        board
            .columns
            .iter()
            .flat_map(|column| &column.cards)
            .find(|card| card.session.as_ref().map(|s| s.id.as_str()) == Some(session_id))
            .cloned()
            .unwrap()
    }

    #[test]
    fn sessions_land_in_the_column_for_their_state() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let changed = sync_sessions(
            &mut conn,
            "/work/app/",
            &[
                live("draft", "Plan it", "draft"),
                live("run", "Build it", "running"),
                live("ask", "Ask first", "needs-input"),
                live("done", "Shipped", "finished"),
                live("boom", "Broke", "failed"),
                live("newer", "Also asking", "needs-input"),
            ],
            10,
        )
        .unwrap();
        assert_eq!(changed, vec!["/work/app"]);
        let board = load_board(&mut conn, "/work/app").unwrap();
        assert_eq!(titles(&board.columns[0]), vec!["Plan it"]);
        assert_eq!(titles(&board.columns[1]), vec!["Build it"]);
        assert_eq!(
            titles(&board.columns[2]),
            vec!["Also asking", "Broke", "Ask first"]
        );
        assert_eq!(titles(&board.columns[3]), vec!["Shipped"]);
        let card = card_for(&board, "ask");
        assert_eq!(card.auto_title.as_deref(), Some("Ask first"));
        assert_eq!(card.session.unwrap().status.as_deref(), Some("needs-input"));

        let again = sync_sessions(
            &mut conn,
            "/work/app",
            &[live("ask", "Ask first", "needs-input")],
            11,
        )
        .unwrap();
        assert!(again.is_empty());
        assert!(sync_sessions(&mut conn, "/work/app", &[live("x", "X", "exploded")], 12).is_err());
    }

    #[test]
    fn cards_follow_state_changes_but_keep_a_manual_place_until_the_next_one() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        sync_sessions(
            &mut conn,
            "/work/app",
            &[live("s1", "Fix login", "running")],
            1,
        )
        .unwrap();
        let review = load_board(&mut conn, "/work/app").unwrap().columns[2]
            .id
            .clone();
        create_card(&mut conn, &review, &input("manual", "Read docs"), None, 1).unwrap();
        sync_sessions(
            &mut conn,
            "/work/app",
            &[live("s1", "Fix login", "needs-input")],
            2,
        )
        .unwrap();
        let board = load_board(&mut conn, "/work/app").unwrap();
        assert_eq!(titles(&board.columns[2]), vec!["Fix login", "Read docs"]);
        assert_eq!(card_for(&board, "s1").updated_at, 2);

        sync_sessions(
            &mut conn,
            "/work/app",
            &[live("s1", "Fix login", "finished")],
            3,
        )
        .unwrap();
        let board = load_board(&mut conn, "/work/app").unwrap();
        assert_eq!(column_of(&board, "s1").as_deref(), Some("Done"));

        let card = card_for(&board, "s1");
        move_card(&mut conn, &card.id, &board.columns[0].id, 0, 4).unwrap();
        sync_sessions(
            &mut conn,
            "/work/app",
            &[live("s1", "Fix login", "finished")],
            5,
        )
        .unwrap();
        let board = load_board(&mut conn, "/work/app").unwrap();
        assert_eq!(column_of(&board, "s1").as_deref(), Some("Backlog"));

        sync_sessions(
            &mut conn,
            "/work/app",
            &[live("s1", "Fix login", "running")],
            6,
        )
        .unwrap();
        let board = load_board(&mut conn, "/work/app").unwrap();
        assert_eq!(column_of(&board, "s1").as_deref(), Some("In progress"));
    }

    #[test]
    fn renamed_and_missing_columns_still_sync() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let board = load_board(&mut conn, "/work/app").unwrap();
        rename_column(&conn, &board.columns[1].id, "Doing", 1).unwrap();
        delete_column(&mut conn, &board.columns[2].id).unwrap();
        sync_sessions(
            &mut conn,
            "/work/app",
            &[
                live("run", "Run", "running"),
                live("ask", "Ask", "needs-input"),
            ],
            2,
        )
        .unwrap();
        let board = load_board(&mut conn, "/work/app").unwrap();
        assert_eq!(column_of(&board, "run").as_deref(), Some("Doing"));
        assert_eq!(column_of(&board, "ask").as_deref(), Some("Backlog"));
        // With no Review column the card stays where it is.
        sync_sessions(
            &mut conn,
            "/work/app",
            &[live("run", "Run", "needs-input")],
            3,
        )
        .unwrap();
        let board = load_board(&mut conn, "/work/app").unwrap();
        assert_eq!(column_of(&board, "run").as_deref(), Some("Doing"));
    }

    #[test]
    fn an_auto_title_follows_the_session_until_the_user_edits_it() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        sync_sessions(
            &mut conn,
            "/work/app",
            &[live("s1", "New session", "running")],
            1,
        )
        .unwrap();
        sync_sessions(
            &mut conn,
            "/work/app",
            &[live("s1", "Fix the login redirect", "running")],
            2,
        )
        .unwrap();
        let card = card_for(&load_board(&mut conn, "/work/app").unwrap(), "s1");
        assert_eq!(card.title, "Fix the login redirect");
        update_card(&conn, &input(&card.id, "Login (mine)"), 3).unwrap();
        sync_sessions(
            &mut conn,
            "/work/app",
            &[live("s1", "Something else", "finished")],
            4,
        )
        .unwrap();
        let card = card_for(&load_board(&mut conn, "/work/app").unwrap(), "s1");
        assert_eq!(card.title, "Login (mine)");
    }

    #[test]
    fn a_dismissed_session_stays_off_until_it_needs_attention_again() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        sync_sessions(&mut conn, "/work/app", &[live("s1", "Task", "running")], 1).unwrap();
        let card = card_for(&load_board(&mut conn, "/work/app").unwrap(), "s1");
        delete_card(&mut conn, &card.id).unwrap();

        let still =
            sync_sessions(&mut conn, "/work/app", &[live("s1", "Task", "running")], 2).unwrap();
        assert!(still.is_empty());
        sync_sessions(&mut conn, "/work/app", &[live("s1", "Task", "finished")], 3).unwrap();
        assert_eq!(
            column_of(&load_board(&mut conn, "/work/app").unwrap(), "s1"),
            None
        );

        sync_sessions(&mut conn, "/work/app", &[live("s1", "Task", "running")], 4).unwrap();
        let board = load_board(&mut conn, "/work/app").unwrap();
        assert_eq!(column_of(&board, "s1").as_deref(), Some("In progress"));

        // Undo brings the card back and forgets the dismissal.
        let card = card_for(&board, "s1");
        delete_card(&mut conn, &card.id).unwrap();
        restore_card(&mut conn, &card, 0).unwrap();
        delete_card(&mut conn, &card.id).unwrap();
        sync_sessions(
            &mut conn,
            "/work/app",
            &[live("s1", "Task", "needs-input")],
            5,
        )
        .unwrap();
        assert_eq!(
            column_of(&load_board(&mut conn, "/work/app").unwrap(), "s1").as_deref(),
            Some("Review")
        );
    }

    #[test]
    fn asking_for_a_dismissed_session_files_it_again() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        sync_sessions(&mut conn, "/work/app", &[live("s1", "Task", "finished")], 1).unwrap();
        let card = card_for(&load_board(&mut conn, "/work/app").unwrap(), "s1");
        link_session(&conn, &card.id, None, 2).unwrap();
        sync_sessions(&mut conn, "/work/app", &[live("s1", "Task", "finished")], 3).unwrap();
        let board = load_board(&mut conn, "/work/app").unwrap();
        assert_eq!(column_of(&board, "s1"), None);
        assert_eq!(card_count(&board), 1);

        let forced = KanbanSessionSync {
            force: true,
            ..live("s1", "Task", "finished")
        };
        sync_sessions(&mut conn, "/work/app", &[forced], 4).unwrap();
        assert_eq!(
            column_of(&load_board(&mut conn, "/work/app").unwrap(), "s1").as_deref(),
            Some("Done")
        );
    }

    fn card_count(board: &KanbanBoard) -> usize {
        board.columns.iter().map(|column| column.cards.len()).sum()
    }

    #[test]
    fn saved_sessions_backfill_without_moving_or_reviving_anything() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let finished = serde_json::json!([{ "id": "u", "role": "user", "text": "go" }]);
        save_session(&conn, "old", "Old work", finished.clone());
        save_session(&conn, "live", "Live work", finished.clone());
        save_session(&conn, "gone", "Dismissed", finished);
        sync_sessions(
            &mut conn,
            "/work/app",
            &[live("live", "Live work", "running")],
            1,
        )
        .unwrap();
        sync_sessions(
            &mut conn,
            "/work/app",
            &[live("gone", "Dismissed", "finished")],
            1,
        )
        .unwrap();
        let gone = card_for(&load_board(&mut conn, "/work/app").unwrap(), "gone");
        delete_card(&mut conn, &gone.id).unwrap();

        sync_sessions(
            &mut conn,
            "/work/app",
            &[
                saved("old", "Old work"),
                saved("live", "Live work"),
                saved("gone", "Dismissed"),
                saved("unsaved", "Never saved"),
            ],
            2,
        )
        .unwrap();
        let board = load_board(&mut conn, "/work/app").unwrap();
        assert_eq!(column_of(&board, "old").as_deref(), Some("Done"));
        assert_eq!(column_of(&board, "live").as_deref(), Some("In progress"));
        assert_eq!(column_of(&board, "gone"), None);
        assert_eq!(column_of(&board, "unsaved"), None);
        // A backfill never touches the dismissal, so a still-finished session stays off.
        sync_sessions(
            &mut conn,
            "/work/app",
            &[live("gone", "Dismissed", "finished")],
            3,
        )
        .unwrap();
        assert_eq!(
            column_of(&load_board(&mut conn, "/work/app").unwrap(), "gone"),
            None
        );
    }

    #[test]
    fn linking_a_session_absorbs_its_untouched_auto_card() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        sync_sessions(
            &mut conn,
            "/work/app",
            &[live("s1", "Auto", "running"), live("s2", "Kept", "running")],
            1,
        )
        .unwrap();
        let board = load_board(&mut conn, "/work/app").unwrap();
        let kept = card_for(&board, "s2");
        update_card(
            &conn,
            &KanbanCardInput {
                notes: "my notes".into(),
                ..input(&kept.id, "Kept")
            },
            2,
        )
        .unwrap();
        create_card(
            &mut conn,
            &board.columns[0].id,
            &input("mine", "Mine"),
            None,
            2,
        )
        .unwrap();
        link_session(&conn, "mine", Some("s1"), 3).unwrap();
        assert_eq!(
            absorb_auto_cards(&conn, "s1", "mine").unwrap(),
            vec!["/work/app"]
        );
        sync_sessions(&mut conn, "/work/app", &[live("s1", "Auto", "running")], 4).unwrap();
        link_session(&conn, "mine", Some("s2"), 5).unwrap();
        assert!(absorb_auto_cards(&conn, "s2", "mine").unwrap().is_empty());
        let board = load_board(&mut conn, "/work/app").unwrap();
        assert_eq!(titles(&board.columns[1]), vec!["Mine", "Kept"]);
        assert_eq!(card_for(&board, "s2").title, "Mine");
        // Relinking "mine" away from s1 dismissed it, so it is not filed again.
        sync_sessions(&mut conn, "/work/app", &[live("s1", "Auto", "running")], 6).unwrap();
        assert_eq!(
            column_of(&load_board(&mut conn, "/work/app").unwrap(), "s1"),
            None
        );
    }

    #[test]
    fn deleting_a_column_dismisses_its_sessions_and_undo_restores_them() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        sync_sessions(
            &mut conn,
            "/work/app",
            &[live("s1", "Done work", "finished")],
            1,
        )
        .unwrap();
        let board = load_board(&mut conn, "/work/app").unwrap();
        let done = board.columns[3].clone();
        delete_column(&mut conn, &done.id).unwrap();
        sync_sessions(
            &mut conn,
            "/work/app",
            &[live("s1", "Done work", "finished")],
            2,
        )
        .unwrap();
        assert_eq!(card_count(&load_board(&mut conn, "/work/app").unwrap()), 0);
        restore_column(&mut conn, &board.id, &done, 3).unwrap();
        let restored = card_for(&load_board(&mut conn, "/work/app").unwrap(), "s1");
        assert_eq!(restored.auto_title.as_deref(), Some("Done work"));
        let dismissals: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM kanban_session_dismissals",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(dismissals, 0);
    }

    #[test]
    fn an_existing_board_table_gains_the_session_columns() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE kanban_cards (
               id TEXT PRIMARY KEY, column_id TEXT NOT NULL, title TEXT NOT NULL,
               notes TEXT NOT NULL DEFAULT '', labels_json TEXT NOT NULL DEFAULT '[]',
               position INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
             );
             INSERT INTO kanban_cards VALUES ('a', 'col', 'Old', '', '[]', 0, 1, 1);",
        )
        .unwrap();
        ensure_tables(&conn).unwrap();
        ensure_tables(&conn).unwrap();
        let session: Option<String> = conn
            .query_row(
                "SELECT session_id FROM kanban_cards WHERE id = 'a'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(session, None);
        let auto: Option<String> = conn
            .query_row(
                "SELECT auto_title FROM kanban_cards WHERE id = 'a'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(auto, None);
    }

    #[test]
    fn a_card_takes_a_parent_and_blockers_on_its_own_board() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let board = load_board(&mut conn, "/work/app").unwrap();
        let other = load_board(&mut conn, "/work/other").unwrap();
        let column = board.columns[0].id.clone();
        for id in ["parent", "child", "first", "second"] {
            create_card(&mut conn, &column, &input(id, id), None, 1).unwrap();
        }
        create_card(
            &mut conn,
            &other.columns[0].id,
            &input("far", "far"),
            None,
            1,
        )
        .unwrap();

        let child = relate_card(
            &conn,
            "child",
            Some("parent"),
            &[
                "first".into(),
                "second".into(),
                "first".into(),
                "child".into(),
            ],
            5,
        )
        .unwrap();
        assert_eq!(child.parent_id.as_deref(), Some("parent"));
        assert_eq!(child.blocked_by, vec!["first", "second"]);
        assert_eq!(child.updated_at, 5);
        let read = load_board(&mut conn, "/work/app").unwrap();
        let again = read.columns[0]
            .cards
            .iter()
            .find(|card| card.id == "child")
            .unwrap();
        assert_eq!(again.blocked_by, vec!["first", "second"]);

        assert!(relate_card(&conn, "child", Some("child"), &[], 6).is_err());
        assert!(relate_card(&conn, "parent", Some("child"), &[], 6).is_err());
        assert!(relate_card(&conn, "child", Some("far"), &[], 6).is_err());
        assert!(relate_card(&conn, "child", None, &["far".into()], 6).is_err());
        assert!(relate_card(&conn, "child", None, &["missing".into()], 6).is_err());

        let cleared = relate_card(&conn, "child", None, &[], 7).unwrap();
        assert_eq!(cleared.parent_id, None);
        assert!(cleared.blocked_by.is_empty());
    }

    #[test]
    fn a_brief_is_a_json_object_and_survives_undo() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let board = load_board(&mut conn, "/work/app").unwrap();
        let column = board.columns[0].id.clone();
        create_card(&mut conn, &column, &input("a", "A"), None, 1).unwrap();
        create_card(&mut conn, &column, &input("b", "B"), None, 1).unwrap();
        assert!(set_card_brief(&conn, "a", Some("[1]"), 2).is_err());
        assert!(set_card_brief(&conn, "a", Some("not json"), 2).is_err());
        let card = set_card_brief(&conn, "a", Some(r#"{"goal":"Ship it"}"#), 3).unwrap();
        assert_eq!(card.brief.as_deref(), Some(r#"{"goal":"Ship it"}"#));
        let card = relate_card(&conn, "a", None, &["b".into()], 4).unwrap();

        delete_card(&mut conn, "a").unwrap();
        let restored = restore_card(&mut conn, &card, 0).unwrap();
        assert_eq!(restored.brief, card.brief);
        assert_eq!(restored.blocked_by, vec!["b"]);

        let cleared = set_card_brief(&conn, "a", Some("{}"), 5).unwrap();
        assert_eq!(cleared.brief, None);
    }

    #[test]
    fn old_boards_gain_the_new_card_columns() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE kanban_cards (
               id TEXT PRIMARY KEY,
               column_id TEXT NOT NULL,
               title TEXT NOT NULL,
               notes TEXT NOT NULL DEFAULT '',
               labels_json TEXT NOT NULL DEFAULT '[]',
               position INTEGER NOT NULL,
               created_at INTEGER NOT NULL,
               updated_at INTEGER NOT NULL
             );
             INSERT INTO kanban_cards VALUES ('a', 'c', 'Kept', 'note', '[]', 0, 1, 1);",
        )
        .unwrap();
        ensure_tables(&conn).unwrap();
        ensure_tables(&conn).unwrap();
        let (title, parent, blockers, brief): (
            String,
            Option<String>,
            Option<String>,
            Option<String>,
        ) = conn
            .query_row(
                "SELECT title, parent_id, blocked_by_json, brief FROM kanban_cards WHERE id = 'a'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        assert_eq!(title, "Kept");
        assert_eq!((parent, blockers, brief), (None, None, None));
    }

    #[test]
    fn a_scoped_irgat_reaches_only_its_boards_and_cards() {
        let app = tauri::test::mock_app();
        app.manage(SessionStore::open_in_memory().unwrap());
        let handle = app.handle();
        let run = |scope: Option<&SessionIrgatScope>,
                   session: &str,
                   request: &str,
                   action: &str,
                   input: Value| {
            kanban_dispatch(
                handle,
                scope,
                session,
                "/home/none",
                request,
                action,
                &input,
            )
        };
        let add =
            |request: &str, input: Value| run(None, "user", request, "kanban.add", input).unwrap();
        let mine = add("r1", json!({"title": "App task", "board": "/work/app"}));
        let secret = add(
            "r2",
            json!({"title": "Secret task", "board": "/work/secret"}),
        );
        let assigned = add(
            "r3",
            json!({"title": "Help", "board": "/work/secret", "assigneeIrgatId": "irgat-a"}),
        );
        let scope = SessionIrgatScope {
            irgat_id: "irgat-a".into(),
            projects: vec!["/work/app".into()],
            ..Default::default()
        };
        let scoped = |action: &str, input: Value| run(Some(&scope), "irgat-s", "q1", action, input);
        let id = |card: &Value| {
            card["card"]["id"]
                .as_str()
                .or(card["id"].as_str())
                .unwrap()
                .to_string()
        };
        let refused = crate::irgat_scope::NO_PROJECT_ACCESS;

        let boards = scoped("kanban.boards", json!({})).unwrap().to_string();
        assert!(boards.contains("/work/app"));
        assert!(!boards.contains("/work/secret"));
        for input in [json!({}), json!({"board": "*"})] {
            let listed = scoped("kanban.list", input).unwrap().to_string();
            assert!(listed.contains("App task"));
            assert!(!listed.contains("Secret task"));
        }
        assert_eq!(
            scoped("kanban.list", json!({"board": "/work/secret"})).unwrap_err(),
            refused
        );
        assert_eq!(
            scoped("kanban.list", json!({"board": "secret"})).unwrap_err(),
            refused
        );

        assert!(scoped("kanban.read", json!({"cardId": id(&mine)})).is_ok());
        assert!(scoped("kanban.read", json!({"cardId": id(&assigned)})).is_ok());
        for action in ["kanban.read", "kanban.done", "kanban.delete"] {
            assert_eq!(
                scoped(action, json!({"cardId": id(&secret)})).unwrap_err(),
                refused
            );
        }
        assert_eq!(
            scoped(
                "kanban.update",
                json!({"cardId": id(&secret), "title": "x"})
            )
            .unwrap_err(),
            refused
        );
        assert_eq!(
            scoped(
                "kanban.move",
                json!({"cardId": id(&mine), "column": "Done", "board": "/work/secret"})
            )
            .unwrap_err(),
            refused
        );
        assert_eq!(
            scoped("kanban.add", json!({"title": "x", "board": "/work/secret"})).unwrap_err(),
            refused
        );
        // On its own board but filed by someone else: not its to delete.
        assert!(scoped("kanban.delete", json!({"cardId": id(&mine)})).is_err());
        let own = scoped("kanban.add", json!({"title": "Own", "board": "/work/app"})).unwrap();
        assert!(scoped("kanban.delete", json!({"cardId": id(&own)})).is_ok());
    }
}
