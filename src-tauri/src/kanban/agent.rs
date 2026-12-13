use super::*;

// ---- The `kanban.*` agent CLI -------------------------------------------
//
// The app answers these itself, against SQLite, so a 24/7 `local_engine`
// background Irgat and a projectless ops Irgat (Infra, Asistan, Server Hop)
// keep the board without an open window or a checkout.

pub(super) const BOARDS_USAGE: &str = "kanban.boards takes no fields";
pub(super) const LIST_USAGE: &str =
    "kanban.list takes board, project, assignee and includeArchived";
pub(super) const READ_USAGE: &str = "kanban.read takes a cardId";
pub(super) const ADD_USAGE: &str =
    "kanban.add takes a title and optionally board, project, column, notes, \
                         labels, sessionId, parentId, blockedBy, brief, assigneeIrgatId, priority, \
                         dueAt and checklist";
pub(super) const UPDATE_USAGE: &str =
    "kanban.update takes a cardId and optionally title, notes, labels, \
                            sessionId, parentId, blockedBy, brief, assigneeIrgatId, priority, \
                            dueAt, checklist and archived";
pub(super) const MOVE_USAGE: &str =
    "kanban.move takes a cardId, a column and optionally board or project";
pub(super) const DONE_USAGE: &str = "kanban.done takes a cardId and optionally a note";
pub(super) const DELETE_USAGE: &str = "kanban.delete takes a cardId and optionally permanent";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct BoardsInput {}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ListInput {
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
pub(super) struct ReadInput {
    card_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AddInput {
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
pub(super) struct UpdateInput {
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
pub(super) struct MoveInput {
    card_id: String,
    column: String,
    #[serde(default)]
    board: Option<String>,
    #[serde(default)]
    project: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct DoneInput {
    card_id: String,
    #[serde(default)]
    note: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct DeleteInput {
    card_id: String,
    #[serde(default)]
    permanent: Option<bool>,
}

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

pub(super) fn kanban_store<R: tauri::Runtime>(
    app: &AppHandle<R>,
) -> Result<State<'_, SessionStore>, String> {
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

/// `kanban.*` on the app's own behalf (Apple Reminders capture): no Irgat
/// scope and no project, so cards go to General unless a board is named; the
/// same request id always reaches the same card.
pub(crate) fn system_action(
    app: &AppHandle,
    request_id: &str,
    action: &str,
    input: &Value,
) -> Result<Value, String> {
    let mut scrubbed = input.clone();
    crate::secrets::scrub_saved(app, &mut scrubbed);
    kanban_dispatch(
        app,
        None,
        "apple-reminders",
        "",
        request_id,
        action,
        &scrubbed,
    )
}

/// A board a scoped Irgat may read: one of its projects', General, or a
/// custom board holding a card assigned to it.
pub(super) fn board_allowed(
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
pub(super) fn project_board_denied(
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
pub(super) fn scoped_kanban<R: tauri::Runtime>(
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

pub(super) fn kanban_dispatch<R: tauri::Runtime>(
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
pub(super) fn requested_board(board: &Option<String>, project: &Option<String>) -> Option<String> {
    board
        .as_deref()
        .or(project.as_deref())
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string)
}

pub(super) fn all_board_projects(conn: &Connection) -> Result<Vec<String>, String> {
    Ok(list_boards(conn)?
        .into_iter()
        .map(|board| board.project)
        .collect())
}

pub(super) fn board_names(conn: &Connection) -> Result<Vec<(String, String)>, String> {
    conn.prepare("SELECT project, IFNULL(title, '') FROM kanban_boards")
        .map_err(sql)?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(sql)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql)
}

/// A name a board could only read as a project folder, so making its board
/// from it is safe; a bare word could be a typo for a board title.
pub(super) fn looks_like_project_path(name: &str) -> bool {
    name.starts_with('/')
        || name.starts_with('~')
        || name.contains('/')
        || name.contains('\\')
        || name.contains(':')
}

/// The board a name refers to: an exact key, a `board:<slug>` key, a board's
/// title, or a project folder's name, all without case.
pub(super) fn find_board_key(conn: &Connection, name: &str) -> Result<Option<String>, String> {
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
pub(super) fn resolve_agent_board(conn: &mut Connection, name: &str) -> Result<String, String> {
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
pub(super) fn agent_default_board(conn: &mut Connection, cwd: &str) -> Result<String, String> {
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
pub(super) fn add_column(
    conn: &Connection,
    board_id: &str,
    title: &str,
    now: i64,
) -> Result<String, String> {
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
pub(super) fn column_on_board(
    conn: &Connection,
    project: &str,
    name: &str,
) -> Result<String, String> {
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
pub(super) fn first_column(conn: &Connection, project: &str, now: i64) -> Result<String, String> {
    let board_id =
        board_id_for(conn, project)?.ok_or_else(|| "This board no longer exists.".to_string())?;
    let columns = board_columns(conn, &board_id).map_err(sql)?;
    match columns.first() {
        Some((id, _)) => Ok(id.clone()),
        None => add_column(conn, &board_id, "To Do", now),
    }
}

/// The column a finished card belongs in, made when the board has none.
pub(super) fn done_column(conn: &Connection, project: &str, now: i64) -> Result<String, String> {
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
pub(super) fn agent_card_id(session_id: &str, request_id: &str) -> String {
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
pub(super) fn brief_argument(value: &Value) -> Result<Option<String>, String> {
    match value {
        Value::Null => Ok(None),
        Value::String(text) => normalize_brief(text),
        Value::Object(_) => normalize_brief(&value.to_string()),
        _ => Err("The brief must be a JSON object.".into()),
    }
}

/// The card's brief with where it stands now replaced by `note`.
pub(super) fn brief_with_note(brief: Option<&str>, note: &str) -> Result<Option<String>, String> {
    let mut object = brief
        .and_then(|brief| serde_json::from_str::<serde_json::Map<String, Value>>(brief).ok())
        .unwrap_or_default();
    object.insert("now".into(), json!(note));
    normalize_brief(&Value::Object(object).to_string())
}

/// One card as it appears in a list: enough to choose by, never the whole
/// notes. `kanban.read` returns the card whole.
pub(super) fn agent_card_summary(card: &KanbanCard, column: &str) -> Value {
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
pub(super) fn agent_board_view(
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
pub(super) fn card_response(conn: &Connection, card: &KanbanCard) -> Result<Value, String> {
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

pub(super) fn add_action<R: tauri::Runtime>(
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
pub(super) fn session_status_for(
    conn: &Connection,
    session_id: &str,
) -> Result<&'static str, String> {
    Ok(saved_session_status(conn, session_id)?.unwrap_or("draft"))
}

pub(super) fn update_action<R: tauri::Runtime>(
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

pub(super) fn move_action<R: tauri::Runtime>(
    app: &AppHandle<R>,
    input: &MoveInput,
) -> Result<Value, String> {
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

pub(super) fn done_action<R: tauri::Runtime>(
    app: &AppHandle<R>,
    input: &DoneInput,
) -> Result<Value, String> {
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

pub(super) fn delete_action<R: tauri::Runtime>(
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
