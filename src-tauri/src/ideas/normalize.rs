use super::*;

// ---- storage -----------------------------------------------------------

pub(super) fn notify(app: &AppHandle, content_changed: bool) {
    let _ = app.emit(CHANGED, ());
    if content_changed {
        reindex(app);
    }
}

pub(super) fn sql(error: rusqlite::Error) -> String {
    error.to_string()
}

pub(super) fn one_line(text: &str, max: usize) -> String {
    let single = text.split_whitespace().collect::<Vec<_>>().join(" ");
    single
        .chars()
        .take(max)
        .collect::<String>()
        .trim()
        .to_string()
}

pub(super) fn normalize_name(name: &str, what: &str) -> Result<String, String> {
    let name = one_line(name, NAME_MAX);
    if name.is_empty() {
        return Err(format!("Name the {what} first."));
    }
    Ok(name)
}

pub(super) fn normalize_title(title: &str) -> String {
    let title = one_line(title, TITLE_MAX);
    if title.is_empty() {
        "Untitled idea".into()
    } else {
        title
    }
}

pub(super) fn normalize_description(text: &str) -> Result<String, String> {
    if text.len() > DESCRIPTION_MAX {
        return Err("The description is too long.".into());
    }
    Ok(text.replace("\r\n", "\n").replace('\r', "\n"))
}

pub(super) fn normalize_project(project: Option<&str>) -> Result<Option<String>, String> {
    let Some(project) = project.map(str::trim).filter(|p| !p.is_empty()) else {
        return Ok(None);
    };
    if project.len() > PROJECT_MAX {
        return Err("The project path is too long.".into());
    }
    let project = if project.len() > 1 {
        project.trim_end_matches(['/', '\\'])
    } else {
        project
    };
    Ok(Some(project.to_string()))
}

pub(super) fn normalize_tasks(tasks: &[IdeaTask]) -> Result<Vec<IdeaTask>, String> {
    if tasks.len() > TASKS_MAX {
        return Err(format!("A card holds at most {TASKS_MAX} checklist items."));
    }
    let mut out = Vec::new();
    for task in tasks {
        validate_id(&task.id, "checklist item")?;
        let text = one_line(&task.text, TASK_MAX);
        if text.is_empty() || out.iter().any(|t: &IdeaTask| t.id == task.id) {
            continue;
        }
        out.push(IdeaTask {
            id: task.id.clone(),
            text,
            done: task.done,
        });
    }
    Ok(out)
}

/// Empty means none; anything else must be one of [`SOURCE_TYPES`].
pub(super) fn normalize_source_type(value: &str) -> Result<Option<String>, String> {
    let value = value.trim().to_lowercase();
    if value.is_empty() {
        return Ok(None);
    }
    if !SOURCE_TYPES.contains(&value.as_str()) {
        return Err(format!(
            "sourceType must be one of {}.",
            SOURCE_TYPES.join(", ")
        ));
    }
    Ok(Some(value))
}

/// Only web links, since the card opens them in the browser.
pub(super) fn normalize_source_url(value: &str) -> Result<Option<String>, String> {
    let value = value.trim();
    if value.is_empty() {
        return Ok(None);
    }
    let lower = value.to_lowercase();
    if value.len() > URL_MAX
        || value.chars().any(char::is_whitespace)
        || !(lower.starts_with("https://") || lower.starts_with("http://"))
    {
        return Err("sourceUrl must be one http(s) link.".into());
    }
    Ok(Some(value.to_string()))
}

pub(super) fn normalize_author(value: &str) -> Result<Option<String>, String> {
    let value = one_line(value, AUTHOR_MAX);
    Ok((!value.is_empty()).then_some(value))
}

pub(super) fn normalize_link(value: &str, what: &str) -> Result<Option<String>, String> {
    let value = value.trim();
    if value.is_empty() {
        return Ok(None);
    }
    validate_id(value, what)?;
    Ok(Some(value.to_string()))
}

/// An input field over what the card has: None keeps it, "" clears it.
pub(super) fn merged(
    input: Option<&str>,
    existing: &Option<String>,
    normalize: impl Fn(&str) -> Result<Option<String>, String>,
) -> Result<Option<String>, String> {
    match input {
        None => Ok(existing.clone()),
        Some(value) => normalize(value),
    }
}

/// The provenance and links of `input` over `card`'s, normalized.
pub(super) fn with_links(card: IdeaCard, input: &IdeaCardInput) -> Result<IdeaCard, String> {
    Ok(IdeaCard {
        source_type: merged(
            input.source_type.as_deref(),
            &card.source_type,
            normalize_source_type,
        )?,
        source_url: merged(
            input.source_url.as_deref(),
            &card.source_url,
            normalize_source_url,
        )?,
        source_author: merged(
            input.source_author.as_deref(),
            &card.source_author,
            normalize_author,
        )?,
        assigned_irgat_id: merged(
            input.assigned_irgat_id.as_deref(),
            &card.assigned_irgat_id,
            |v| normalize_link(v, "Irgat"),
        )?,
        session_id: merged(input.session_id.as_deref(), &card.session_id, |v| {
            normalize_link(v, "session")
        })?,
        archived: input.archived.unwrap_or(card.archived),
        ..card
    })
}

/// Only labels of the card's own board, once each, in the given order.
pub(super) fn normalize_label_ids(
    conn: &Connection,
    board_id: &str,
    ids: &[String],
) -> Result<Vec<String>, String> {
    let known = label_ids(conn, board_id).map_err(sql)?;
    let mut out: Vec<String> = Vec::new();
    for id in ids {
        if known.contains(id) && !out.contains(id) {
            out.push(id.clone());
        }
    }
    Ok(out)
}

pub(super) fn label_ids(conn: &Connection, board_id: &str) -> rusqlite::Result<Vec<String>> {
    conn.prepare("SELECT id FROM idea_labels WHERE board_id = ?1")?
        .query_map([board_id], |row| row.get(0))?
        .collect()
}

pub(super) fn to_json<T: Serialize>(value: &T) -> Result<String, String> {
    serde_json::to_string(value).map_err(|error| error.to_string())
}

pub(super) fn rename(conn: &Connection, table: &str, id: &str, title: &str) -> Result<(), String> {
    validate_id(id, "item")?;
    let changed = conn
        .execute(
            &format!("UPDATE {table} SET title = ?1, updated_at = ?2 WHERE id = ?3"),
            params![title, now_millis(), id],
        )
        .map_err(sql)?;
    if changed == 0 {
        return Err("This no longer exists.".into());
    }
    Ok(())
}
