use super::*;

/// A key is virtual when it names a board the user made instead of a folder.
pub(super) fn is_custom_project(project: &str) -> bool {
    project
        .get(..CUSTOM_BOARD_PREFIX.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(CUSTOM_BOARD_PREFIX))
}

/// Folds Turkish letters into ASCII, so every board key is typeable and stays
/// the same however the title was typed.
pub(super) fn fold_latin(text: &str) -> String {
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
pub(super) fn custom_board_slug(text: &str) -> String {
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
pub(super) fn title_from_key(project: &str) -> String {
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
pub(super) fn project_title(project: &str, stored: &str) -> String {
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

pub(super) fn normalize_project(project: &str) -> Result<String, String> {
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
pub(super) fn validate_project(project: &str) -> Result<String, String> {
    let normalized = normalize_project(project)?;
    if normalized.chars().any(char::is_control) {
        return Err("That is not a usable board name.".into());
    }
    Ok(normalized)
}

/// The project a chat works in, when `cwd` names one. A 24/7 run and an ops
/// Irgat report an empty folder, `~` or the home directory instead.
pub(super) fn project_from_cwd(cwd: &str) -> Option<String> {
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

pub(super) fn normalize_board_title(title: &str) -> Result<String, String> {
    let single_line = title.split_whitespace().collect::<Vec<_>>().join(" ");
    let sliced: String = single_line.chars().take(BOARD_TITLE_MAX).collect();
    let sliced = sliced.trim();
    if sliced.is_empty() {
        return Err("Name the board first.".into());
    }
    Ok(sliced.to_string())
}

pub(super) fn normalize_card_title(title: &str) -> String {
    let single_line = title.split_whitespace().collect::<Vec<_>>().join(" ");
    let sliced: String = single_line.chars().take(CARD_TITLE_MAX).collect();
    let sliced = sliced.trim();
    if sliced.is_empty() {
        "Untitled".into()
    } else {
        sliced.to_string()
    }
}

pub(super) fn normalize_column_title(title: &str) -> Result<String, String> {
    let single_line = title.split_whitespace().collect::<Vec<_>>().join(" ");
    let sliced: String = single_line.chars().take(COLUMN_TITLE_MAX).collect();
    let sliced = sliced.trim();
    if sliced.is_empty() {
        return Err("Name the column first.".into());
    }
    Ok(sliced.to_string())
}

pub(super) fn normalize_notes(notes: &str) -> Result<String, String> {
    if notes.len() > NOTES_MAX {
        return Err("Card notes are too long.".into());
    }
    Ok(notes.replace("\r\n", "\n").replace('\r', "\n"))
}

pub(super) fn normalize_labels(labels: &[String]) -> Vec<String> {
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

pub(super) fn normalize_assignee(value: &str) -> Result<Option<String>, String> {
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
pub(super) fn normalize_priority(value: &str) -> Result<Option<String>, String> {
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
pub(super) fn normalize_due_at(due_at: i64) -> Option<i64> {
    (due_at > 0).then_some(due_at)
}

pub(super) fn normalize_checklist(items: &[ChecklistItem]) -> Result<Vec<ChecklistItem>, String> {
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

pub(super) fn checklist_json(items: &[ChecklistItem]) -> Result<Option<String>, String> {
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
pub(super) struct CardMeta {
    pub(super) assignee_irgat_id: Option<String>,
    pub(super) priority: Option<String>,
    pub(super) due_at: Option<i64>,
    pub(super) checklist: Vec<ChecklistItem>,
    pub(super) archived: bool,
}

impl CardMeta {
    pub(super) fn of(card: &KanbanCard) -> Self {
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
pub(super) fn meta_from_input(
    card: &KanbanCard,
    input: &KanbanCardInput,
) -> Result<CardMeta, String> {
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
