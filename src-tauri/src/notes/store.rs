use super::*;

pub(super) fn list_notes(conn: &Connection) -> rusqlite::Result<Vec<Note>> {
    list_content(conn, "note")
}

pub(super) fn list_content(conn: &Connection, kind: &str) -> rusqlite::Result<Vec<Note>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {NOTE_COLUMNS}
         FROM notes
         WHERE content_kind = ?1
         ORDER BY pinned DESC, updated_at DESC, id ASC"
    ))?;
    let rows = stmt.query_map(params![kind], read_note)?;
    rows.collect()
}

pub(super) fn get_note(conn: &Connection, id: &str) -> rusqlite::Result<Option<Note>> {
    get_content(conn, id, "note")
}

pub(super) fn get_content(
    conn: &Connection,
    id: &str,
    kind: &str,
) -> rusqlite::Result<Option<Note>> {
    conn.query_row(
        &format!("SELECT {NOTE_COLUMNS} FROM notes WHERE id = ?1 AND content_kind = ?2"),
        params![id, kind],
        read_note,
    )
    .optional()
}

/// A note by its `@note/<slug>` reference, so an Irgat can read what a chat
/// mentioned without looking the ID up first.
pub(super) fn get_note_by_slug(conn: &Connection, slug: &str) -> rusqlite::Result<Option<Note>> {
    conn.query_row(
        &format!("SELECT {NOTE_COLUMNS} FROM notes WHERE slug = ?1 AND content_kind = 'note'"),
        params![slug],
        read_note,
    )
    .optional()
}

/// Finds notes by any of their text, with the tag and project filters the
/// agent's `notes.list` / `notes.search` take. Returns the number matching in
/// all, then the requested page, pinned notes first.
pub(crate) fn search_notes(
    conn: &Connection,
    query: Option<&str>,
    tag: Option<&str>,
    project: Option<&str>,
    limit: usize,
    offset: usize,
) -> Result<(usize, Vec<Note>), String> {
    let needle = query
        .map(fold_search)
        .map(|query| query.trim().to_string())
        .filter(|query| !query.is_empty());
    let tag = tag.map(normalize_tag_filter).filter(|tag| !tag.is_empty());
    let project = project.map(str::trim).filter(|project| !project.is_empty());
    let notes = list_notes(conn).map_err(sql)?;
    let matched: Vec<Note> = notes
        .into_iter()
        .filter(|note| {
            tag.as_ref()
                .is_none_or(|tag| note.tags.iter().any(|held| &fold_search(held) == tag))
                && project
                    .is_none_or(|project| project_matches(note.source_cwd.as_deref(), project))
                && needle
                    .as_ref()
                    .is_none_or(|needle| note_matches_text(note, needle))
        })
        .collect();
    let total = matched.len();
    let page = matched.into_iter().skip(offset).take(limit).collect();
    Ok((total, page))
}

pub(super) fn note_matches_text(note: &Note, needle: &str) -> bool {
    fold_search(&note.title).contains(needle)
        || fold_search(&note.body).contains(needle)
        || fold_search(&note.tags.join(" ")).contains(needle)
}

/// Lowercase text that folds the Turkish letters (`İ`, `I` and `ı` all read
/// `i`, `ş` reads `s`) and the common Latin accents, so a search typed without
/// them still finds the note.
pub(super) fn fold_search(text: &str) -> String {
    let mut folded = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            'İ' | 'I' | 'ı' => folded.push('i'),
            _ => match transliterate(ch) {
                Some(mapped) => folded.push(mapped),
                None => folded.extend(ch.to_lowercase()),
            },
        }
    }
    folded
}

/// The tag a filter names, in the shape `normalize_tags` stores.
pub(super) fn normalize_tag_filter(tag: &str) -> String {
    let tag = tag
        .trim()
        .trim_start_matches('#')
        .split_whitespace()
        .collect::<Vec<_>>()
        .join("-");
    fold_search(&tag)
}

/// A note belongs to a project when its folder is that exact path, sits inside
/// it, or carries its folder name the way Irgatos labels a project.
pub(super) fn project_matches(source_cwd: Option<&str>, project: &str) -> bool {
    let Some(cwd) = source_cwd.map(str::trim).filter(|cwd| !cwd.is_empty()) else {
        return false;
    };
    let project = project.trim().trim_end_matches('/').to_lowercase();
    if project.is_empty() {
        return true;
    }
    let cwd = cwd.trim_end_matches('/');
    let folded_cwd = cwd.to_lowercase();
    if folded_cwd == project || folded_cwd.starts_with(&format!("{project}/")) {
        return true;
    }
    if !project.contains('/') {
        return Path::new(cwd).components().any(|component| {
            component
                .as_os_str()
                .to_str()
                .is_some_and(|name| name.to_lowercase() == project)
        });
    }
    false
}

#[cfg(test)]
pub(super) fn upsert_note(conn: &Connection, note: &NoteUpsert) -> rusqlite::Result<Note> {
    upsert_content(conn, note, "note", None)
}

pub(crate) fn upsert_content(
    conn: &Connection,
    note: &NoteUpsert,
    kind: &str,
    artifact_kind: Option<&str>,
) -> rusqlite::Result<Note> {
    let existing_kind: Option<(String, Option<String>)> = conn
        .query_row(
            "SELECT content_kind, artifact_kind FROM notes WHERE id = ?1",
            params![note.id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    if existing_kind
        .as_ref()
        .is_some_and(|(category, subtype)| category != kind || subtype.as_deref() != artifact_kind)
    {
        return Err(rusqlite::Error::InvalidParameterName(
            "Content belongs to a different kind".into(),
        ));
    }
    let title = normalize_title(&note.title);
    let body = note.body.replace("\r\n", "\n").replace('\r', "\n");
    let tags = normalize_tags(&note.tags);
    let tags_json = serde_json::to_string(&tags)
        .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?;
    let source_session_id = note
        .source_session_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let source_cwd = note
        .source_cwd
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let now = now_millis();

    if let Some(existing) = get_content(conn, &note.id, kind)? {
        // A save that started from an older copy is refused rather than
        // overwriting what the user or another agent wrote since.
        if let Some(expected) = note.expected_updated_at {
            if existing.updated_at != expected {
                return Err(rusqlite::Error::InvalidParameterName(CONFLICT.into()));
            }
        }
        let pinned = note.pinned.unwrap_or(existing.pinned);
        let project_cwd = if note.clear_source_cwd {
            None
        } else {
            source_cwd
                .map(str::to_string)
                .or_else(|| existing.source_cwd.clone())
        };
        // Project changes keep the note in its current position in the list.
        let updated_at =
            if title == existing.title && body == existing.body && tags == existing.tags {
                existing.updated_at
            } else {
                now
            };
        // A pending slug is replaced once, by the first finalizing save with
        // a real title; every other slug stays put so @note/ references keep
        // working. Nothing here sets pending back on.
        let (slug, slug_pending) =
            if note.finalize_slug && existing.slug_pending && !is_placeholder_title(&title) {
                (unique_slug(conn, &title)?, false)
            } else {
                (existing.slug, existing.slug_pending)
            };
        conn.execute(
            "UPDATE notes
             SET title = ?1, body = ?2, tags_json = ?3, updated_at = ?4,
                 source_cwd = ?6, slug = ?7, slug_pending = ?8, pinned = ?9
             WHERE id = ?5",
            params![
                title,
                body,
                tags_json,
                updated_at,
                note.id,
                project_cwd,
                slug,
                slug_pending,
                pinned
            ],
        )?;
        Ok(Note {
            id: note.id.clone(),
            slug,
            title,
            body,
            tags,
            pinned,
            source_session_id: existing.source_session_id,
            source_cwd: project_cwd,
            slug_pending,
            created_at: existing.created_at,
            updated_at,
        })
    } else {
        // Decided before normalization: a blank title gets a generated slug,
        // while an explicit "Untitled" or "Untitled 2" owns the slug it gets.
        let pinned = note.pinned.unwrap_or(false);
        let slug_pending = note.title.trim().is_empty();
        let slug = unique_slug(conn, &title)?;
        conn.execute(
            "INSERT INTO notes (
               id, slug, title, body, source_session_id, source_cwd, tags_json,
               created_at, updated_at, slug_pending, content_kind, artifact_kind, pinned
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            params![
                note.id,
                slug,
                title,
                body,
                source_session_id,
                source_cwd,
                tags_json,
                now,
                now,
                slug_pending,
                kind,
                artifact_kind,
                pinned
            ],
        )?;
        Ok(Note {
            id: note.id.clone(),
            slug,
            title,
            body,
            tags,
            pinned,
            source_session_id: source_session_id.map(str::to_string),
            source_cwd: source_cwd.map(str::to_string),
            slug_pending,
            created_at: now,
            updated_at: now,
        })
    }
}

pub(super) fn delete_note(conn: &Connection, id: &str) -> rusqlite::Result<()> {
    conn.execute(
        "DELETE FROM notes WHERE id = ?1 AND content_kind = 'note'",
        params![id],
    )?;
    Ok(())
}

/// The message a caller sees for a failed content save. A stale editor's
/// conflict reads as one plain sentence instead of a SQL prefix.
pub(super) fn save_error(error: rusqlite::Error) -> String {
    match &error {
        rusqlite::Error::InvalidParameterName(reason) if reason == CONFLICT => CONFLICT.to_string(),
        _ => error.to_string(),
    }
}

pub(super) fn sql(error: rusqlite::Error) -> String {
    error.to_string()
}

pub(super) fn read_note(row: &rusqlite::Row<'_>) -> rusqlite::Result<Note> {
    let tags_json: String = row.get(6)?;
    let tags = serde_json::from_str::<Vec<String>>(&tags_json).unwrap_or_default();
    let pinned: i64 = row.get(10)?;
    Ok(Note {
        id: row.get(0)?,
        slug: row.get(1)?,
        title: row.get(2)?,
        body: row.get(3)?,
        tags,
        pinned: pinned != 0,
        source_session_id: row.get(4)?,
        source_cwd: row.get(5)?,
        created_at: row.get(7)?,
        updated_at: row.get(8)?,
        slug_pending: row.get(9)?,
    })
}

pub(super) fn normalize_tags(tags: &[String]) -> Vec<String> {
    let mut normalized = Vec::new();
    for input in tags {
        let tag = input
            .trim()
            .trim_start_matches('#')
            .split_whitespace()
            .collect::<Vec<_>>()
            .join("-")
            .to_lowercase();
        let tag: String = tag.chars().take(TAG_MAX).collect();
        let tag = tag.trim_end_matches('-').to_string();
        if tag.is_empty() || normalized.contains(&tag) {
            continue;
        }
        normalized.push(tag);
        if normalized.len() == TAGS_MAX {
            break;
        }
    }
    normalized
}

pub(super) fn normalize_title(title: &str) -> String {
    let trimmed = title.trim();
    let sliced: String = trimmed.chars().take(TITLE_MAX).collect();
    let sliced = sliced.trim().to_string();
    if sliced.is_empty() {
        "Untitled".into()
    } else {
        sliced
    }
}

/// Lowercase ASCII words of `title` joined by single hyphens, untruncated.
/// One character's plain ASCII stand-in, for slugs and for searching without
/// the Turkish or accented letters a title was typed with.
pub(super) fn transliterate(ch: char) -> Option<char> {
    Some(match ch {
        'ş' | 'Ş' => 's',
        'ğ' | 'Ğ' => 'g',
        'ı' | 'İ' => 'i',
        'ç' | 'Ç' => 'c',
        'ö' | 'Ö' => 'o',
        'ü' | 'Ü' => 'u',
        'â' | 'Â' | 'á' | 'Á' | 'à' | 'À' | 'ä' | 'Ä' | 'å' | 'Å' | 'ã' | 'Ã' => 'a',
        'é' | 'É' | 'è' | 'È' | 'ê' | 'Ê' | 'ë' | 'Ë' => 'e',
        'í' | 'Í' | 'ì' | 'Ì' | 'î' | 'Î' | 'ï' | 'Ï' => 'i',
        'ó' | 'Ó' | 'ò' | 'Ò' | 'ô' | 'Ô' | 'õ' | 'Õ' => 'o',
        'ú' | 'Ú' | 'ù' | 'Ù' | 'û' | 'Û' => 'u',
        'ñ' | 'Ñ' => 'n',
        'ý' | 'Ý' | 'ÿ' | 'Ÿ' => 'y',
        _ => return None,
    })
}

/// Lowercase ASCII words of `title` joined by single hyphens, untruncated.
pub(super) fn slug_words(title: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for ch in title.chars() {
        let c = transliterate(ch).unwrap_or_else(|| ch.to_ascii_lowercase());
        if c.is_ascii_alphanumeric() {
            out.push(c);
            dash = false;
        } else if !out.is_empty() && !dash {
            out.push('-');
            dash = true;
        }
    }
    out.trim_end_matches('-').to_string()
}

pub(super) fn slugify(title: &str) -> String {
    let words = slug_words(title);
    let slug = words[..words.len().min(48)].trim_end_matches('-');
    if slug.is_empty() {
        "note".into()
    } else {
        slug.into()
    }
}

/// "Untitled" and "Untitled 2" read like generated slugs, so finalizing a
/// pending note under such a title would just trade one placeholder for
/// another; the note stays pending until it gets a real title. Checks the
/// whole title so text past the slug length cutoff still counts.
pub(super) fn is_placeholder_title(title: &str) -> bool {
    let words = slug_words(title);
    match words.strip_prefix("untitled") {
        Some("") => true,
        Some(rest) => rest
            .strip_prefix('-')
            .is_some_and(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit())),
        None => false,
    }
}

pub(super) fn unique_slug(conn: &Connection, title: &str) -> rusqlite::Result<String> {
    available_slug(conn, &slugify(title), SLUG_ATTEMPTS)
}

/// The first free slug for `base`, counting from `base-2` up to `attempts`
/// candidates. Past that the timestamp names it, and that one is checked too:
/// two inserts in the same millisecond take a counter instead of colliding on
/// the UNIQUE index.
pub(super) fn available_slug(
    conn: &Connection,
    base: &str,
    attempts: usize,
) -> rusqlite::Result<String> {
    for index in 0..attempts {
        let candidate = if index == 0 {
            base.to_string()
        } else {
            format!("{base}-{}", index + 1)
        };
        if !slug_taken(conn, &candidate)? {
            return Ok(candidate);
        }
    }
    let stamp = now_millis();
    let mut suffix = 0u32;
    loop {
        let candidate = if suffix == 0 {
            format!("{base}-{stamp}")
        } else {
            format!("{base}-{stamp}-{suffix}")
        };
        if !slug_taken(conn, &candidate)? {
            return Ok(candidate);
        }
        suffix = suffix.saturating_add(1);
    }
}

pub(super) fn slug_taken(conn: &Connection, slug: &str) -> rusqlite::Result<bool> {
    let taken: i64 = conn.query_row(
        "SELECT COUNT(*) FROM notes WHERE slug = ?1",
        params![slug],
        |row| row.get(0),
    )?;
    Ok(taken != 0)
}
