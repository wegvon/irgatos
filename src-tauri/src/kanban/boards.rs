use super::*;

pub(super) fn column_project(conn: &Connection, column_id: &str) -> Result<Option<String>, String> {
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

pub(super) fn card_project(conn: &Connection, card_id: &str) -> Result<Option<String>, String> {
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

pub(super) fn column_board(conn: &Connection, column_id: &str) -> Result<String, String> {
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
pub(super) fn read_board(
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
pub(super) fn ensure_board(conn: &Connection, project: &str) -> Result<(String, i64), String> {
    ensure_board_titled(conn, project, None)
}

/// [`ensure_board`] for a board that should carry a name, as custom boards do.
pub(super) fn ensure_board_titled(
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
pub(super) fn insert_board(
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

pub(super) fn board_id_for(conn: &Connection, project: &str) -> Result<Option<String>, String> {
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
pub(super) fn ensure_custom_board(conn: &Connection, project: &str) -> Result<String, String> {
    Ok(ensure_board_titled(conn, project, None)?.0)
}

/// Every board, newest first: the custom ones an Irgat keeps and the ones in
/// the user's project folders.
pub(super) fn list_boards(conn: &Connection) -> Result<Vec<BoardSummary>, String> {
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
pub(super) fn unique_custom_project(conn: &Connection, slug: &str) -> Result<String, String> {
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
pub(super) fn dismiss_board_sessions(conn: &Connection, board_id: &str) -> Result<(), String> {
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

pub(super) fn read_columns(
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
