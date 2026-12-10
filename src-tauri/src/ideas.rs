//! Ideas: a Planka-style board for loose ideas, separate from the agents'
//! Kanban. Boards hold lists, lists hold cards, and each board has its own
//! colored labels. Cards are also embedded for meaning-based search when
//! semantic search is on (see `semantic_index::sync_documents`).

use std::collections::HashMap;

use std::sync::atomic::{AtomicBool, Ordering};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::session_store::{now_millis, validate_id, SessionStore};

pub(crate) const CHANGED: &str = "irgat:ideas-changed";
const DEFAULT_BOARD: &str = "Ideas";
const DEFAULT_LISTS: [&str; 4] = ["Inbox", "Exploring", "Next up", "Parked"];
pub(crate) const LABEL_COLORS: [&str; 9] = [
    "red", "orange", "yellow", "green", "teal", "blue", "purple", "pink", "gray",
];
const TITLE_MAX: usize = 200;
const NAME_MAX: usize = 60;
const DESCRIPTION_MAX: usize = 100_000;
const TASKS_MAX: usize = 100;
const TASK_MAX: usize = 300;
const LABELS_PER_BOARD_MAX: usize = 40;
const LISTS_MAX: usize = 30;
const BOARDS_MAX: usize = 30;
const PROJECT_MAX: usize = 4096;
const URL_MAX: usize = 2048;
const AUTHOR_MAX: usize = 200;
/// Where an idea came from: typed by hand, or filed from the Feed, a mail, a
/// note or by an agent.
pub(crate) const SOURCE_TYPES: [&str; 5] = ["manual", "feed", "mail", "note", "agent"];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeasState {
    pub boards: Vec<IdeaBoard>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeaBoard {
    pub id: String,
    pub title: String,
    pub lists: Vec<IdeaList>,
    pub labels: Vec<IdeaLabel>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeaList {
    pub id: String,
    pub title: String,
    pub cards: Vec<IdeaCard>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeaLabel {
    pub id: String,
    pub name: String,
    pub color: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeaTask {
    pub id: String,
    pub text: String,
    #[serde(default)]
    pub done: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeaCard {
    pub id: String,
    pub list_id: String,
    pub title: String,
    pub description: String,
    pub label_ids: Vec<String>,
    /// Project folder the idea is about; None for ideas about anything else.
    pub project: Option<String>,
    pub tasks: Vec<IdeaTask>,
    pub due_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    /// "manual", "feed", "mail", "note" or "agent"; None reads as manual.
    #[serde(default)]
    pub source_type: Option<String>,
    #[serde(default)]
    pub source_url: Option<String>,
    #[serde(default)]
    pub source_author: Option<String>,
    /// The Irgat looking into the idea, if any.
    #[serde(default)]
    pub assigned_irgat_id: Option<String>,
    /// The chat that works on the idea, if any.
    #[serde(default)]
    pub session_id: Option<String>,
    /// Archived ideas leave the board but stay recoverable.
    #[serde(default)]
    pub archived: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeaCardInput {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub label_ids: Vec<String>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub tasks: Vec<IdeaTask>,
    #[serde(default)]
    pub due_at: Option<i64>,
    /// For the fields below, None keeps what the card has on an update and
    /// an empty string clears it.
    #[serde(default)]
    pub source_type: Option<String>,
    #[serde(default)]
    pub source_url: Option<String>,
    #[serde(default)]
    pub source_author: Option<String>,
    #[serde(default)]
    pub assigned_irgat_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub archived: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeaSearchHit {
    pub card_id: String,
    pub score: f64,
    /// Found by meaning only: no query word appears in the card.
    pub semantic_only: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeaSearchResult {
    pub hits: Vec<IdeaSearchHit>,
    /// "on", "off" (not set up) or "unavailable" (the endpoint failed).
    pub semantic: &'static str,
    pub note: Option<String>,
}

pub(crate) fn ensure_tables(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS idea_boards (
           id TEXT PRIMARY KEY,
           title TEXT NOT NULL,
           position INTEGER NOT NULL,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS idea_lists (
           id TEXT PRIMARY KEY,
           board_id TEXT NOT NULL REFERENCES idea_boards(id) ON DELETE CASCADE,
           title TEXT NOT NULL,
           position INTEGER NOT NULL,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idea_lists_board ON idea_lists (board_id, position);
         CREATE TABLE IF NOT EXISTS idea_labels (
           id TEXT PRIMARY KEY,
           board_id TEXT NOT NULL REFERENCES idea_boards(id) ON DELETE CASCADE,
           name TEXT NOT NULL,
           color TEXT NOT NULL,
           position INTEGER NOT NULL,
           created_at INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idea_labels_board ON idea_labels (board_id, position);
         CREATE TABLE IF NOT EXISTS idea_cards (
           id TEXT PRIMARY KEY,
           list_id TEXT NOT NULL REFERENCES idea_lists(id) ON DELETE CASCADE,
           title TEXT NOT NULL,
           description TEXT NOT NULL DEFAULT '',
           label_ids_json TEXT NOT NULL DEFAULT '[]',
           project TEXT,
           tasks_json TEXT NOT NULL DEFAULT '[]',
           due_at INTEGER,
           position INTEGER NOT NULL,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idea_cards_list ON idea_cards (list_id, position);",
    )?;
    add_missing_card_columns(conn)
}

/// Columns added after the first release, added in place on older databases.
fn add_missing_card_columns(conn: &Connection) -> rusqlite::Result<()> {
    let existing: Vec<String> = conn
        .prepare("PRAGMA table_info(idea_cards)")?
        .query_map([], |row| row.get(1))?
        .collect::<rusqlite::Result<_>>()?;
    for (name, definition) in [
        ("source_type", "TEXT"),
        ("source_url", "TEXT"),
        ("source_author", "TEXT"),
        ("assigned_irgat_id", "TEXT"),
        ("session_id", "TEXT"),
        ("archived", "INTEGER NOT NULL DEFAULT 0"),
    ] {
        if !existing.iter().any(|column| column == name) {
            conn.execute_batch(&format!(
                "ALTER TABLE idea_cards ADD COLUMN {name} {definition}"
            ))?;
        }
    }
    Ok(())
}

// ---- commands ----------------------------------------------------------

#[tauri::command(async)]
pub fn ideas_load(app: AppHandle, store: State<'_, SessionStore>) -> Result<IdeasState, String> {
    let mut conn = store.lock_conn()?;
    let state = load_state(&mut conn)?;
    drop(conn);
    // Every change reindexes on its own; a load only catches up once per run,
    // so windows reloading after each change never pile up reindexes.
    if !INDEXED_ONCE.swap(true, Ordering::SeqCst) {
        reindex_state(&app, &state);
    }
    Ok(state)
}

static INDEXED_ONCE: AtomicBool = AtomicBool::new(false);

#[tauri::command(async)]
pub fn ideas_board_create(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
    title: String,
) -> Result<(), String> {
    create_board(&mut *store.lock_conn()?, &id, &title, now_millis())?;
    notify(&app, false);
    Ok(())
}

#[tauri::command(async)]
pub fn ideas_board_rename(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
    title: String,
) -> Result<(), String> {
    rename(
        &*store.lock_conn()?,
        "idea_boards",
        &id,
        &normalize_name(&title, "board")?,
    )?;
    notify(&app, false);
    Ok(())
}

#[tauri::command(async)]
pub fn ideas_board_delete(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
) -> Result<(), String> {
    delete_board(&mut *store.lock_conn()?, &id)?;
    notify(&app, true);
    Ok(())
}

#[tauri::command(async)]
pub fn ideas_list_create(
    app: AppHandle,
    store: State<'_, SessionStore>,
    board_id: String,
    id: String,
    title: String,
) -> Result<(), String> {
    create_list(
        &mut *store.lock_conn()?,
        &board_id,
        &id,
        &title,
        now_millis(),
    )?;
    notify(&app, false);
    Ok(())
}

#[tauri::command(async)]
pub fn ideas_list_rename(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
    title: String,
) -> Result<(), String> {
    rename(
        &*store.lock_conn()?,
        "idea_lists",
        &id,
        &normalize_name(&title, "list")?,
    )?;
    notify(&app, false);
    Ok(())
}

#[tauri::command(async)]
pub fn ideas_list_move(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
    index: usize,
) -> Result<(), String> {
    move_list(&mut *store.lock_conn()?, &id, index)?;
    notify(&app, false);
    Ok(())
}

#[tauri::command(async)]
pub fn ideas_list_delete(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
) -> Result<(), String> {
    delete_list(&mut *store.lock_conn()?, &id)?;
    notify(&app, true);
    Ok(())
}

#[tauri::command(async)]
pub fn ideas_card_create(
    app: AppHandle,
    store: State<'_, SessionStore>,
    list_id: String,
    card: IdeaCardInput,
    index: Option<usize>,
) -> Result<IdeaCard, String> {
    let card = create_card(
        &mut *store.lock_conn()?,
        &list_id,
        &card,
        index,
        now_millis(),
    )?;
    notify(&app, true);
    Ok(card)
}

#[tauri::command(async)]
pub fn ideas_card_update(
    app: AppHandle,
    store: State<'_, SessionStore>,
    card: IdeaCardInput,
) -> Result<IdeaCard, String> {
    let card = update_card(&mut *store.lock_conn()?, &card, now_millis())?;
    notify(&app, true);
    Ok(card)
}

#[tauri::command(async)]
pub fn ideas_card_move(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
    list_id: String,
    index: usize,
) -> Result<(), String> {
    let crossed = move_card(&mut *store.lock_conn()?, &id, &list_id, index, now_millis())?;
    // Another board drops the card's labels, which its embedded text carries.
    notify(&app, crossed);
    Ok(())
}

#[tauri::command(async)]
pub fn ideas_card_delete(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
) -> Result<(), String> {
    delete_card(&mut *store.lock_conn()?, &id)?;
    notify(&app, true);
    Ok(())
}

/// Undo for a deletion: the card comes back with its identity and times.
#[tauri::command(async)]
pub fn ideas_card_restore(
    app: AppHandle,
    store: State<'_, SessionStore>,
    card: IdeaCard,
    index: usize,
) -> Result<(), String> {
    restore_card(&mut *store.lock_conn()?, &card, index)?;
    notify(&app, true);
    Ok(())
}

#[tauri::command(async)]
pub fn ideas_label_save(
    app: AppHandle,
    store: State<'_, SessionStore>,
    board_id: String,
    label: IdeaLabel,
) -> Result<IdeaLabel, String> {
    let label = save_label(&mut *store.lock_conn()?, &board_id, &label, now_millis())?;
    notify(&app, true);
    Ok(label)
}

#[tauri::command(async)]
pub fn ideas_label_delete(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
) -> Result<(), String> {
    delete_label(&mut *store.lock_conn()?, &id)?;
    notify(&app, true);
    Ok(())
}

/// Ranks every card against `query`: words that appear in the card, fused
/// with meaning when semantic search is set up. Works without it.
#[tauri::command]
pub async fn ideas_search(
    app: AppHandle,
    query: String,
    limit: Option<usize>,
) -> Result<IdeaSearchResult, String> {
    let limit = limit.unwrap_or(20).clamp(1, 100);
    tauri::async_runtime::spawn_blocking(move || search(&app, &query, limit))
        .await
        .map_err(|e| e.to_string())?
}

fn search(app: &AppHandle, query: &str, limit: usize) -> Result<IdeaSearchResult, String> {
    let cards = {
        let store = app.state::<SessionStore>();
        let mut conn = store.lock_conn()?;
        all_cards(&mut conn)?
    };
    let query = query.trim();
    if query.is_empty() {
        return Ok(IdeaSearchResult {
            hits: Vec::new(),
            semantic: "off",
            note: None,
        });
    }
    let words = word_ranking(&cards, query);
    let (semantic, ranked, note) = match crate::semantic_index::rank_documents(
        app,
        IDEAS_CORPUS,
        IDEAS_SCOPE,
        &scrub_text(app, query),
        limit * 2,
    ) {
        Ok(Some(ranked)) => ("on", ranked, None),
        Ok(None) => ("off", Vec::new(), None),
        Err(error) => (
            "unavailable",
            Vec::new(),
            Some(format!(
                "Search by meaning is unavailable ({error}); showing word matches only."
            )),
        ),
    };
    Ok(IdeaSearchResult {
        hits: fuse(&cards, &words, &ranked, limit),
        semantic,
        note,
    })
}

// ---- semantic index ----------------------------------------------------

pub(crate) const IDEAS_CORPUS: &str = "ideas";
pub(crate) const IDEAS_SCOPE: &str = "all";

/// Brings the ideas' vectors up to date in the background.
fn reindex(app: &AppHandle) {
    let store = app.state::<SessionStore>();
    let Ok(mut conn) = store.lock_conn() else {
        return;
    };
    let Ok(state) = load_state(&mut conn) else {
        return;
    };
    drop(conn);
    reindex_state(app, &state);
}

/// Saved secret values never leave for the embedding endpoint.
fn reindex_state(app: &AppHandle, state: &IdeasState) {
    let documents = documents(state)
        .into_iter()
        .map(|(id, text)| (id, scrub_text(app, &text)))
        .collect();
    crate::semantic_index::sync_documents(app, IDEAS_CORPUS, IDEAS_SCOPE, documents);
}

fn scrub_text(app: &AppHandle, text: &str) -> String {
    let mut value = Value::String(text.to_string());
    crate::secrets::scrub_saved(app, &mut value);
    match value {
        Value::String(text) => text,
        _ => text.to_string(),
    }
}

/// The text a card is embedded as: what it says, plus its labels and project.
pub(crate) fn documents(state: &IdeasState) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for board in &state.boards {
        let labels: HashMap<&str, &str> = board
            .labels
            .iter()
            .map(|label| (label.id.as_str(), label.name.as_str()))
            .collect();
        for list in &board.lists {
            for card in &list.cards {
                out.push((card.id.clone(), card_text(card, &labels)));
            }
        }
    }
    out
}

fn card_text(card: &IdeaCard, labels: &HashMap<&str, &str>) -> String {
    let mut text = card.title.clone();
    if !card.description.trim().is_empty() {
        text.push_str("\n\n");
        text.push_str(card.description.trim());
    }
    let tasks: Vec<&str> = card.tasks.iter().map(|task| task.text.as_str()).collect();
    if !tasks.is_empty() {
        text.push_str("\n\n");
        text.push_str(&tasks.join("\n"));
    }
    let names: Vec<&str> = card
        .label_ids
        .iter()
        .filter_map(|id| labels.get(id.as_str()).copied())
        .collect();
    if !names.is_empty() {
        text.push_str("\n\nLabels: ");
        text.push_str(&names.join(", "));
    }
    if let Some(project) = card.project.as_deref() {
        text.push_str("\nProject: ");
        text.push_str(crate::semantic_index::last_path_segment(project));
    }
    text
}

/// Lowercased words, Turkish dotted/dotless i folded. Single letters stay:
/// "X" or "C" can be the whole point of a query.
fn words(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .map(fold)
        .collect()
}

/// A one-letter term matches only a whole word, or "a" would match every card.
fn term_in(term: &str, haystack: &str, haystack_words: &[String]) -> bool {
    if term.chars().count() == 1 {
        haystack_words.iter().any(|word| word == term)
    } else {
        haystack.contains(term)
    }
}

fn fold(word: &str) -> String {
    word.chars()
        .flat_map(|c| match c {
            'İ' | 'I' | 'ı' => vec!['i'],
            _ => c.to_lowercase().collect(),
        })
        .collect()
}

/// Cards that contain query words, best first: more distinct words, then a
/// title hit, then a whole-phrase hit.
fn word_ranking(cards: &[(IdeaCard, String)], query: &str) -> Vec<(String, f64)> {
    let terms = {
        let mut terms = words(query);
        terms.sort();
        terms.dedup();
        terms
    };
    if terms.is_empty() {
        return Vec::new();
    }
    let phrase = fold(query.trim());
    let mut scored: Vec<(String, f64)> = cards
        .iter()
        .filter_map(|(card, text)| {
            let haystack = fold(text);
            let haystack_words = words(text);
            let title = fold(&card.title);
            let title_words = words(&card.title);
            let hits = terms
                .iter()
                .filter(|term| term_in(term, &haystack, &haystack_words))
                .count();
            if hits == 0 {
                return None;
            }
            let in_title = terms
                .iter()
                .filter(|term| term_in(term, &title, &title_words))
                .count();
            let whole = if haystack.contains(&phrase) { 1.0 } else { 0.0 };
            Some((
                card.id.clone(),
                hits as f64 / terms.len() as f64
                    + 0.25 * in_title as f64 / terms.len() as f64
                    + 0.5 * whole,
            ))
        })
        .collect();
    scored.sort_by(|a, b| b.1.total_cmp(&a.1));
    scored
}

/// Reciprocal rank fusion of word matches and meaning. Meaning alone is
/// trusted only above a floor and within a band of the best match, or every
/// card would match every query and weak neighbours would crowd the top.
fn fuse(
    cards: &[(IdeaCard, String)],
    words: &[(String, f64)],
    meaning: &[(String, f32)],
    limit: usize,
) -> Vec<IdeaSearchHit> {
    const K: f64 = 60.0;
    const MEANING_FLOOR: f32 = 0.35;
    const MEANING_BAND: f32 = 0.15;
    let known: HashMap<&str, ()> = cards
        .iter()
        .map(|(card, _)| (card.id.as_str(), ()))
        .collect();
    let best = meaning
        .iter()
        .filter(|(id, _)| known.contains_key(id.as_str()))
        .map(|(_, cosine)| *cosine)
        .fold(f32::MIN, f32::max);
    let cutoff = MEANING_FLOOR.max(best - MEANING_BAND);
    let mut scores: HashMap<String, (f64, bool)> = HashMap::new();
    for (rank, (id, _)) in words.iter().enumerate() {
        let entry = scores.entry(id.clone()).or_insert((0.0, false));
        entry.0 += 1.0 / (K + rank as f64 + 1.0);
        entry.1 = true;
    }
    for (rank, (id, cosine)) in meaning.iter().enumerate() {
        if !known.contains_key(id.as_str()) {
            continue;
        }
        let matched = scores.get(id).is_some_and(|(_, word)| *word);
        if !matched && *cosine < cutoff {
            continue;
        }
        let entry = scores.entry(id.clone()).or_insert((0.0, false));
        entry.0 += 1.0 / (K + rank as f64 + 1.0);
    }
    let mut hits: Vec<IdeaSearchHit> = scores
        .into_iter()
        .map(|(card_id, (score, word))| IdeaSearchHit {
            card_id,
            score,
            semantic_only: !word,
        })
        .collect();
    hits.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| a.card_id.cmp(&b.card_id))
    });
    hits.truncate(limit);
    hits
}

// ---- storage -----------------------------------------------------------

fn notify(app: &AppHandle, content_changed: bool) {
    let _ = app.emit(CHANGED, ());
    if content_changed {
        reindex(app);
    }
}

fn sql(error: rusqlite::Error) -> String {
    error.to_string()
}

fn one_line(text: &str, max: usize) -> String {
    let single = text.split_whitespace().collect::<Vec<_>>().join(" ");
    single
        .chars()
        .take(max)
        .collect::<String>()
        .trim()
        .to_string()
}

fn normalize_name(name: &str, what: &str) -> Result<String, String> {
    let name = one_line(name, NAME_MAX);
    if name.is_empty() {
        return Err(format!("Name the {what} first."));
    }
    Ok(name)
}

fn normalize_title(title: &str) -> String {
    let title = one_line(title, TITLE_MAX);
    if title.is_empty() {
        "Untitled idea".into()
    } else {
        title
    }
}

fn normalize_description(text: &str) -> Result<String, String> {
    if text.len() > DESCRIPTION_MAX {
        return Err("The description is too long.".into());
    }
    Ok(text.replace("\r\n", "\n").replace('\r', "\n"))
}

fn normalize_project(project: Option<&str>) -> Result<Option<String>, String> {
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

fn normalize_tasks(tasks: &[IdeaTask]) -> Result<Vec<IdeaTask>, String> {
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
fn normalize_source_type(value: &str) -> Result<Option<String>, String> {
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
fn normalize_source_url(value: &str) -> Result<Option<String>, String> {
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

fn normalize_author(value: &str) -> Result<Option<String>, String> {
    let value = one_line(value, AUTHOR_MAX);
    Ok((!value.is_empty()).then_some(value))
}

fn normalize_link(value: &str, what: &str) -> Result<Option<String>, String> {
    let value = value.trim();
    if value.is_empty() {
        return Ok(None);
    }
    validate_id(value, what)?;
    Ok(Some(value.to_string()))
}

/// An input field over what the card has: None keeps it, "" clears it.
fn merged(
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
fn with_links(card: IdeaCard, input: &IdeaCardInput) -> Result<IdeaCard, String> {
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
fn normalize_label_ids(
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

fn label_ids(conn: &Connection, board_id: &str) -> rusqlite::Result<Vec<String>> {
    conn.prepare("SELECT id FROM idea_labels WHERE board_id = ?1")?
        .query_map([board_id], |row| row.get(0))?
        .collect()
}

fn to_json<T: Serialize>(value: &T) -> Result<String, String> {
    serde_json::to_string(value).map_err(|error| error.to_string())
}

fn rename(conn: &Connection, table: &str, id: &str, title: &str) -> Result<(), String> {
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

fn seed_board(conn: &Connection, id: &str, title: &str, now: i64) -> Result<(), String> {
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

fn read_boards(conn: &Connection) -> rusqlite::Result<Vec<IdeaBoard>> {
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
fn all_cards(conn: &mut Connection) -> Result<Vec<(IdeaCard, String)>, String> {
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

const CARD_SELECT: &str = "SELECT id, list_id, title, description, label_ids_json, project,
       tasks_json, due_at, created_at, updated_at, source_type, source_url, source_author,
       assigned_irgat_id, session_id, archived FROM idea_cards";

fn read_card(row: &rusqlite::Row<'_>) -> rusqlite::Result<IdeaCard> {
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

fn get_card(conn: &Connection, id: &str) -> Result<IdeaCard, String> {
    conn.query_row(&format!("{CARD_SELECT} WHERE id = ?1"), [id], read_card)
        .optional()
        .map_err(sql)?
        .ok_or_else(|| "This idea no longer exists.".to_string())
}

fn list_board(conn: &Connection, list_id: &str) -> Result<String, String> {
    conn.query_row(
        "SELECT board_id FROM idea_lists WHERE id = ?1",
        [list_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(sql)?
    .ok_or_else(|| "This list no longer exists.".to_string())
}

fn ids_in(
    conn: &Connection,
    sql_text: &str,
    parent: &str,
    excluding: &str,
) -> rusqlite::Result<Vec<String>> {
    conn.prepare(sql_text)?
        .query_map(params![parent, excluding], |row| row.get(0))?
        .collect()
}

fn card_ids(conn: &Connection, list_id: &str, excluding: &str) -> rusqlite::Result<Vec<String>> {
    ids_in(
        conn,
        "SELECT id FROM idea_cards WHERE list_id = ?1 AND id != ?2 ORDER BY position, created_at, id",
        list_id,
        excluding,
    )
}

fn list_ids(conn: &Connection, board_id: &str, excluding: &str) -> rusqlite::Result<Vec<String>> {
    ids_in(
        conn,
        "SELECT id FROM idea_lists WHERE board_id = ?1 AND id != ?2 ORDER BY position, created_at, id",
        board_id,
        excluding,
    )
}

fn write_card_positions(conn: &Connection, list_id: &str, ids: &[String]) -> rusqlite::Result<()> {
    let mut statement =
        conn.prepare("UPDATE idea_cards SET list_id = ?1, position = ?2 WHERE id = ?3")?;
    for (position, id) in ids.iter().enumerate() {
        statement.execute(params![list_id, position as i64, id])?;
    }
    Ok(())
}

fn write_list_positions(conn: &Connection, ids: &[String]) -> rusqlite::Result<()> {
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

fn insert_card_row(conn: &Connection, card: &IdeaCard) -> Result<(), String> {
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
            return Err("This label belongs to another board.".into())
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

// ---- agent actions -----------------------------------------------------

/// The `ideas.*` actions the app answers itself, against SQLite, for any agent
/// turn started in Irgatos — a 24/7 habit run with no window included.
pub const AGENT_ACTIONS: [&str; 8] = [
    "ideas.boards",
    "ideas.list",
    "ideas.search",
    "ideas.read",
    "ideas.add",
    "ideas.update",
    "ideas.move",
    "ideas.archive",
];

const AGENT_LIST_DEFAULT: usize = 50;
const AGENT_LIST_MAX: usize = 200;
const PREVIEW_MAX: usize = 200;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AgentListInput {
    board: Option<String>,
    list: Option<String>,
    label: Option<String>,
    project: Option<String>,
    irgat: Option<String>,
    archived: Option<bool>,
    limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AgentSearchInput {
    query: String,
    limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AgentReadInput {
    #[serde(alias = "cardId")]
    id: String,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum AgentTask {
    Text(String),
    Item {
        #[serde(default)]
        id: Option<String>,
        text: String,
        #[serde(default)]
        done: bool,
    },
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AgentAddInput {
    board: Option<String>,
    list: Option<String>,
    title: String,
    description: Option<String>,
    labels: Option<Vec<String>>,
    project: Option<String>,
    tasks: Option<Vec<AgentTask>>,
    source_type: Option<String>,
    source_url: Option<String>,
    source_author: Option<String>,
    assigned_irgat_id: Option<String>,
    session_id: Option<String>,
    request_id: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AgentUpdateInput {
    #[serde(alias = "cardId")]
    id: String,
    title: Option<String>,
    description: Option<String>,
    labels: Option<Vec<String>>,
    project: Option<String>,
    tasks: Option<Vec<AgentTask>>,
    source_type: Option<String>,
    source_url: Option<String>,
    source_author: Option<String>,
    assigned_irgat_id: Option<String>,
    session_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AgentMoveInput {
    #[serde(alias = "cardId")]
    id: String,
    board: Option<String>,
    list: Option<String>,
    index: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AgentArchiveInput {
    #[serde(alias = "cardId")]
    id: String,
    archived: Option<bool>,
}

fn agent_input<T: serde::de::DeserializeOwned>(input: &Value, action: &str) -> Result<T, String> {
    let input = if input.is_null() {
        json!({})
    } else {
        input.clone()
    };
    if !input.is_object() {
        return Err(format!(
            "{action} takes a JSON object; see `irgat app --help`."
        ));
    }
    serde_json::from_value(input).map_err(|error| format!("{action}: {error}"))
}

/// `ideas.*` for the agent of `session_id`. What the agent sends is scrubbed
/// of saved secret values before it can reach SQLite or the embedding
/// endpoint, so a title, description or checklist item never stores one.
pub(crate) fn agent_action(
    app: &AppHandle,
    session_id: &str,
    _cwd: &str,
    request_id: &str,
    action: &str,
    input: &Value,
) -> Result<Value, String> {
    if !AGENT_ACTIONS.contains(&action) {
        return Err(format!("Unknown ideas action: {action}"));
    }
    let mut scrubbed = input.clone();
    crate::secrets::scrub_saved(app, &mut scrubbed);
    let store = app
        .try_state::<SessionStore>()
        .ok_or_else(|| "The ideas database is not open".to_string())?;
    let scope = crate::irgat_scope::restricted_scope(app, session_id);
    if action == "ideas.search" {
        let input: AgentSearchInput = agent_input(&scrubbed, action)?;
        let limit = input.limit.unwrap_or(20).clamp(1, 100);
        let result = search(app, &input.query, limit)?;
        let state = load_state(&mut *store.lock_conn()?)?;
        let hits: Vec<Value> = result
            .hits
            .iter()
            .filter_map(|hit| {
                let (board, list, card) = locate(&state, &hit.card_id)?;
                if !idea_allowed(scope.as_ref(), card) {
                    return None;
                }
                let mut row = card_row(board, list, card);
                row["score"] = json!(hit.score);
                row["semanticOnly"] = json!(hit.semantic_only);
                Some(row)
            })
            .collect();
        return Ok(json!({ "hits": hits, "semantic": result.semantic, "note": result.note }));
    }
    let (value, changed) = {
        let mut conn = store.lock_conn()?;
        agent_dispatch(
            &mut conn,
            scope.as_ref(),
            session_id,
            request_id,
            action,
            &scrubbed,
            now_millis(),
        )?
    };
    if changed {
        notify(app, true);
    }
    Ok(value)
}

/// Whether a scoped Irgat may see an idea: one with no project, one for its
/// projects, or one assigned to it. Everyone else sees every idea.
fn idea_allowed(scope: Option<&crate::irgat_scope::SessionIrgatScope>, card: &IdeaCard) -> bool {
    let Some(scope) = scope else {
        return true;
    };
    card.assigned_irgat_id.as_deref() == Some(scope.irgat_id.as_str())
        || project_allowed(Some(scope), card.project.as_deref())
}

fn project_allowed(
    scope: Option<&crate::irgat_scope::SessionIrgatScope>,
    project: Option<&str>,
) -> bool {
    match (scope, project.map(str::trim).filter(|p| !p.is_empty())) {
        (Some(scope), Some(project)) => scope.allows_path(project),
        _ => true,
    }
}

/// Every action but search, on a connection: the answer and whether ideas
/// changed.
fn agent_dispatch(
    conn: &mut Connection,
    scope: Option<&crate::irgat_scope::SessionIrgatScope>,
    session_id: &str,
    request_id: &str,
    action: &str,
    input: &Value,
    now: i64,
) -> Result<(Value, bool), String> {
    if scope.is_some() {
        let id = input
            .get("id")
            .or_else(|| input.get("cardId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty());
        if let (Some(id), "ideas.read" | "ideas.update" | "ideas.move" | "ideas.archive") =
            (id, action)
        {
            if !idea_allowed(scope, &get_card(conn, id)?) {
                return Err(crate::irgat_scope::NO_PROJECT_ACCESS.into());
            }
        }
        if matches!(action, "ideas.add" | "ideas.update")
            && !project_allowed(scope, input.get("project").and_then(Value::as_str))
        {
            return Err(crate::irgat_scope::NO_PROJECT_ACCESS.into());
        }
    }
    match action {
        "ideas.boards" => {
            let _: AgentListInput = agent_input(&json!({}), action)?;
            let state = load_state(conn)?;
            let boards: Vec<Value> = state.boards.iter().map(board_row).collect();
            Ok((json!({ "boards": boards }), false))
        }
        "ideas.list" => {
            let input: AgentListInput = agent_input(input, action)?;
            Ok((list_cards(&load_state(conn)?, &input, scope)?, false))
        }
        "ideas.read" => {
            let input: AgentReadInput = agent_input(input, action)?;
            Ok((read_value(conn, input.id.trim())?, false))
        }
        "ideas.add" => {
            let input: AgentAddInput = agent_input(input, action)?;
            agent_add(conn, session_id, request_id, input, now)
        }
        "ideas.update" => {
            let input: AgentUpdateInput = agent_input(input, action)?;
            agent_update(conn, input, now)
        }
        "ideas.move" => {
            let input: AgentMoveInput = agent_input(input, action)?;
            let card = get_card(conn, input.id.trim())?;
            let state = load_state(conn)?;
            let (from, _, _) = locate(&state, &card.id)
                .ok_or_else(|| "This idea no longer exists.".to_string())?;
            let board = match input.board.as_deref() {
                Some(name) => find_board(&state, Some(name))?,
                None => from,
            };
            let list = match input.list.as_deref() {
                Some(name) => find_list(board, Some(name))?,
                None if board.id != from.id => find_list(board, None)?,
                None => return Err("Name the list to move the idea to.".into()),
            };
            let list_id = list.id.clone();
            move_card(
                conn,
                &card.id,
                &list_id,
                input.index.unwrap_or(usize::MAX),
                now,
            )?;
            Ok((read_value(conn, &card.id)?, true))
        }
        "ideas.archive" => {
            let input: AgentArchiveInput = agent_input(input, action)?;
            let card = get_card(conn, input.id.trim())?;
            let archived = input.archived.unwrap_or(true);
            let next = IdeaCardInput {
                archived: Some(archived),
                ..input_of(&card)
            };
            let saved = update_card(conn, &next, now)?;
            Ok((read_value(conn, &saved.id)?, saved != card))
        }
        _ => Err(format!("Unknown ideas action: {action}")),
    }
}

fn agent_add(
    conn: &mut Connection,
    session_id: &str,
    request_id: &str,
    input: AgentAddInput,
    now: i64,
) -> Result<(Value, bool), String> {
    if input.title.trim().is_empty() {
        return Err("Give the idea a title.".into());
    }
    let request = input
        .request_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .unwrap_or(request_id);
    let id = agent_card_id(session_id, request);
    // A retried request finds the idea it already filed.
    if get_card(conn, &id).is_ok() {
        return Ok((read_value(conn, &id)?, false));
    }
    let state = load_state(conn)?;
    let board = find_board(&state, input.board.as_deref())?.clone();
    let list_id = find_list(&board, input.list.as_deref())?.id.clone();
    let label_ids = label_ids_for(
        conn,
        &board,
        input.labels.as_deref().unwrap_or_default(),
        now,
    )?;
    let card = IdeaCardInput {
        id: id.clone(),
        title: input.title,
        description: input.description.unwrap_or_default(),
        label_ids,
        project: input.project,
        tasks: agent_tasks(input.tasks.unwrap_or_default()),
        due_at: None,
        source_type: Some(input.source_type.unwrap_or_else(|| "agent".into())),
        source_url: input.source_url,
        source_author: input.source_author,
        assigned_irgat_id: input.assigned_irgat_id,
        session_id: input.session_id,
        archived: None,
    };
    create_card(conn, &list_id, &card, None, now)?;
    Ok((read_value(conn, &id)?, true))
}

fn agent_update(
    conn: &mut Connection,
    input: AgentUpdateInput,
    now: i64,
) -> Result<(Value, bool), String> {
    let card = get_card(conn, input.id.trim())?;
    let label_ids = match input.labels.as_deref() {
        Some(names) => {
            let state = load_state(conn)?;
            let (board, _, _) = locate(&state, &card.id)
                .ok_or_else(|| "This idea no longer exists.".to_string())?;
            let board = board.clone();
            label_ids_for(conn, &board, names, now)?
        }
        None => card.label_ids.clone(),
    };
    let base = input_of(&card);
    let next = IdeaCardInput {
        title: input.title.unwrap_or(base.title.clone()),
        description: input.description.unwrap_or(base.description.clone()),
        label_ids,
        project: input.project.or(base.project.clone()),
        tasks: input.tasks.map(agent_tasks).unwrap_or(base.tasks.clone()),
        source_type: input.source_type,
        source_url: input.source_url,
        source_author: input.source_author,
        assigned_irgat_id: input.assigned_irgat_id,
        session_id: input.session_id,
        archived: None,
        ..base
    };
    let saved = update_card(conn, &next, now)?;
    Ok((read_value(conn, &saved.id)?, saved != card))
}

/// What a card holds now, as an update that changes nothing.
fn input_of(card: &IdeaCard) -> IdeaCardInput {
    IdeaCardInput {
        id: card.id.clone(),
        title: card.title.clone(),
        description: card.description.clone(),
        label_ids: card.label_ids.clone(),
        project: card.project.clone(),
        tasks: card.tasks.clone(),
        due_at: card.due_at,
        ..Default::default()
    }
}

fn agent_tasks(tasks: Vec<AgentTask>) -> Vec<IdeaTask> {
    tasks
        .into_iter()
        .map(|task| match task {
            AgentTask::Text(text) => (None, text, false),
            AgentTask::Item { id, text, done } => (id, text, done),
        })
        .map(|(id, text, done)| IdeaTask {
            id: id
                .filter(|id| validate_id(id, "task").is_ok())
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            text,
            done,
        })
        .collect()
}

/// The id an agent's idea is filed under: the same request always reaches the
/// same card, so a retry never files a second one.
fn agent_card_id(session_id: &str, request_id: &str) -> String {
    let clean = |text: &str, max: usize| -> String {
        text.chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
            .take(max)
            .collect()
    };
    let random = || uuid::Uuid::new_v4().simple().to_string();
    let session = Some(clean(session_id, 48))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(random);
    let request = Some(clean(request_id, 64))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(random);
    format!("idea-{session}-{request}")
}

/// Board labels for `names`, by name without case; a name the board does not
/// have yet becomes a new label.
fn label_ids_for(
    conn: &mut Connection,
    board: &IdeaBoard,
    names: &[String],
    now: i64,
) -> Result<Vec<String>, String> {
    let mut labels = board.labels.clone();
    let mut out = Vec::new();
    for name in names {
        let name = one_line(name, NAME_MAX);
        if name.is_empty() {
            continue;
        }
        let id = match labels
            .iter()
            .find(|label| label.id == name || fold(&label.name) == fold(&name))
        {
            Some(label) => label.id.clone(),
            None => {
                let label = save_label(
                    conn,
                    &board.id,
                    &IdeaLabel {
                        id: uuid::Uuid::new_v4().to_string(),
                        name: name.clone(),
                        color: LABEL_COLORS[(labels.len() * 2) % LABEL_COLORS.len()].into(),
                    },
                    now,
                )?;
                labels.push(label.clone());
                label.id
            }
        };
        if !out.contains(&id) {
            out.push(id);
        }
    }
    Ok(out)
}

fn same_name(a: &str, b: &str) -> bool {
    fold(a.trim()) == fold(b.trim())
}

/// A board by id or title, without case; the first board when none is named.
fn find_board<'a>(state: &'a IdeasState, name: Option<&str>) -> Result<&'a IdeaBoard, String> {
    match name.map(str::trim).filter(|n| !n.is_empty()) {
        None => state
            .boards
            .first()
            .ok_or_else(|| "There is no ideas board yet.".to_string()),
        Some(name) => state
            .boards
            .iter()
            .find(|board| board.id == name || same_name(&board.title, name))
            .ok_or_else(|| format!("No ideas board called \"{name}\"; see ideas.boards.")),
    }
}

/// A list of `board` by id or title, without case; the first when none is named.
fn find_list<'a>(board: &'a IdeaBoard, name: Option<&str>) -> Result<&'a IdeaList, String> {
    match name.map(str::trim).filter(|n| !n.is_empty()) {
        None => board
            .lists
            .first()
            .ok_or_else(|| "This board has no lists.".to_string()),
        Some(name) => board
            .lists
            .iter()
            .find(|list| list.id == name || same_name(&list.title, name))
            .ok_or_else(|| {
                format!(
                    "No list called \"{name}\" on {}; see ideas.boards.",
                    board.title
                )
            }),
    }
}

fn locate<'a>(
    state: &'a IdeasState,
    card_id: &str,
) -> Option<(&'a IdeaBoard, &'a IdeaList, &'a IdeaCard)> {
    state.boards.iter().find_map(|board| {
        board.lists.iter().find_map(|list| {
            list.cards
                .iter()
                .find(|card| card.id == card_id)
                .map(|card| (board, list, card))
        })
    })
}

fn board_row(board: &IdeaBoard) -> Value {
    json!({
        "id": board.id,
        "title": board.title,
        "labels": board.labels,
        "lists": board.lists.iter().map(|list| json!({
            "id": list.id,
            "title": list.title,
            "cardCount": list.cards.iter().filter(|c| !c.archived).count(),
            "archivedCount": list.cards.iter().filter(|c| c.archived).count(),
        })).collect::<Vec<_>>(),
    })
}

fn label_names(board: &IdeaBoard, card: &IdeaCard) -> Vec<String> {
    card.label_ids
        .iter()
        .filter_map(|id| board.labels.iter().find(|label| &label.id == id))
        .map(|label| label.name.clone())
        .collect()
}

/// One idea as an agent lists it: everything but the full text.
fn card_row(board: &IdeaBoard, list: &IdeaList, card: &IdeaCard) -> Value {
    let preview: String = card
        .description
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(PREVIEW_MAX)
        .collect();
    json!({
        "id": card.id,
        "title": card.title,
        "preview": preview,
        "board": { "id": board.id, "title": board.title },
        "list": { "id": list.id, "title": list.title },
        "labels": label_names(board, card),
        "project": card.project,
        "tasks": {
            "done": card.tasks.iter().filter(|t| t.done).count(),
            "total": card.tasks.len(),
        },
        "dueAt": card.due_at,
        "sourceType": card.source_type.as_deref().unwrap_or("manual"),
        "sourceUrl": card.source_url,
        "sourceAuthor": card.source_author,
        "assignedIrgatId": card.assigned_irgat_id,
        "sessionId": card.session_id,
        "archived": card.archived,
        "updatedAt": card.updated_at,
    })
}

fn read_value(conn: &mut Connection, id: &str) -> Result<Value, String> {
    validate_id(id, "idea")?;
    let state = load_state(conn)?;
    let (board, list, card) =
        locate(&state, id).ok_or_else(|| "This idea no longer exists.".to_string())?;
    let mut row = card_row(board, list, card);
    row["description"] = json!(card.description);
    row["tasks"] = json!(card.tasks);
    row["createdAt"] = json!(card.created_at);
    Ok(row)
}

fn list_cards(
    state: &IdeasState,
    input: &AgentListInput,
    scope: Option<&crate::irgat_scope::SessionIrgatScope>,
) -> Result<Value, String> {
    let boards: Vec<&IdeaBoard> = match input.board.as_deref() {
        Some(name) => vec![find_board(state, Some(name))?],
        None => state.boards.iter().collect(),
    };
    let archived = input.archived.unwrap_or(false);
    let limit = input
        .limit
        .unwrap_or(AGENT_LIST_DEFAULT)
        .clamp(1, AGENT_LIST_MAX);
    fn wanted(value: &Option<String>) -> Option<&str> {
        value.as_deref().map(str::trim).filter(|v| !v.is_empty())
    }
    let mut rows = Vec::new();
    let mut total = 0;
    for board in boards {
        let lists: Vec<&IdeaList> = match wanted(&input.list) {
            Some(name) => vec![find_list(board, Some(name))?],
            None => board.lists.iter().collect(),
        };
        for list in lists {
            for card in &list.cards {
                if card.archived != archived || !idea_allowed(scope, card) {
                    continue;
                }
                if let Some(label) = wanted(&input.label) {
                    if !board.labels.iter().any(|l| {
                        (l.id == label || same_name(&l.name, label))
                            && card.label_ids.contains(&l.id)
                    }) {
                        continue;
                    }
                }
                if let Some(project) = wanted(&input.project) {
                    let matches = card.project.as_deref().is_some_and(|p| {
                        p == project
                            || same_name(crate::semantic_index::last_path_segment(p), project)
                    });
                    if !matches {
                        continue;
                    }
                }
                if let Some(irgat) = wanted(&input.irgat) {
                    if card.assigned_irgat_id.as_deref() != Some(irgat) {
                        continue;
                    }
                }
                total += 1;
                if rows.len() < limit {
                    rows.push(card_row(board, list, card));
                }
            }
        }
    }
    Ok(json!({ "cards": rows, "total": total }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(id: &str, title: &str) -> IdeaCardInput {
        IdeaCardInput {
            id: id.into(),
            title: title.into(),
            description: String::new(),
            label_ids: Vec::new(),
            project: None,
            ..Default::default()
        }
    }

    fn titles(list: &IdeaList) -> Vec<&str> {
        list.cards.iter().map(|card| card.title.as_str()).collect()
    }

    fn first_board(conn: &mut Connection) -> IdeaBoard {
        load_state(conn).unwrap().boards.remove(0)
    }

    #[test]
    fn the_first_load_seeds_one_board_with_default_lists() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let state = load_state(&mut conn).unwrap();
        assert_eq!(state.boards.len(), 1);
        assert_eq!(state.boards[0].title, DEFAULT_BOARD);
        assert_eq!(
            state.boards[0]
                .lists
                .iter()
                .map(|l| l.title.as_str())
                .collect::<Vec<_>>(),
            DEFAULT_LISTS
        );
        let again = load_state(&mut conn).unwrap();
        assert_eq!(again.boards.len(), 1);
        assert_eq!(again.boards[0].id, state.boards[0].id);
    }

    #[test]
    fn cards_are_created_at_an_index_and_moved_between_lists() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let board = first_board(&mut conn);
        let inbox = &board.lists[0].id;
        let next = &board.lists[2].id;
        create_card(&mut conn, inbox, &input("a", "Voice notes"), None, 1).unwrap();
        create_card(
            &mut conn,
            inbox,
            &input("b", "Dark  mode\nfor mail"),
            None,
            2,
        )
        .unwrap();
        create_card(&mut conn, inbox, &input("c", ""), Some(0), 3).unwrap();
        let board = first_board(&mut conn);
        assert_eq!(
            titles(&board.lists[0]),
            ["Untitled idea", "Voice notes", "Dark mode for mail"]
        );

        move_card(&mut conn, "a", next, 0, 4).unwrap();
        move_card(&mut conn, "c", inbox, 9, 5).unwrap();
        let board = first_board(&mut conn);
        assert_eq!(
            titles(&board.lists[0]),
            ["Dark mode for mail", "Untitled idea"]
        );
        assert_eq!(titles(&board.lists[2]), ["Voice notes"]);
        assert_eq!(board.lists[2].cards[0].list_id, *next);
    }

    #[test]
    fn a_deleted_card_can_be_restored_in_place() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let board = first_board(&mut conn);
        let inbox = &board.lists[0].id;
        for (id, title) in [("a", "One"), ("b", "Two"), ("c", "Three")] {
            create_card(&mut conn, inbox, &input(id, title), None, 1).unwrap();
        }
        let card = get_card(&conn, "b").unwrap();
        delete_card(&mut conn, "b").unwrap();
        assert_eq!(titles(&first_board(&mut conn).lists[0]), ["One", "Three"]);
        restore_card(&mut conn, &card, 1).unwrap();
        assert_eq!(
            titles(&first_board(&mut conn).lists[0]),
            ["One", "Two", "Three"]
        );
        assert!(restore_card(&mut conn, &card, 1).is_err());
    }

    #[test]
    fn updates_keep_only_the_boards_labels_and_clean_checklists() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let board = first_board(&mut conn);
        let inbox = board.lists[0].id.clone();
        let label = IdeaLabel {
            id: "l1".into(),
            name: "  side   project ".into(),
            color: "teal".into(),
        };
        assert_eq!(
            save_label(&mut conn, &board.id, &label, 1).unwrap().name,
            "side project"
        );
        assert!(save_label(
            &mut conn,
            &board.id,
            &IdeaLabel {
                color: "neon".into(),
                ..label.clone()
            },
            1
        )
        .is_err());
        create_card(&mut conn, &inbox, &input("a", "Idea"), None, 1).unwrap();
        let card = update_card(
            &mut conn,
            &IdeaCardInput {
                label_ids: vec!["l1".into(), "ghost".into(), "l1".into()],
                project: Some("/work/irgatos/".into()),
                tasks: vec![
                    IdeaTask {
                        id: "t1".into(),
                        text: "  sketch it ".into(),
                        done: true,
                    },
                    IdeaTask {
                        id: "t2".into(),
                        text: "   ".into(),
                        done: false,
                    },
                ],
                due_at: Some(99),
                ..input("a", "Idea")
            },
            2,
        )
        .unwrap();
        assert_eq!(card.label_ids, ["l1"]);
        assert_eq!(card.project.as_deref(), Some("/work/irgatos"));
        assert_eq!(card.tasks.len(), 1);
        assert_eq!(card.tasks[0].text, "sketch it");
        assert_eq!(card.due_at, Some(99));
        assert_eq!(card.updated_at, 2);

        delete_label(&mut conn, "l1").unwrap();
        assert!(get_card(&conn, "a").unwrap().label_ids.is_empty());
    }

    #[test]
    fn moving_to_another_board_drops_labels() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let board = first_board(&mut conn);
        save_label(
            &mut conn,
            &board.id,
            &IdeaLabel {
                id: "l1".into(),
                name: "app".into(),
                color: "red".into(),
            },
            1,
        )
        .unwrap();
        create_card(
            &mut conn,
            &board.lists[0].id,
            &IdeaCardInput {
                label_ids: vec!["l1".into()],
                ..input("a", "Idea")
            },
            None,
            1,
        )
        .unwrap();
        create_board(&mut conn, "second", "Personal", 2).unwrap();
        let other = load_state(&mut conn)
            .unwrap()
            .boards
            .into_iter()
            .find(|b| b.id == "second")
            .unwrap();
        move_card(&mut conn, "a", &other.lists[1].id, 0, 3).unwrap();
        assert!(get_card(&conn, "a").unwrap().label_ids.is_empty());
    }

    #[test]
    fn lists_and_boards_keep_one_each() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let board = first_board(&mut conn);
        assert!(delete_board(&mut conn, &board.id).is_err());
        let ids: Vec<String> = board.lists.iter().map(|l| l.id.clone()).collect();
        create_card(
            &mut conn,
            &ids[0],
            &input("a", "Gone with its list"),
            None,
            1,
        )
        .unwrap();
        for id in &ids[..3] {
            delete_list(&mut conn, id).unwrap();
        }
        assert!(delete_list(&mut conn, &ids[3]).is_err());
        assert!(get_card(&conn, "a").is_err());

        create_list(&mut conn, &board.id, "new", "Later", 1).unwrap();
        move_list(&mut conn, "new", 0).unwrap();
        let board = first_board(&mut conn);
        assert_eq!(
            board
                .lists
                .iter()
                .map(|l| l.title.as_str())
                .collect::<Vec<_>>(),
            ["Later", "Parked"]
        );
        create_board(&mut conn, "b2", "Other", 2).unwrap();
        delete_board(&mut conn, &board.id).unwrap();
        let state = load_state(&mut conn).unwrap();
        assert_eq!(state.boards.len(), 1);
        assert_eq!(state.boards[0].id, "b2");
    }

    fn searchable(id: &str, title: &str, description: &str) -> (IdeaCard, String) {
        let card = IdeaCard {
            id: id.into(),
            list_id: "l".into(),
            title: title.into(),
            description: description.into(),
            label_ids: Vec::new(),
            project: None,
            tasks: Vec::new(),
            due_at: None,
            created_at: 0,
            updated_at: 0,
            source_type: None,
            source_url: None,
            source_author: None,
            assigned_irgat_id: None,
            session_id: None,
            archived: false,
        };
        let text = card_text(&card, &HashMap::new());
        (card, text)
    }

    #[test]
    fn word_search_folds_turkish_case_and_prefers_titles() {
        let cards = vec![
            searchable("a", "Sesli not", "İstanbul gezisi için fikir"),
            searchable("b", "İstanbul rehberi", ""),
            searchable("c", "Kahve", "nothing here"),
        ];
        let ranked = word_ranking(&cards, "istanbul");
        assert_eq!(
            ranked.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>(),
            ["b", "a"]
        );
        assert!(word_ranking(&cards, " ? ").is_empty());
    }

    #[test]
    fn fusion_keeps_strong_meaning_matches_and_drops_weak_ones() {
        let cards = vec![
            searchable("a", "Sesli not", ""),
            searchable("b", "Podcast kaydı", ""),
            searchable("c", "Kahve", ""),
        ];
        let words = word_ranking(&cards, "sesli");
        let meaning = vec![
            ("b".to_string(), 0.62f32),
            ("a".to_string(), 0.58),
            ("c".to_string(), 0.10),
            ("gone".to_string(), 0.9),
        ];
        let hits = fuse(&cards, &words, &meaning, 10);
        let ids: Vec<&str> = hits.iter().map(|hit| hit.card_id.as_str()).collect();
        assert_eq!(ids, ["a", "b"]);
        assert!(!hits[0].semantic_only);
        assert!(hits[1].semantic_only);
    }

    #[test]
    fn documents_carry_labels_tasks_and_project() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let board = first_board(&mut conn);
        save_label(
            &mut conn,
            &board.id,
            &IdeaLabel {
                id: "l1".into(),
                name: "voice".into(),
                color: "blue".into(),
            },
            1,
        )
        .unwrap();
        create_card(
            &mut conn,
            &board.lists[0].id,
            &IdeaCardInput {
                description: "Read replies aloud".into(),
                label_ids: vec!["l1".into()],
                project: Some("/Users/t/irgatos".into()),
                tasks: vec![IdeaTask {
                    id: "t".into(),
                    text: "try Kahya".into(),
                    done: false,
                }],
                ..input("a", "Summaries")
            },
            None,
            1,
        )
        .unwrap();
        let docs = documents(&load_state(&mut conn).unwrap());
        assert_eq!(docs.len(), 1);
        assert_eq!(
            docs[0].1,
            "Summaries\n\nRead replies aloud\n\ntry Kahya\n\nLabels: voice\nProject: irgatos"
        );
    }

    #[test]
    fn older_databases_gain_the_new_card_columns() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE idea_cards (id TEXT PRIMARY KEY, list_id TEXT NOT NULL,
               title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
               label_ids_json TEXT NOT NULL DEFAULT '[]', project TEXT,
               tasks_json TEXT NOT NULL DEFAULT '[]', due_at INTEGER,
               position INTEGER NOT NULL, created_at INTEGER NOT NULL,
               updated_at INTEGER NOT NULL);
             INSERT INTO idea_cards (id, list_id, title, position, created_at, updated_at)
               VALUES ('old', 'l', 'Old idea', 0, 1, 1);",
        )
        .unwrap();
        ensure_tables(&conn).unwrap();
        ensure_tables(&conn).unwrap();
        let card = get_card(&conn, "old").unwrap();
        assert!(!card.archived);
        assert_eq!(card.source_type, None);
    }

    #[test]
    fn provenance_and_links_are_kept_cleared_and_checked() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let board = first_board(&mut conn);
        let inbox = board.lists[0].id.clone();
        create_card(
            &mut conn,
            &inbox,
            &IdeaCardInput {
                source_type: Some("Feed".into()),
                source_url: Some("https://example.com/post".into()),
                source_author: Some("  Ada  ".into()),
                ..input("a", "Idea")
            },
            None,
            1,
        )
        .unwrap();
        let card = get_card(&conn, "a").unwrap();
        assert_eq!(card.source_type.as_deref(), Some("feed"));
        assert_eq!(card.source_author.as_deref(), Some("Ada"));
        // An update that leaves the links out keeps them.
        let card = update_card(
            &mut conn,
            &IdeaCardInput {
                assigned_irgat_id: Some("infra".into()),
                session_id: Some("s-1".into()),
                ..input("a", "Renamed")
            },
            2,
        )
        .unwrap();
        assert_eq!(card.source_url.as_deref(), Some("https://example.com/post"));
        assert_eq!(card.assigned_irgat_id.as_deref(), Some("infra"));
        let card = update_card(
            &mut conn,
            &IdeaCardInput {
                source_url: Some(String::new()),
                archived: Some(true),
                ..input("a", "Renamed")
            },
            3,
        )
        .unwrap();
        assert_eq!(card.source_url, None);
        assert!(card.archived);
        for bad in [
            IdeaCardInput {
                source_url: Some("javascript:alert(1)".into()),
                ..input("a", "x")
            },
            IdeaCardInput {
                source_type: Some("rumor".into()),
                ..input("a", "x")
            },
            IdeaCardInput {
                session_id: Some("../etc".into()),
                ..input("a", "x")
            },
        ] {
            assert!(update_card(&mut conn, &bad, 4).is_err());
        }
        assert_eq!(get_card(&conn, "a").unwrap().title, "Renamed");
    }

    #[test]
    fn moving_reports_a_board_change() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let board = first_board(&mut conn);
        create_card(&mut conn, &board.lists[0].id, &input("a", "Idea"), None, 1).unwrap();
        assert!(!move_card(&mut conn, "a", &board.lists[1].id, 0, 2).unwrap());
        create_board(&mut conn, "b2", "Other", 3).unwrap();
        let other = load_state(&mut conn)
            .unwrap()
            .boards
            .into_iter()
            .find(|b| b.id == "b2")
            .unwrap();
        assert!(move_card(&mut conn, "a", &other.lists[0].id, 0, 4).unwrap());
    }

    #[test]
    fn single_letter_terms_match_whole_words_only() {
        let cards = vec![
            searchable("a", "Post to X", ""),
            searchable("b", "Xylophone", ""),
        ];
        let ranked = word_ranking(&cards, "X");
        assert_eq!(
            ranked.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>(),
            ["a"]
        );
        // Repeated words count once, wherever they are.
        let twice = word_ranking(&cards, "post x post");
        assert_eq!(twice.len(), 1);
    }

    #[test]
    fn meaning_matches_far_below_the_best_one_are_dropped() {
        let cards = vec![
            searchable("a", "One", ""),
            searchable("b", "Two", ""),
            searchable("c", "Three", ""),
        ];
        let meaning = vec![
            ("a".to_string(), 0.9f32),
            ("b".to_string(), 0.8),
            ("c".to_string(), 0.5),
        ];
        let hits = fuse(&cards, &[], &meaning, 10);
        let ids: Vec<&str> = hits.iter().map(|hit| hit.card_id.as_str()).collect();
        assert_eq!(ids, ["a", "b"]);
    }

    fn agent(conn: &mut Connection, action: &str, input: Value) -> (Value, bool) {
        agent_dispatch(conn, None, "sess-1", "req-1", action, &input, 10).unwrap()
    }

    #[test]
    fn agents_file_ideas_once_per_request_and_keep_them() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let (boards, changed) = agent(&mut conn, "ideas.boards", json!({}));
        assert!(!changed);
        assert_eq!(boards["boards"][0]["lists"][0]["title"], "Inbox");

        let add = json!({
            "title": "Dark mode for mail",
            "description": "Seen on the feed",
            "list": "exploring",
            "labels": ["UI", "ui"],
            "tasks": ["sketch", {"text": "ask", "done": true}],
            "sourceType": "feed",
            "sourceUrl": "https://news.example/item",
            "assignedIrgatId": "asistan",
            "requestId": "triage-7",
        });
        let (card, changed) = agent(&mut conn, "ideas.add", add.clone());
        assert!(changed);
        assert_eq!(card["list"]["title"], "Exploring");
        assert_eq!(card["labels"], json!(["UI"]));
        assert_eq!(card["sourceType"], "feed");
        assert_eq!(card["tasks"].as_array().unwrap().len(), 2);
        let (again, changed) = agent(&mut conn, "ideas.add", add);
        assert!(!changed);
        assert_eq!(again["id"], card["id"]);
        let id = card["id"].as_str().unwrap().to_string();

        let (listed, _) = agent(
            &mut conn,
            "ideas.list",
            json!({"label": "ui", "irgat": "asistan"}),
        );
        assert_eq!(listed["total"], 1);
        let (none, _) = agent(&mut conn, "ideas.list", json!({"irgat": "infra"}));
        assert_eq!(none["total"], 0);

        let (updated, changed) = agent(
            &mut conn,
            "ideas.update",
            json!({"id": id, "title": "Dark mode", "sessionId": "chat-9"}),
        );
        assert!(changed);
        assert_eq!(updated["title"], "Dark mode");
        assert_eq!(updated["sessionId"], "chat-9");
        assert_eq!(updated["description"], "Seen on the feed");
        assert_eq!(updated["labels"], json!(["UI"]));

        let (moved, _) = agent(&mut conn, "ideas.move", json!({"id": id, "list": "Parked"}));
        assert_eq!(moved["list"]["title"], "Parked");
        assert!(agent_dispatch(
            &mut conn,
            None,
            "s",
            "r",
            "ideas.move",
            &json!({"id": id}),
            11
        )
        .is_err());

        let (archived, _) = agent(&mut conn, "ideas.archive", json!({"id": id}));
        assert_eq!(archived["archived"], true);
        let (shown, _) = agent(&mut conn, "ideas.list", json!({}));
        assert_eq!(shown["total"], 0);
        let (hidden, _) = agent(&mut conn, "ideas.list", json!({"archived": true}));
        assert_eq!(hidden["total"], 1);
        let (restored, _) = agent(
            &mut conn,
            "ideas.archive",
            json!({"cardId": id, "archived": false}),
        );
        assert_eq!(restored["archived"], false);

        let (read, _) = agent(&mut conn, "ideas.read", json!({"id": id}));
        assert_eq!(read["sourceUrl"], "https://news.example/item");
        assert!(agent_dispatch(
            &mut conn,
            None,
            "s",
            "r",
            "ideas.add",
            &json!({"title": "x", "nope": 1}),
            12
        )
        .is_err());
        assert!(agent_dispatch(
            &mut conn,
            None,
            "s",
            "r",
            "ideas.add",
            &json!({"title": "  "}),
            12
        )
        .is_err());
    }

    #[test]
    fn a_scoped_irgat_sees_only_ideas_it_may_reach() {
        let store = SessionStore::open_in_memory().unwrap();
        let mut conn = store.lock_conn().unwrap();
        let add = |conn: &mut Connection, request: &str, input: Value| {
            agent_dispatch(conn, None, "user", request, "ideas.add", &input, 10)
                .unwrap()
                .0
        };
        let mine = add(
            &mut conn,
            "r1",
            json!({"title": "Mine", "project": "/work/app"}),
        );
        let secret = add(
            &mut conn,
            "r2",
            json!({"title": "Secret", "project": "/work/secret"}),
        );
        let assigned = add(
            &mut conn,
            "r3",
            json!({"title": "Assigned", "project": "/work/secret", "assignedIrgatId": "irgat-a"}),
        );
        let loose = add(&mut conn, "r4", json!({"title": "Loose"}));
        let scope = crate::irgat_scope::SessionIrgatScope {
            irgat_id: "irgat-a".into(),
            projects: vec!["/work/app".into()],
            ..Default::default()
        };
        let mut scoped = |action: &str, input: Value| {
            agent_dispatch(&mut conn, Some(&scope), "s", "q", action, &input, 11)
        };
        let listed = scoped("ideas.list", json!({})).unwrap().0.to_string();
        assert!(listed.contains("Mine") && listed.contains("Assigned") && listed.contains("Loose"));
        assert!(!listed.contains("Secret"));
        let id = |card: &Value| card["id"].as_str().unwrap().to_string();
        let refused = crate::irgat_scope::NO_PROJECT_ACCESS;
        for action in ["ideas.read", "ideas.archive"] {
            assert_eq!(
                scoped(action, json!({"id": id(&secret)})).unwrap_err(),
                refused
            );
        }
        assert!(scoped("ideas.read", json!({"id": id(&mine)})).is_ok());
        assert!(scoped("ideas.read", json!({"id": id(&assigned)})).is_ok());
        assert!(scoped("ideas.read", json!({"id": id(&loose)})).is_ok());
        assert_eq!(
            scoped(
                "ideas.update",
                json!({"id": id(&mine), "project": "/work/secret"})
            )
            .unwrap_err(),
            refused
        );
        assert_eq!(
            scoped(
                "ideas.add",
                json!({"title": "X", "project": "/work/secret"})
            )
            .unwrap_err(),
            refused
        );
    }
}
