//! Semantic code search for agents: a per-project index of EmbeddingGemma
//! vectors, built in the background against a user-configured endpoint, and
//! a hybrid query that fuses it with `git grep`.
//!
//! Indexing is opt-in per project from Settings. Once a project has an index,
//! searches keep it fresh with an incremental pass at most every few minutes.
//! The endpoint key lives beside the other integration keys and never
//! reaches the webview.

mod chunk;
mod client;
mod documents;
mod index;
mod query;
mod source;
mod store;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use index::Progress;
use source::{folder_key, is_remote, Folder};
use store::{Store, CODE};

const CONFIG_FILE: &str = "semantic-index.json";
const KEY_FILE: &str = "semantic-index-key";
const DB_FILE: &str = "semantic-index.db";
/// Code retrieval loses 10-30 points of top-3 hits at 256 dimensions.
const DIMS: usize = 768;
pub const EVENT: &str = "semantic-index:progress";
const REFRESH_AFTER: Duration = Duration::from_secs(10 * 60);
/// A pass over a project on another machine reads every file through its
/// host, so it runs less often.
const REMOTE_REFRESH_AFTER: Duration = Duration::from_secs(30 * 60);
const MAX_QUERY_CHARS: usize = 500;
const MAX_GREP_TERMS: usize = 6;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Config {
    enabled: bool,
    endpoint: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    enabled: bool,
    endpoint: String,
    has_key: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectStatus {
    root: String,
    /// "none", "indexing", "partial" or "complete".
    state: &'static str,
    files: usize,
    chunks: usize,
    progress: Option<Progress>,
    updated_at: Option<i64>,
    last_error: Option<String>,
}

struct Job {
    cancel: AtomicBool,
    progress: Mutex<Progress>,
}

static JOBS: Mutex<Option<HashMap<String, Arc<Job>>>> = Mutex::new(None);
static REFRESHED: Mutex<Option<HashMap<String, Instant>>> = Mutex::new(None);

fn job(scope: &str) -> Option<Arc<Job>> {
    JOBS.lock().ok()?.as_ref()?.get(scope).cloned()
}

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

fn load_config(dir: &Path) -> Config {
    std::fs::read_to_string(dir.join(CONFIG_FILE))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn read_key(dir: &Path) -> Result<Option<String>, String> {
    crate::voice::read_secret(&dir.join(KEY_FILE))
}

fn settings(dir: &Path) -> Result<Settings, String> {
    let config = load_config(dir);
    Ok(Settings {
        enabled: config.enabled,
        endpoint: config.endpoint,
        has_key: read_key(dir)?.is_some(),
    })
}

/// Endpoint and key when semantic search is on and complete.
fn active(dir: &Path) -> Result<Option<(String, String)>, String> {
    let config = load_config(dir);
    if !config.enabled || config.endpoint.trim().is_empty() {
        return Ok(None);
    }
    Ok(read_key(dir)?.map(|key| (config.endpoint, key)))
}

/// The endpoint while semantic search is on, for the service status chip.
pub(crate) fn status_endpoint(app: &AppHandle) -> Option<String> {
    let config = load_config(&data_dir(app).ok()?);
    (config.enabled && !config.endpoint.trim().is_empty()).then_some(config.endpoint)
}

#[tauri::command(async)]
pub fn semantic_index_settings(app: AppHandle) -> Result<Settings, String> {
    settings(&data_dir(&app)?)
}

/// `key`: None leaves the stored key alone, "" removes it. Semantic search
/// only turns on with both an endpoint and a key.
#[tauri::command(async)]
pub fn semantic_index_save_settings(
    app: AppHandle,
    enabled: bool,
    endpoint: String,
    key: Option<String>,
) -> Result<Settings, String> {
    // The key and the endpoint live in two files; one save writes both
    // before the next starts, so they always pair up.
    static SAVES: Mutex<()> = Mutex::new(());
    let _save = SAVES.lock().unwrap_or_else(PoisonError::into_inner);
    let dir = data_dir(&app)?;
    let endpoint = endpoint.trim().to_string();
    if !endpoint.is_empty() {
        client::embeddings_url(&endpoint)?;
    }
    if let Some(key) = key {
        crate::voice::store_secret(&dir.join(KEY_FILE), &key)?;
    }
    let has_key = read_key(&dir)?.is_some();
    let config = Config {
        enabled: enabled && has_key && !endpoint.is_empty(),
        endpoint,
    };
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    crate::state_file::write_json_atomic(&dir.join(CONFIG_FILE), &config, true)?;
    crate::feed::scoring_changed(&app);
    if config.enabled {
        // Ideas embed on change; ones saved while search was off catch up now.
        crate::ideas::refresh_index(&app);
    }
    if !config.enabled {
        if let Ok(jobs) = JOBS.lock() {
            for job in jobs.iter().flat_map(|jobs| jobs.values()) {
                job.cancel.store(true, Ordering::Release);
            }
        }
    }
    settings(&dir)
}

#[tauri::command]
pub async fn semantic_index_status(
    app: AppHandle,
    roots: Vec<String>,
) -> Result<Vec<ProjectStatus>, String> {
    let dir = data_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let store = Store::open(&dir.join(DB_FILE))?;
        roots
            .into_iter()
            .map(|root| {
                let scope = folder_key(&root).unwrap_or(root.clone());
                status(&store, &root, &scope)
            })
            .collect()
    })
    .await
    .map_err(|e| e.to_string())?
}

fn status(store: &Store, root: &str, scope: &str) -> Result<ProjectStatus, String> {
    let stored = store.scope_status(CODE, scope)?;
    let running = job(scope);
    let progress = running
        .as_ref()
        .and_then(|job| job.progress.lock().ok().map(|p| p.clone()));
    let stored_state = match &stored {
        None => "none",
        Some(s) if s.complete => "complete",
        Some(_) => "partial",
    };
    let state = if running.is_some() {
        "indexing"
    } else {
        stored_state
    };
    let stored = stored.unwrap_or_default();
    Ok(ProjectStatus {
        root: root.to_string(),
        state,
        files: stored.items,
        chunks: stored.chunks,
        progress,
        updated_at: stored.updated_at,
        last_error: stored.last_error,
    })
}

/// Starts (or rebuilds) a project's index in the background.
#[tauri::command(async)]
pub fn semantic_index_build(app: AppHandle, root: String, rebuild: bool) -> Result<(), String> {
    start(&app, &folder_key(&root)?, rebuild).map(|_| ())
}

#[tauri::command]
pub fn semantic_index_cancel(root: String) -> Result<(), String> {
    if let Some(job) = job(&folder_key(&root)?) {
        job.cancel.store(true, Ordering::Release);
    }
    Ok(())
}

/// Stops indexing a project and deletes its vectors.
#[tauri::command]
pub async fn semantic_index_remove(app: AppHandle, root: String) -> Result<(), String> {
    let dir = data_dir(&app)?;
    let scope = folder_key(&root)?;
    if let Some(job) = job(&scope) {
        job.cancel.store(true, Ordering::Release);
    }
    tauri::async_runtime::spawn_blocking(move || {
        // Wait for a cancelled pass to let go, or it would write the scope back.
        for _ in 0..600 {
            if job(&scope).is_none() {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let mut store = Store::open(&dir.join(DB_FILE))?;
        store.clear_scope(CODE, &scope)?;
        let _ = app.emit(EVENT, status(&store, &root, &scope)?);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Starts a pass over the project indexed as `scope` (a `folder_key`) unless
/// one is already running. Returns whether it started.
fn start(app: &AppHandle, scope: &str, rebuild: bool) -> Result<bool, String> {
    let dir = data_dir(app)?;
    let (endpoint, key) = active(&dir)?
        .ok_or("Turn on semantic search with an endpoint and API key in Settings first")?;
    let embedder = client::Client::new(&endpoint, &key, DIMS)?;
    let scope = scope.to_string();
    let job = Arc::new(Job {
        cancel: AtomicBool::new(false),
        progress: Mutex::new(Progress::default()),
    });
    {
        let mut jobs = JOBS.lock().map_err(|_| "Indexer unavailable")?;
        let jobs = jobs.get_or_insert_with(HashMap::new);
        if jobs.contains_key(&scope) {
            return Ok(false);
        }
        jobs.insert(scope.clone(), job.clone());
    }
    if let Ok(mut refreshed) = REFRESHED.lock() {
        refreshed
            .get_or_insert_with(HashMap::new)
            .insert(scope.clone(), Instant::now());
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let result = run_pass(&app, &dir, &scope, &embedder, &job, rebuild);
        if let Ok(mut jobs) = JOBS.lock() {
            if let Some(jobs) = jobs.as_mut() {
                jobs.remove(&scope);
            }
        }
        if let Ok(store) = Store::open(&dir.join(DB_FILE)) {
            if let Err(error) = &result {
                let _ = store.set_scope_state(CODE, &scope, false, Some(error));
            }
            if let Ok(status) = status(&store, &scope, &scope) {
                let _ = app.emit(EVENT, status);
            }
        }
    });
    Ok(true)
}

fn run_pass(
    app: &AppHandle,
    dir: &Path,
    scope: &str,
    embedder: &client::Client,
    job: &Job,
    rebuild: bool,
) -> Result<(), String> {
    let mut store = Store::open(&dir.join(DB_FILE))?;
    if rebuild {
        store.clear_scope(CODE, scope)?;
    }
    if store.scope_status(CODE, scope)?.is_none() {
        store.set_scope_state(CODE, scope, false, None)?;
    }
    let folder = Folder::open(app, scope, Some(scope))?;
    let files = folder.files(&job.cancel)?;
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    let outcome = index::index_scope(
        &mut store,
        embedder,
        scope,
        &folder,
        &files,
        DIMS,
        &job.cancel,
        |progress| {
            if let Ok(mut current) = job.progress.lock() {
                *current = progress.clone();
            }
            if last_emit.elapsed() >= Duration::from_millis(500) {
                last_emit = Instant::now();
                let _ = app.emit(
                    EVENT,
                    json!({"root": scope, "state": "indexing", "progress": progress}),
                );
            }
        },
    )?;
    store.set_scope_state(CODE, scope, outcome == index::Outcome::Complete, None)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SearchInput {
    query: String,
    #[serde(default)]
    limit: Option<usize>,
    /// Another indexed project to search instead of the turn's folder: its
    /// path (on this Mac or `remote://`) or its folder name.
    #[serde(default)]
    project: Option<String>,
}

/// `code.search` for an agent: read-only, scoped to the folder its turn runs
/// in, or to another project the user has indexed (`project`), which may be
/// on a connected machine. Works without an index (grep only) and on a
/// partial one.
pub(crate) fn agent_search(
    app: &AppHandle,
    session_id: &str,
    cwd: &Path,
    input: &Value,
) -> Result<Value, String> {
    let irgat = crate::irgat_scope::restricted_scope(app, session_id);
    let input: SearchInput = serde_json::from_value(input.clone())
        .map_err(|e| format!("code.search takes {{\"query\":\"...\",\"limit\":8}}: {e}"))?;
    let query = input.query.trim();
    if query.is_empty() {
        return Err("query is empty".into());
    }
    if query.chars().count() > MAX_QUERY_CHARS {
        return Err(format!("query is longer than {MAX_QUERY_CHARS} characters"));
    }
    let limit = input.limit.unwrap_or(8).clamp(1, 20);
    let dir = data_dir(app)?;
    let active = active(&dir)?;
    let store = Store::open(&dir.join(DB_FILE))?;
    let allowed = irgat
        .as_ref()
        .map(|scope| move |key: &str| project_allowed(scope, key));
    let allowed = allowed.as_ref().map(|f| f as &dyn Fn(&str) -> bool);
    let cwd = match input.project.as_deref().map(str::trim) {
        Some(project) if !project.is_empty() => indexed_project_in(&store, project, allowed)?,
        _ => {
            let here = std::fs::canonicalize(cwd)
                .map(|path| source::local_key(&path))
                .map_err(|e| e.to_string());
            match irgat.as_ref() {
                // An Irgat outside its projects searches only its own.
                Some(scope) if !here.as_deref().is_ok_and(|key| project_allowed(scope, key)) => {
                    match scope.projects.as_slice() {
                        [] => return Err(crate::irgat_scope::NO_PROJECT_ACCESS.into()),
                        [one] => source::folder_key(one).unwrap_or_else(|_| one.clone()),
                        many => {
                            return Err(format!(
                                "Name one of your projects with \"project\": {}",
                                many.join(", ")
                            ))
                        }
                    }
                }
                _ => here?,
            }
        }
    };

    let embed = active.as_ref().map(|(endpoint, key)| {
        move |text: &str| {
            client::Client::for_query(endpoint, key, DIMS)
                .and_then(|c| c.embed(&[text.to_string()], client::Task::CodeRetrieval))
                .map(|mut vectors| vectors.pop().unwrap_or_default())
        }
    });
    let Found {
        hits,
        scope,
        mut note,
    } = search_folder(
        app,
        &store,
        embed
            .as_ref()
            .map(|f| f as &dyn Fn(&str) -> Result<Vec<f32>, String>),
        &cwd,
        query,
        limit,
    )?;

    const OFF: &str =
        "Semantic search is off in Irgatos Settings, so results come from git grep only.";
    let index = match &scope {
        Some(scope) => {
            let status = status(&store, scope, scope)?;
            if active.is_some() && job(scope).is_none() && refresh_due(scope) {
                let _ = start(app, scope, false);
            }
            if note.is_none() && active.is_none() {
                note = Some(OFF.into());
            } else if note.is_none() && status.state != "complete" {
                note = Some(match &status.progress {
                    Some(p) if p.total_files > p.done_files => format!(
                        "The semantic index is still being built ({} of {} changed files embedded); results may miss code that is not embedded yet.",
                        p.done_files, p.total_files
                    ),
                    _ => "The semantic index is incomplete; results may miss some code.".into(),
                });
            }
            json!({"state": status.state, "files": status.files, "chunks": status.chunks})
        }
        None => {
            note = note.or_else(|| {
                Some(if active.is_some() {
                    "This project has no semantic index, so results come from git grep only. The user can index it in Irgatos Settings > Providers > Semantic search.".into()
                } else {
                    OFF.into()
                })
            });
            json!({"state": "none"})
        }
    };
    Ok(json!({"results": hits, "index": index, "note": note}))
}

/// Turns a search query into a vector.
type EmbedQuery<'a> = &'a dyn Fn(&str) -> Result<Vec<f32>, String>;

struct Found {
    hits: Vec<query::Hit>,
    /// The indexed project holding the folder, if any.
    scope: Option<String>,
    note: Option<String>,
}

/// Whether an index key is one of an Irgat's projects or inside one.
fn project_allowed(scope: &crate::irgat_scope::SessionIrgatScope, key: &str) -> bool {
    scope.allows_path(key)
        || scope.projects.iter().any(|project| {
            let root = folder_key(project).unwrap_or_else(|_| project.clone());
            key == root || key.starts_with(&format!("{root}/"))
        })
}

/// An indexed project named by path or by folder name, as its index key.
#[cfg(test)]
fn indexed_project(store: &Store, project: &str) -> Result<String, String> {
    indexed_project_in(store, project, None)
}

/// As `indexed_project`, among the projects `allowed` passes only. A name
/// outside them is refused without listing what else is indexed.
fn indexed_project_in(
    store: &Store,
    project: &str,
    allowed: Option<&dyn Fn(&str) -> bool>,
) -> Result<String, String> {
    let mut scopes = store.scopes(CODE)?;
    if let Some(allowed) = allowed {
        scopes.retain(|scope| allowed(scope));
    }
    if let Ok(key) = folder_key(project) {
        if scopes
            .iter()
            .any(|scope| key == *scope || key.starts_with(&format!("{scope}/")))
        {
            return Ok(key);
        }
    }
    let named: Vec<&String> = scopes
        .iter()
        .filter(|scope| last_path_segment(scope).eq_ignore_ascii_case(project))
        .collect();
    match named.as_slice() {
        [one] => Ok((*one).clone()),
        [] if allowed.is_some() => Err(crate::irgat_scope::NO_PROJECT_ACCESS.into()),
        [] => Err(format!(
            "{project} has no semantic index. Indexed projects: {}",
            scopes.join(", ")
        )),
        _ => Err(format!(
            "More than one indexed project is called {project}; pass its path: {}",
            named
                .iter()
                .map(|s| s.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        )),
    }
}

/// The hybrid search itself over the folder indexed as or under `cwd` (a
/// `folder_key`). `embed` turns the query into a vector; without it, or
/// without an index for `cwd`, only grep contributes.
fn search_folder(
    app: &AppHandle,
    store: &Store,
    embed: Option<EmbedQuery<'_>>,
    cwd: &str,
    query: &str,
    limit: usize,
) -> Result<Found, String> {
    let (scope, prefix) = match scope_for(store, cwd)? {
        Some((scope, prefix)) => (Some(scope), prefix),
        None => (None, String::new()),
    };

    let mut note = None;
    let (chunks, query_vector) = match (&scope, embed) {
        (Some(scope), Some(embed)) => {
            let chunks = store.chunks(CODE, scope, &prefix)?;
            match embed(query) {
                Ok(vector) => (chunks, Some(vector)),
                Err(error) => {
                    note = Some(format!("Semantic search is unavailable ({error}); results come from git grep only."));
                    (Vec::new(), None)
                }
            }
        }
        _ => (Vec::new(), None),
    };
    let chunk_paths: Vec<Option<String>> = chunks
        .iter()
        .map(|c| c.item.strip_prefix(&prefix).map(str::to_string))
        .collect();

    let folder = Folder::open(app, cwd, scope.as_deref())?;
    let terms = query::terms(query);
    let terms = &terms[..terms.len().min(MAX_GREP_TERMS)];
    let cancel = AtomicBool::new(false);
    let mut matches = Vec::new();
    for (index, term) in terms.iter().enumerate() {
        let found = folder.grep(term, &cancel)?;
        matches.extend(found.into_iter().map(|m| query::LineMatch {
            path: m.relative,
            line: m.line,
            term: index,
            preview: query::clip_line(&m.preview, 160),
        }));
    }

    let hits = query::hybrid(
        query::Inputs {
            chunks: &chunks,
            chunk_paths: &chunk_paths,
            query_vector: query_vector.as_deref(),
            terms,
            matches: &matches,
        },
        limit,
        |path, start, end| {
            folder
                .text(path)
                .map(|text| query::preview_lines(&text, start, end))
                .unwrap_or_default()
        },
    );
    Ok(Found { hits, scope, note })
}

/// The deepest indexed project that holds `cwd`, and `cwd`'s path inside
/// it as a prefix of item paths ("" at the root, else ending in "/").
fn scope_for(store: &Store, cwd_key: &str) -> Result<Option<(String, String)>, String> {
    Ok(store
        .scopes(CODE)?
        .into_iter()
        .filter(|scope| cwd_key == scope || cwd_key.starts_with(&format!("{scope}/")))
        .max_by_key(String::len)
        .map(|scope| {
            let rest = cwd_key[scope.len()..].trim_start_matches('/');
            let prefix = if rest.is_empty() {
                String::new()
            } else {
                format!("{rest}/")
            };
            (scope, prefix)
        }))
}

fn refresh_due(scope: &str) -> bool {
    let Ok(mut refreshed) = REFRESHED.lock() else {
        return false;
    };
    let refreshed = refreshed.get_or_insert_with(HashMap::new);
    let after = if is_remote(scope) {
        REMOTE_REFRESH_AFTER
    } else {
        REFRESH_AFTER
    };
    refreshed.get(scope).is_none_or(|at| at.elapsed() >= after)
}

/// Whether `cwd` sits in a project with an index, for the agent hint. Agents
/// running on another machine cannot reach the app, so never there.
#[tauri::command]
pub async fn semantic_index_available(app: AppHandle, cwd: String) -> Result<bool, String> {
    let dir = data_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        if active(&dir)?.is_none() {
            return Ok(false);
        }
        if is_remote(&cwd) {
            return Ok(false);
        }
        let Ok(cwd) = folder_key(&cwd) else {
            return Ok(false);
        };
        let store = Store::open(&dir.join(DB_FILE))?;
        Ok(store
            .scopes(CODE)?
            .iter()
            .any(|scope| cwd == *scope || cwd.starts_with(&format!("{scope}/"))))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// A document to embed: its id and its text.
type Doc = (String, String);

/// Documents waiting to be embedded per corpus/scope, while a pass runs.
static DOC_SYNCS: Mutex<Option<HashMap<String, Option<Vec<Doc>>>>> = Mutex::new(None);

/// Embeds a corpus of short documents in the background: `docs` is the
/// complete set, so missing ids are dropped. Does nothing while semantic
/// search is off. Calls during a pass coalesce into one more pass.
pub(crate) fn sync_documents(
    app: &AppHandle,
    corpus: &'static str,
    scope: &'static str,
    docs: Vec<Doc>,
) {
    let Ok(dir) = data_dir(app) else {
        return;
    };
    let Ok(Some((endpoint, key))) = active(&dir) else {
        return;
    };
    let Ok(embedder) = client::Client::new(&endpoint, &key, DIMS) else {
        return;
    };
    let lane = format!("{corpus}\u{0}{scope}");
    {
        let Ok(mut syncs) = DOC_SYNCS.lock() else {
            return;
        };
        let syncs = syncs.get_or_insert_with(HashMap::new);
        if let Some(waiting) = syncs.get_mut(&lane) {
            *waiting = Some(docs);
            return;
        }
        syncs.insert(lane.clone(), None);
    }
    std::thread::spawn(move || {
        let mut docs = docs;
        loop {
            match Store::open(&dir.join(DB_FILE)) {
                Ok(mut store) => {
                    if let Err(error) =
                        documents::sync(&mut store, &embedder, corpus, scope, &docs, DIMS)
                    {
                        eprintln!("semantic index: {corpus} sync failed: {error}");
                    }
                }
                Err(error) => eprintln!("semantic index: {error}"),
            }
            let Ok(mut syncs) = DOC_SYNCS.lock() else {
                return;
            };
            let syncs = syncs.get_or_insert_with(HashMap::new);
            match syncs.get_mut(&lane).and_then(Option::take) {
                Some(next) => docs = next,
                None => {
                    syncs.remove(&lane);
                    return;
                }
            }
        }
    });
}

/// Document ids by meaning, best first, with their cosine. None while
/// semantic search is off.
pub(crate) fn rank_documents(
    app: &AppHandle,
    corpus: &str,
    scope: &str,
    query: &str,
    limit: usize,
) -> Result<Option<Vec<(String, f32)>>, String> {
    let dir = data_dir(app)?;
    let Some((endpoint, key)) = active(&dir)? else {
        return Ok(None);
    };
    let query: String = query.chars().take(MAX_QUERY_CHARS).collect();
    let vector = client::Client::for_query(&endpoint, &key, DIMS)?
        .embed(&[query], client::Task::SearchQuery)?
        .pop()
        .unwrap_or_default();
    let store = Store::open(&dir.join(DB_FILE))?;
    documents::rank(&store, corpus, scope, &vector, limit).map(Some)
}

/// The folder name at the end of a path, for showing a project by name.
pub(crate) fn last_path_segment(path: &str) -> &str {
    path.trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .filter(|name| !name.is_empty())
        .unwrap_or(path)
}

/// Embeds short texts for the Feed: posts as documents, interests as
/// queries. Items go out ahead of indexing, with a search's short deadline.
/// None while semantic search is off.
pub(crate) fn embed_texts(
    app: &AppHandle,
    texts: &[String],
    query: bool,
) -> Result<Option<Vec<Vec<f32>>>, String> {
    let Some((endpoint, key)) = active(&data_dir(app)?)? else {
        return Ok(None);
    };
    if texts.is_empty() {
        return Ok(Some(Vec::new()));
    }
    let client = client::Client::for_query(&endpoint, &key, DIMS)?;
    let task = if query {
        client::Task::SearchQuery
    } else {
        client::Task::Document
    };
    client.embed(texts, task).map(Some)
}

/// Whether the Feed can score posts by meaning right now.
pub(crate) fn embeddings_on(app: &AppHandle) -> bool {
    data_dir(app)
        .and_then(|dir| active(&dir))
        .is_ok_and(|active| active.is_some())
}

/// Turns a query into a code-retrieval vector, or explains why it cannot.
fn embed_code_query(app: &AppHandle, query: &str) -> Result<Vec<f32>, String> {
    let (endpoint, key) = active(&data_dir(app)?)?.ok_or("Semantic search is off")?;
    let query: String = query.chars().take(MAX_QUERY_CHARS).collect();
    client::Client::for_query(&endpoint, &key, DIMS)?
        .embed(&[query], client::Task::CodeRetrieval)
        .map(|mut vectors| vectors.pop().unwrap_or_default())
}

/// How many items of a corpus have vectors, for "indexed N of M".
pub(crate) fn corpus_items(app: &AppHandle, corpus: &str, scope: &str) -> Result<usize, String> {
    let store = Store::open(&data_dir(app)?.join(DB_FILE))?;
    Ok(store.items(corpus, scope)?.len())
}

/// Code found by meaning alone below this is noise. Measured on repguard
/// with EmbeddingGemma at 768 dims: unrelated queries top out at 0.66-0.70,
/// related ones reach 0.80.
const CODE_MEANING_FLOOR: f32 = 0.73;
/// Meaning hits further than this below the best one are dropped: the tail
/// of a related query blends into unrelated material.
const MEANING_BAND: f32 = 0.06;

/// The lowest cosine a meaning-only hit may have, given the best one.
pub(crate) fn meaning_cutoff(best: f32, floor: f32) -> f32 {
    floor.max(best - MEANING_BAND)
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CodeMeaningHit {
    path: String,
    relative: String,
    start_line: usize,
    end_line: usize,
    preview: String,
    score: f32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeMeaningResult {
    hits: Vec<CodeMeaningHit>,
    /// "on", "off" (not set up), "none" (this project has no index) or
    /// "unavailable" (the endpoint failed).
    semantic: &'static str,
    note: Option<String>,
    /// The index's state for this project: "complete", "partial", "indexing".
    index: Option<&'static str>,
}

/// Code in the open project by meaning, for the Search view: one window per
/// file, best first, above a floor. Word matches come from the Search view's
/// own content search.
#[tauri::command]
pub async fn semantic_code_search(
    app: AppHandle,
    cwd: String,
    query: String,
    limit: Option<usize>,
) -> Result<CodeMeaningResult, String> {
    let limit = limit.unwrap_or(8).clamp(1, 40);
    tauri::async_runtime::spawn_blocking(move || {
        let result = |semantic, note: Option<String>, index| CodeMeaningResult {
            hits: Vec::new(),
            semantic,
            note,
            index,
        };
        let query = query.trim();
        let dir = data_dir(&app)?;
        if query.is_empty() || active(&dir)?.is_none() {
            return Ok(result("off", None, None));
        }
        let Ok(cwd) = folder_key(&cwd) else {
            return Ok(result("none", None, None));
        };
        let store = Store::open(&dir.join(DB_FILE))?;
        let Some((scope, prefix)) = scope_for(&store, &cwd)? else {
            return Ok(result("none", None, None));
        };
        if job(&scope).is_none() && refresh_due(&scope) {
            let _ = start(&app, &scope, false);
        }
        let index = Some(status(&store, &scope, &scope)?.state);
        let vector = match embed_code_query(&app, query) {
            Ok(vector) => vector,
            Err(error) => {
                return Ok(result(
                    "unavailable",
                    Some(format!("Search by meaning is unavailable ({error}).")),
                    index,
                ))
            }
        };
        let chunks = store.chunks(CODE, &scope, &prefix)?;
        let folder = match Folder::open(&app, &cwd, Some(&scope)) {
            Ok(folder) => folder,
            Err(error) => {
                return Ok(result(
                    "unavailable",
                    Some(format!("Search by meaning is unavailable ({error}).")),
                    index,
                ))
            }
        };
        Ok(CodeMeaningResult {
            hits: code_meaning(&chunks, &vector, &prefix, &folder, limit),
            semantic: "on",
            note: None,
            index,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn code_meaning(
    chunks: &[store::StoredChunk],
    vector: &[f32],
    prefix: &str,
    folder: &Folder,
    limit: usize,
) -> Vec<CodeMeaningHit> {
    let mut files = std::collections::HashSet::new();
    let mut hits = Vec::new();
    let ranked = query::vector_ranking(chunks, vector, limit * 6);
    let cutoff = ranked.first().map_or(f32::MAX, |(_, best)| {
        meaning_cutoff(*best, CODE_MEANING_FLOOR)
    });
    for (index, score) in ranked {
        if score < cutoff || hits.len() >= limit {
            break;
        }
        let chunk = &chunks[index];
        let Some(relative) = chunk.item.strip_prefix(prefix) else {
            continue;
        };
        if !files.insert(relative.to_string()) {
            continue;
        }
        let preview = folder
            .text(relative)
            .map(|text| query::preview_lines(&text, chunk.start_line, chunk.end_line))
            .unwrap_or_default();
        hits.push(CodeMeaningHit {
            path: folder.display_path(relative),
            relative: relative.to_string(),
            start_line: chunk.start_line,
            end_line: chunk.end_line,
            preview: query::clip_line(
                &preview.split_whitespace().collect::<Vec<_>>().join(" "),
                200,
            ),
            score: (score * 1000.0).round() / 1000.0,
        });
    }
    hits
}

#[cfg(test)]
mod code_meaning_tests {
    use super::*;
    use store::StoredChunk;

    fn chunk(item: &str, start_line: usize, vector: Vec<f32>) -> StoredChunk {
        StoredChunk {
            item: item.into(),
            start_line,
            end_line: start_line + 9,
            vector,
        }
    }

    #[test]
    fn one_window_per_file_above_the_floor_inside_the_folder() {
        let dir = std::env::temp_dir().join(format!("code-meaning-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src/mail.rs"), "fn  parse_mail()\n{\n}\n").unwrap();
        let chunks = vec![
            chunk("app/src/mail.rs", 1, vec![1.0, 0.0]),
            chunk("app/src/mail.rs", 50, vec![0.9, 0.1]),
            chunk("app/src/feed.rs", 1, vec![0.97, 0.24]),
            chunk("other/x.rs", 1, vec![1.0, 0.0]),
            chunk("app/src/noise.rs", 1, vec![0.1, 0.9]),
        ];
        let folder = Folder::Local(dir.clone());
        let hits = code_meaning(&chunks, &[1.0, 0.0], "app/", &folder, 5);
        let got: Vec<(&str, usize)> = hits
            .iter()
            .map(|h| (h.relative.as_str(), h.start_line))
            .collect();
        assert_eq!(got, [("src/mail.rs", 1), ("src/feed.rs", 1)]);
        assert_eq!(hits[0].preview, "fn parse_mail()");
        assert_eq!(
            code_meaning(&chunks, &[1.0, 0.0], "app/", &folder, 1).len(),
            1
        );
        // Nothing clears the floor for an unrelated query.
        assert!(code_meaning(&chunks, &[0.6, -0.8], "app/", &folder, 5).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn agents_name_another_indexed_project_by_path_or_folder_name() {
        let store = Store::open_in_memory().unwrap();
        for scope in [
            "remote://env/home/boss/Documents/GitHub/penduses",
            "/Users/me/code/app",
            "remote://env/home/boss/app",
        ] {
            store.set_scope_state(CODE, scope, true, None).unwrap();
        }
        assert_eq!(
            indexed_project(&store, "penduses").unwrap(),
            "remote://env/home/boss/Documents/GitHub/penduses"
        );
        assert_eq!(
            indexed_project(
                &store,
                "remote://env/home/boss/Documents/GitHub/penduses/web/"
            )
            .unwrap(),
            "remote://env/home/boss/Documents/GitHub/penduses/web"
        );
        assert!(indexed_project(&store, "app")
            .unwrap_err()
            .contains("More than one"));
        assert!(indexed_project(&store, "remote://env/home/boss/other").is_err());
        assert!(indexed_project(&store, "nothing")
            .unwrap_err()
            .contains("no semantic index"));
    }

    #[test]
    fn an_irgat_reaches_only_its_own_indexed_projects() {
        let store = Store::open_in_memory().unwrap();
        for scope in ["/Users/me/code/app", "/Users/me/code/secret-client"] {
            store.set_scope_state(CODE, scope, true, None).unwrap();
        }
        let scope = crate::irgat_scope::SessionIrgatScope {
            irgat_id: "a".into(),
            projects: vec!["/Users/me/code/app".into()],
            ..Default::default()
        };
        let allowed = |key: &str| project_allowed(&scope, key);
        let allowed = Some(&allowed as &dyn Fn(&str) -> bool);
        assert_eq!(
            indexed_project_in(&store, "app", allowed).unwrap(),
            "/Users/me/code/app"
        );
        let refused = indexed_project_in(&store, "secret-client", allowed).unwrap_err();
        assert_eq!(refused, crate::irgat_scope::NO_PROJECT_ACCESS);
        assert!(!refused.contains("secret-client"));
        let refused = indexed_project_in(&store, "nothing", allowed).unwrap_err();
        assert!(!refused.contains("secret-client"));
    }
}
