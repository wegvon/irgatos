use super::*;

pub(super) fn column_ids(
    conn: &Connection,
    board_id: &str,
    excluding: &str,
) -> rusqlite::Result<Vec<String>> {
    conn.prepare(
        "SELECT id FROM kanban_columns WHERE board_id = ?1 AND id != ?2
         ORDER BY position, created_at, id",
    )?
    .query_map(params![board_id, excluding], |row| row.get(0))?
    .collect()
}

pub(super) fn write_column_positions(conn: &Connection, ids: &[String]) -> rusqlite::Result<()> {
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
