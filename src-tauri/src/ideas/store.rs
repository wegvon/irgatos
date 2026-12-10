use super::*;

/// Every board, with a default board created the first time.
pub(crate) fn load_state(conn: &mut Connection) -> Result<IdeasState, String> {
    let tx = conn.transaction().map_err(sql)?;
    let count: i64 = tx
        .query_row("SELECT COUNT(*) FROM idea_boards", [], |row| row.get(0))
        .map_err(sql)?;
    if count == 0 {
        seed_board(
            &tx,
            &uuid::Uuid::new_v4().to_string(),
            DEFAULT_BOARD,
            now_millis(),
        )?;
    }
    let boards = read_boards(&tx).map_err(sql)?;
    tx.commit().map_err(sql)?;
    Ok(IdeasState { boards })
}

pub(super) fn seed_board(conn: &Connection, id: &str, title: &str, now: i64) -> Result<(), String> {
    let position: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(position) + 1, 0) FROM idea_boards",
            [],
            |row| row.get(0),
        )
        .map_err(sql)?;
    conn.execute(
        "INSERT INTO idea_boards (id, title, position, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?4)",
        params![id, title, position, now],
    )
    .map_err(sql)?;
    for (position, title) in DEFAULT_LISTS.iter().enumerate() {
        conn.execute(
            "INSERT INTO idea_lists (id, board_id, title, position, created_at, updated_at)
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
    Ok(())
}

pub(super) fn read_boards(conn: &Connection) -> rusqlite::Result<Vec<IdeaBoard>> {
    let mut boards = conn
        .prepare("SELECT id, title, created_at FROM idea_boards ORDER BY position, created_at, id")?
        .query_map([], |row| {
            Ok(IdeaBoard {
                id: row.get(0)?,
                title: row.get(1)?,
                lists: Vec::new(),
                labels: Vec::new(),
                created_at: row.get(2)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut lists = conn.prepare(
        "SELECT id, title FROM idea_lists WHERE board_id = ?1 ORDER BY position, created_at, id",
    )?;
    let mut labels = conn.prepare(
        "SELECT id, name, color FROM idea_labels WHERE board_id = ?1 ORDER BY position, created_at, id",
    )?;
    let mut cards = conn.prepare(&format!(
        "{CARD_SELECT} WHERE list_id = ?1 ORDER BY position, created_at, id"
    ))?;
    for board in &mut boards {
        board.labels = labels
            .query_map([&board.id], |row| {
                Ok(IdeaLabel {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    color: row.get(2)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        board.lists = lists
            .query_map([&board.id], |row| {
                Ok(IdeaList {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    cards: Vec::new(),
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for list in &mut board.lists {
            list.cards = cards
                .query_map([&list.id], read_card)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
        }
    }
    Ok(boards)
}

/// Every card with the text it is searched by.
pub(super) fn all_cards(conn: &mut Connection) -> Result<Vec<(IdeaCard, String)>, String> {
    let state = load_state(conn)?;
    let mut out = Vec::new();
    for board in &state.boards {
        let labels: HashMap<&str, &str> = board
            .labels
            .iter()
            .map(|label| (label.id.as_str(), label.name.as_str()))
            .collect();
        for list in &board.lists {
            for card in &list.cards {
                out.push((card.clone(), card_text(card, &labels)));
            }
        }
    }
    Ok(out)
}

pub(super) const CARD_SELECT: &str =
    "SELECT id, list_id, title, description, label_ids_json, project,
       tasks_json, due_at, created_at, updated_at, source_type, source_url, source_author,
       assigned_irgat_id, session_id, archived FROM idea_cards";

pub(super) fn read_card(row: &rusqlite::Row<'_>) -> rusqlite::Result<IdeaCard> {
    let label_ids: String = row.get(4)?;
    let tasks: String = row.get(6)?;
    Ok(IdeaCard {
        id: row.get(0)?,
        list_id: row.get(1)?,
        title: row.get(2)?,
        description: row.get(3)?,
        label_ids: serde_json::from_str(&label_ids).unwrap_or_default(),
        project: row.get(5)?,
        tasks: serde_json::from_str(&tasks).unwrap_or_default(),
        due_at: row.get(7)?,
        created_at: row.get(8)?,
        updated_at: row.get(9)?,
        source_type: row.get(10)?,
        source_url: row.get(11)?,
        source_author: row.get(12)?,
        assigned_irgat_id: row.get(13)?,
        session_id: row.get(14)?,
        archived: row.get::<_, i64>(15)? != 0,
    })
}

pub(super) fn get_card(conn: &Connection, id: &str) -> Result<IdeaCard, String> {
    conn.query_row(&format!("{CARD_SELECT} WHERE id = ?1"), [id], read_card)
        .optional()
        .map_err(sql)?
        .ok_or_else(|| "This idea no longer exists.".to_string())
}

pub(super) fn list_board(conn: &Connection, list_id: &str) -> Result<String, String> {
    conn.query_row(
        "SELECT board_id FROM idea_lists WHERE id = ?1",
        [list_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(sql)?
    .ok_or_else(|| "This list no longer exists.".to_string())
}

pub(super) fn ids_in(
    conn: &Connection,
    sql_text: &str,
    parent: &str,
    excluding: &str,
) -> rusqlite::Result<Vec<String>> {
    conn.prepare(sql_text)?
        .query_map(params![parent, excluding], |row| row.get(0))?
        .collect()
}

pub(super) fn card_ids(
    conn: &Connection,
    list_id: &str,
    excluding: &str,
) -> rusqlite::Result<Vec<String>> {
    ids_in(
        conn,
        "SELECT id FROM idea_cards WHERE list_id = ?1 AND id != ?2 ORDER BY position, created_at, id",
        list_id,
        excluding,
    )
}

pub(super) fn list_ids(
    conn: &Connection,
    board_id: &str,
    excluding: &str,
) -> rusqlite::Result<Vec<String>> {
    ids_in(
        conn,
        "SELECT id FROM idea_lists WHERE board_id = ?1 AND id != ?2 ORDER BY position, created_at, id",
        board_id,
        excluding,
    )
}

pub(super) fn write_card_positions(
    conn: &Connection,
    list_id: &str,
    ids: &[String],
) -> rusqlite::Result<()> {
    let mut statement =
        conn.prepare("UPDATE idea_cards SET list_id = ?1, position = ?2 WHERE id = ?3")?;
    for (position, id) in ids.iter().enumerate() {
        statement.execute(params![list_id, position as i64, id])?;
    }
    Ok(())
}

pub(super) fn write_list_positions(conn: &Connection, ids: &[String]) -> rusqlite::Result<()> {
    let mut statement = conn.prepare("UPDATE idea_lists SET position = ?1 WHERE id = ?2")?;
    for (position, id) in ids.iter().enumerate() {
        statement.execute(params![position as i64, id])?;
    }
    Ok(())
}

pub(crate) fn create_board(
    conn: &mut Connection,
    id: &str,
    title: &str,
    now: i64,
) -> Result<(), String> {
    validate_id(id, "board")?;
    let title = normalize_name(title, "board")?;
    let tx = conn.transaction().map_err(sql)?;
    let count: i64 = tx
        .query_row("SELECT COUNT(*) FROM idea_boards", [], |row| row.get(0))
        .map_err(sql)?;
    if count as usize >= BOARDS_MAX {
        return Err(format!("You can have at most {BOARDS_MAX} boards."));
    }
    seed_board(&tx, id, &title, now)?;
    tx.commit().map_err(sql)
}

/// Deletes a board with its lists, cards and labels. The last board stays.
pub(crate) fn delete_board(conn: &mut Connection, id: &str) -> Result<(), String> {
    validate_id(id, "board")?;
    let tx = conn.transaction().map_err(sql)?;
    let count: i64 = tx
        .query_row("SELECT COUNT(*) FROM idea_boards", [], |row| row.get(0))
        .map_err(sql)?;
    if count <= 1 {
        return Err("Keep at least one board.".into());
    }
    for statement in [
        "DELETE FROM idea_cards WHERE list_id IN (SELECT id FROM idea_lists WHERE board_id = ?1)",
        "DELETE FROM idea_lists WHERE board_id = ?1",
        "DELETE FROM idea_labels WHERE board_id = ?1",
        "DELETE FROM idea_boards WHERE id = ?1",
    ] {
        tx.execute(statement, [id]).map_err(sql)?;
    }
    tx.commit().map_err(sql)
}

pub(crate) fn create_list(
    conn: &mut Connection,
    board_id: &str,
    id: &str,
    title: &str,
    now: i64,
) -> Result<(), String> {
    validate_id(board_id, "board")?;
    validate_id(id, "list")?;
    let title = normalize_name(title, "list")?;
    let tx = conn.transaction().map_err(sql)?;
    let exists: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM idea_boards WHERE id = ?1)",
            [board_id],
            |row| row.get(0),
        )
        .map_err(sql)?;
    if !exists {
        return Err("This board no longer exists.".into());
    }
    let ids = list_ids(&tx, board_id, id).map_err(sql)?;
    if ids.len() >= LISTS_MAX {
        return Err(format!("A board holds at most {LISTS_MAX} lists."));
    }
    tx.execute(
        "INSERT INTO idea_lists (id, board_id, title, position, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
        params![id, board_id, title, ids.len() as i64, now],
    )
    .map_err(sql)?;
    tx.commit().map_err(sql)
}

pub(crate) fn move_list(conn: &mut Connection, id: &str, index: usize) -> Result<(), String> {
    validate_id(id, "list")?;
    let tx = conn.transaction().map_err(sql)?;
    let board_id = list_board(&tx, id)?;
    let mut ids = list_ids(&tx, &board_id, id).map_err(sql)?;
    ids.insert(index.min(ids.len()), id.to_string());
    write_list_positions(&tx, &ids).map_err(sql)?;
    tx.commit().map_err(sql)
}

/// Deletes a list with its cards. A board keeps at least one list.
pub(crate) fn delete_list(conn: &mut Connection, id: &str) -> Result<(), String> {
    validate_id(id, "list")?;
    let tx = conn.transaction().map_err(sql)?;
    let Some(board_id) = tx
        .query_row(
            "SELECT board_id FROM idea_lists WHERE id = ?1",
            [id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(sql)?
    else {
        return Ok(());
    };
    let rest = list_ids(&tx, &board_id, id).map_err(sql)?;
    if rest.is_empty() {
        return Err("Keep at least one list on the board.".into());
    }
    tx.execute("DELETE FROM idea_cards WHERE list_id = ?1", [id])
        .map_err(sql)?;
    tx.execute("DELETE FROM idea_lists WHERE id = ?1", [id])
        .map_err(sql)?;
    write_list_positions(&tx, &rest).map_err(sql)?;
    tx.commit().map_err(sql)
}

pub(crate) fn create_card(
    conn: &mut Connection,
    list_id: &str,
    input: &IdeaCardInput,
    index: Option<usize>,
    now: i64,
) -> Result<IdeaCard, String> {
    validate_id(&input.id, "idea")?;
    validate_id(list_id, "list")?;
    let tx = conn.transaction().map_err(sql)?;
    let board_id = list_board(&tx, list_id)?;
    let card = with_links(
        IdeaCard {
            id: input.id.clone(),
            list_id: list_id.to_string(),
            title: normalize_title(&input.title),
            description: normalize_description(&input.description)?,
            label_ids: normalize_label_ids(&tx, &board_id, &input.label_ids)?,
            project: normalize_project(input.project.as_deref())?,
            tasks: normalize_tasks(&input.tasks)?,
            due_at: input.due_at,
            created_at: now,
            updated_at: now,
            source_type: None,
            source_url: None,
            source_author: None,
            assigned_irgat_id: None,
            session_id: None,
            archived: false,
        },
        input,
    )?;
    insert_card_row(&tx, &card)?;
    let mut ids = card_ids(&tx, list_id, &card.id).map_err(sql)?;
    let at = index.unwrap_or(ids.len()).min(ids.len());
    ids.insert(at, card.id.clone());
    write_card_positions(&tx, list_id, &ids).map_err(sql)?;
    tx.commit().map_err(sql)?;
    Ok(card)
}

pub(super) fn insert_card_row(conn: &Connection, card: &IdeaCard) -> Result<(), String> {
    conn.execute(
        "INSERT INTO idea_cards (id, list_id, title, description, label_ids_json, project,
           tasks_json, due_at, position, created_at, updated_at, source_type, source_url,
           source_author, assigned_irgat_id, session_id, archived)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, -1, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
        params![
            card.id,
            card.list_id,
            card.title,
            card.description,
            to_json(&card.label_ids)?,
            card.project,
            to_json(&card.tasks)?,
            card.due_at,
            card.created_at,
            card.updated_at,
            card.source_type,
            card.source_url,
            card.source_author,
            card.assigned_irgat_id,
            card.session_id,
            card.archived
        ],
    )
    .map_err(|error| match error {
        rusqlite::Error::SqliteFailure(failure, _)
            if failure.code == rusqlite::ErrorCode::ConstraintViolation =>
        {
            "This idea already exists.".to_string()
        }
        error => sql(error),
    })?;
    Ok(())
}

pub(crate) fn update_card(
    conn: &mut Connection,
    input: &IdeaCardInput,
    now: i64,
) -> Result<IdeaCard, String> {
    validate_id(&input.id, "idea")?;
    let tx = conn.transaction().map_err(sql)?;
    let existing = get_card(&tx, &input.id)?;
    let board_id = list_board(&tx, &existing.list_id)?;
    let next = with_links(
        IdeaCard {
            title: normalize_title(&input.title),
            description: normalize_description(&input.description)?,
            label_ids: normalize_label_ids(&tx, &board_id, &input.label_ids)?,
            project: normalize_project(input.project.as_deref())?,
            tasks: normalize_tasks(&input.tasks)?,
            due_at: input.due_at,
            ..existing.clone()
        },
        input,
    )?;
    if next == existing {
        return Ok(existing);
    }
    tx.execute(
        "UPDATE idea_cards SET title = ?1, description = ?2, label_ids_json = ?3, project = ?4,
           tasks_json = ?5, due_at = ?6, updated_at = ?7, source_type = ?8, source_url = ?9,
           source_author = ?10, assigned_irgat_id = ?11, session_id = ?12, archived = ?13
         WHERE id = ?14",
        params![
            next.title,
            next.description,
            to_json(&next.label_ids)?,
            next.project,
            to_json(&next.tasks)?,
            next.due_at,
            now,
            next.source_type,
            next.source_url,
            next.source_author,
            next.assigned_irgat_id,
            next.session_id,
            next.archived,
            next.id
        ],
    )
    .map_err(sql)?;
    let saved = get_card(&tx, &input.id)?;
    tx.commit().map_err(sql)?;
    Ok(saved)
}

/// Moves a card to `index` of `list_id`; true when it changed board.
pub(crate) fn move_card(
    conn: &mut Connection,
    id: &str,
    list_id: &str,
    index: usize,
    now: i64,
) -> Result<bool, String> {
    validate_id(id, "idea")?;
    validate_id(list_id, "list")?;
    let tx = conn.transaction().map_err(sql)?;
    let card = get_card(&tx, id)?;
    let from_board = list_board(&tx, &card.list_id)?;
    let to_board = list_board(&tx, list_id)?;
    let mut ids = card_ids(&tx, list_id, id).map_err(sql)?;
    ids.insert(index.min(ids.len()), id.to_string());
    write_card_positions(&tx, list_id, &ids).map_err(sql)?;
    if card.list_id != list_id {
        let rest = card_ids(&tx, &card.list_id, id).map_err(sql)?;
        write_card_positions(&tx, &card.list_id, &rest).map_err(sql)?;
        // Labels belong to a board, so a card moved to another board drops them.
        let labels = if from_board == to_board {
            card.label_ids.clone()
        } else {
            Vec::new()
        };
        tx.execute(
            "UPDATE idea_cards SET label_ids_json = ?1, updated_at = ?2 WHERE id = ?3",
            params![to_json(&labels)?, now, id],
        )
        .map_err(sql)?;
    }
    tx.commit().map_err(sql)?;
    Ok(from_board != to_board)
}

pub(crate) fn delete_card(conn: &mut Connection, id: &str) -> Result<(), String> {
    validate_id(id, "idea")?;
    let tx = conn.transaction().map_err(sql)?;
    let Some(list_id) = tx
        .query_row(
            "SELECT list_id FROM idea_cards WHERE id = ?1",
            [id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(sql)?
    else {
        return Ok(());
    };
    tx.execute("DELETE FROM idea_cards WHERE id = ?1", [id])
        .map_err(sql)?;
    let rest = card_ids(&tx, &list_id, id).map_err(sql)?;
    write_card_positions(&tx, &list_id, &rest).map_err(sql)?;
    tx.commit().map_err(sql)
}

pub(crate) fn restore_card(
    conn: &mut Connection,
    card: &IdeaCard,
    index: usize,
) -> Result<(), String> {
    validate_id(&card.id, "idea")?;
    validate_id(&card.list_id, "list")?;
    let tx = conn.transaction().map_err(sql)?;
    let board_id = list_board(&tx, &card.list_id)
        .map_err(|_| "The list for this idea was deleted.".to_string())?;
    let card = IdeaCard {
        title: normalize_title(&card.title),
        description: normalize_description(&card.description)?,
        label_ids: normalize_label_ids(&tx, &board_id, &card.label_ids)?,
        project: normalize_project(card.project.as_deref())?,
        tasks: normalize_tasks(&card.tasks)?,
        source_type: normalize_source_type(card.source_type.as_deref().unwrap_or(""))?,
        source_url: normalize_source_url(card.source_url.as_deref().unwrap_or(""))?,
        source_author: normalize_author(card.source_author.as_deref().unwrap_or(""))?,
        assigned_irgat_id: normalize_link(
            card.assigned_irgat_id.as_deref().unwrap_or(""),
            "Irgat",
        )?,
        session_id: normalize_link(card.session_id.as_deref().unwrap_or(""), "session")?,
        ..card.clone()
    };
    insert_card_row(&tx, &card)?;
    let mut ids = card_ids(&tx, &card.list_id, &card.id).map_err(sql)?;
    ids.insert(index.min(ids.len()), card.id.clone());
    write_card_positions(&tx, &card.list_id, &ids).map_err(sql)?;
    tx.commit().map_err(sql)
}

/// Creates or renames/recolors a label on `board_id`.
pub(crate) fn save_label(
    conn: &mut Connection,
    board_id: &str,
    label: &IdeaLabel,
    now: i64,
) -> Result<IdeaLabel, String> {
    validate_id(board_id, "board")?;
    validate_id(&label.id, "label")?;
    let name = normalize_name(&label.name, "label")?;
    if !LABEL_COLORS.contains(&label.color.as_str()) {
        return Err("Pick one of the label colors.".into());
    }
    let tx = conn.transaction().map_err(sql)?;
    let owner: Option<String> = tx
        .query_row(
            "SELECT board_id FROM idea_labels WHERE id = ?1",
            [&label.id],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql)?;
    match owner {
        Some(owner) if owner != board_id => {
            return Err("This label belongs to another board.".into());
        }
        Some(_) => {
            tx.execute(
                "UPDATE idea_labels SET name = ?1, color = ?2 WHERE id = ?3",
                params![name, label.color, label.id],
            )
            .map_err(sql)?;
        }
        None => {
            let ids = label_ids(&tx, board_id).map_err(sql)?;
            if ids.len() >= LABELS_PER_BOARD_MAX {
                return Err(format!(
                    "A board holds at most {LABELS_PER_BOARD_MAX} labels."
                ));
            }
            let exists: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM idea_boards WHERE id = ?1)",
                    [board_id],
                    |row| row.get(0),
                )
                .map_err(sql)?;
            if !exists {
                return Err("This board no longer exists.".into());
            }
            tx.execute(
                "INSERT INTO idea_labels (id, board_id, name, color, position, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![label.id, board_id, name, label.color, ids.len() as i64, now],
            )
            .map_err(sql)?;
        }
    }
    tx.commit().map_err(sql)?;
    Ok(IdeaLabel {
        id: label.id.clone(),
        name,
        color: label.color.clone(),
    })
}

/// Deletes a label and takes it off every card that had it.
pub(crate) fn delete_label(conn: &mut Connection, id: &str) -> Result<(), String> {
    validate_id(id, "label")?;
    let tx = conn.transaction().map_err(sql)?;
    let Some(board_id) = tx
        .query_row(
            "SELECT board_id FROM idea_labels WHERE id = ?1",
            [id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(sql)?
    else {
        return Ok(());
    };
    let cards: Vec<(String, String)> = tx
        .prepare(
            "SELECT k.id, k.label_ids_json FROM idea_cards k
             JOIN idea_lists l ON l.id = k.list_id WHERE l.board_id = ?1",
        )
        .map_err(sql)?
        .query_map([&board_id], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(sql)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql)?;
    for (card_id, json) in cards {
        let ids: Vec<String> = serde_json::from_str(&json).unwrap_or_default();
        if ids.iter().any(|label| label == id) {
            let kept: Vec<String> = ids.into_iter().filter(|label| label != id).collect();
            tx.execute(
                "UPDATE idea_cards SET label_ids_json = ?1 WHERE id = ?2",
                params![to_json(&kept)?, card_id],
            )
            .map_err(sql)?;
        }
    }
    tx.execute("DELETE FROM idea_labels WHERE id = ?1", [id])
        .map_err(sql)?;
    tx.commit().map_err(sql)
}
