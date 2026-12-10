use super::*;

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
pub(super) fn dismiss_session(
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

pub(super) fn undismiss_session(conn: &Connection, session_id: &str) -> Result<(), String> {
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
pub(super) fn status_column_titles(status: &str) -> &'static [&'static str] {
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

pub(super) fn status_column(columns: &[(String, String)], status: &str) -> Option<String> {
    let wanted = status_column_titles(status);
    columns
        .iter()
        .find(|(_, title)| wanted.contains(&title.trim().to_lowercase().as_str()))
        .map(|(id, _)| id.clone())
}

pub(super) fn board_columns(
    conn: &Connection,
    board_id: &str,
) -> rusqlite::Result<Vec<(String, String)>> {
    conn.prepare("SELECT id, title FROM kanban_columns WHERE board_id = ?1 ORDER BY position, created_at, id")?
        .query_map([board_id], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect()
}

pub(super) fn saved_session_status(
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

pub(super) struct LinkedCard {
    id: String,
    column_id: String,
    board_id: String,
    project: String,
    title: String,
    auto_title: Option<String>,
    status: Option<String>,
}

pub(super) fn linked_cards(
    conn: &Connection,
    session_id: &str,
) -> rusqlite::Result<Vec<LinkedCard>> {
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

pub(super) fn place_card(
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
pub(super) fn follow_session(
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
pub(super) fn wants_card(
    conn: &Connection,
    session_id: &str,
    status: &str,
) -> Result<bool, String> {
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
