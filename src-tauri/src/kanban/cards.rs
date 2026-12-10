use super::*;

pub(super) const CARD_SELECT: &str = "SELECT k.id, k.column_id, k.title, k.notes, k.labels_json,
       k.created_at, k.updated_at, k.session_id, k.session_status,
       s.title, s.harness, s.id IS NOT NULL, k.auto_title,
       k.parent_id, k.blocked_by_json, k.brief,
       k.assignee_irgat_id, k.priority, k.due_at, k.checklist_json, k.archived
     FROM kanban_cards k LEFT JOIN sessions s ON s.id = k.session_id";

pub(super) fn read_card(row: &rusqlite::Row<'_>) -> rusqlite::Result<KanbanCard> {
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

pub(super) fn get_card(conn: &Connection, id: &str) -> Result<KanbanCard, String> {
    optional_card(conn, id)?.ok_or_else(|| "This card no longer exists.".to_string())
}

pub(super) fn optional_card(conn: &Connection, id: &str) -> Result<Option<KanbanCard>, String> {
    conn.query_row(&format!("{CARD_SELECT} WHERE k.id = ?1"), [id], read_card)
        .optional()
        .map_err(sql)
}

pub(super) fn card_ids(
    conn: &Connection,
    column_id: &str,
    excluding: &str,
) -> rusqlite::Result<Vec<String>> {
    conn.prepare(
        "SELECT id FROM kanban_cards WHERE column_id = ?1 AND id != ?2
         ORDER BY position, created_at, id",
    )?
    .query_map(params![column_id, excluding], |row| row.get(0))?
    .collect()
}

pub(super) fn write_card_positions(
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

pub(super) fn labels_json(labels: &[String]) -> Result<String, String> {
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
pub(super) fn scrub_card_references(
    conn: &Connection,
    board_id: &str,
    ids: &[String],
) -> Result<(), String> {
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

pub(super) fn insert_card_row(conn: &Connection, card: &KanbanCard) -> Result<(), String> {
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
pub(super) fn restored_checklist(items: &[ChecklistItem]) -> Vec<ChecklistItem> {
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
pub(super) fn blockers_json(
    card_id: &str,
    blocked_by: &[String],
) -> Result<Option<String>, String> {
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
pub(super) fn normalize_brief(brief: &str) -> Result<Option<String>, String> {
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
pub(super) fn card_parent(conn: &Connection, id: &str) -> Result<Option<String>, String> {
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
pub(super) fn card_blockers(conn: &Connection, id: &str) -> Result<Vec<String>, String> {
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
pub(super) fn blockers_would_cycle(
    conn: &Connection,
    id: &str,
    blockers: &[String],
) -> Result<bool, String> {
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
pub(super) fn validate_relations(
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
