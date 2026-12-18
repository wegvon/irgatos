//! Each Irgat keeps its files in the app's data folder, never in a repo: it
//! works in repos with full file access, so a soul kept there could be
//! rewritten outside the app's controlled CLI or by a pull request.
//!
//! ```text
//! <app data>/irgats/
//! ├── index.json            from when each project had its own Irgat:
//! │                         folder id → the project keys it answered for
//! └── <irgat id>/
//!     ├── SOUL.md           who it is; edited by the user or at their request
//!     ├── MEMORY.md         what it has learned; loads into every turn
//!     ├── STATE.md          live inventory and status it keeps current
//!     ├── PLAYBOOK.md       standard procedures; changed at the user's request
//!     ├── PERSONNEL.md      what Team Portal staff may ask; only the user edits it
//!     ├── habits.json       what it does on its own, on a schedule
//!     ├── tasks.json        open work and timed follow-ups it must not forget
//!     └── memory/           topic notes read on demand, and archive.md
//! ```
//!
//! A Irgat is not tied to a project, so its folder is named by its own id. One
//! that was a project's Irgat passes that project along until its old folder
//! has moved under its id.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};

use crate::state_file;

const IRGATS_DIR: &str = "irgats";
/// Where Irgats lived before they had their name; moved on first use.
const LEGACY_DIR: &str = "agents";
const INDEX_FILE: &str = "index.json";
const SOUL_FILE: &str = "SOUL.md";
const MEMORY_FILE: &str = "MEMORY.md";
const STATE_FILE: &str = "STATE.md";
const PLAYBOOK_FILE: &str = "PLAYBOOK.md";
/// Staff rules for the Team Portal. Only the desktop editor writes it: the
/// agent CLI has no action for it.
const PERSONNEL_FILE: &str = "PERSONNEL.md";
const PERSONNEL_MAX: usize = 24 * 1024;
const MEMORY_DIR: &str = "memory";
const HABITS_FILE: &str = "habits.json";
const TASKS_FILE: &str = "tasks.json";
/// The Irgat's own empty working folder, so its chats never run in `$HOME`.
const WORKSPACE_DIR: &str = "workspace";
/// The app keeps the ledger far smaller (it prunes closed tasks past this
/// many); the backend only refuses a write that would grow past it.
const TASKS_MAX: usize = 100;
const TASKS_FILE_MAX: usize = 128 * 1024;
/// Larger than anything that would load: the soul and memory both have far
/// smaller prompt budgets, this only stops a runaway write.
const FILE_MAX: usize = 256 * 1024;
pub const CONFLICT: &str = "conflict";

/// Serializes index updates, so two Irgats opening at once cannot both read
/// the old index and drop each other's entry.
static INDEX_LOCK: Mutex<()> = Mutex::new(());

/// All windows share this store. Keep initialization and hash-checked writes
/// serialized so only one caller can save over a version of a file.
static FILES_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Default, Serialize, Deserialize)]
struct AgentIndex {
    #[serde(default)]
    agents: Vec<AgentEntry>,
}

#[derive(Debug, Serialize, Deserialize)]
struct AgentEntry {
    id: String,
    /// Project keys (normalized paths) its project's Irgat answered for.
    projects: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentFile {
    /// Absent when the file does not exist yet.
    pub text: Option<String>,
    /// Hash of the text, or of "" for a missing file.
    pub hash: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentFiles {
    pub id: String,
    pub dir: String,
    /// Absent until the app seeds it; the seed needs the user's old settings.
    pub soul: Option<String>,
    pub soul_hash: String,
    pub memory: String,
    pub memory_hash: String,
    pub memory_path: String,
    /// STATE.md, "" until it is first written.
    pub state: String,
    pub state_hash: String,
    /// PLAYBOOK.md, "" until it is first written.
    pub playbook: String,
    pub playbook_hash: String,
    /// PERSONNEL.md, "" until it is first written.
    pub personnel: String,
    pub personnel_hash: String,
    /// tasks.json, "" until it is first written.
    pub tasks: String,
    pub tasks_hash: String,
    /// Topic notes under memory/, by name without `.md`; not the archive.
    pub topics: Vec<String>,
}

/// The files the app reads and writes for an agent, relative to its folder:
/// SOUL.md, MEMORY.md, STATE.md, PLAYBOOK.md, habits.json, tasks.json, or one
/// `memory/<name>.md`. Nothing nested, nothing
/// hidden, so a path from the agent's CLI can never leave the folder.
fn resolve_file(dir: &Path, relative: &str) -> Result<PathBuf, String> {
    if [
        SOUL_FILE,
        MEMORY_FILE,
        STATE_FILE,
        PLAYBOOK_FILE,
        PERSONNEL_FILE,
        HABITS_FILE,
        TASKS_FILE,
    ]
    .contains(&relative)
    {
        return Ok(dir.join(relative));
    }
    let name = relative
        .strip_prefix("memory/")
        .and_then(|rest| rest.strip_suffix(".md"))
        .ok_or_else(|| format!("Not an agent file: {relative}"))?;
    let valid = !name.is_empty()
        && name.len() <= 80
        && !name.starts_with('.')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '.' | '-' | '_'));
    if !valid {
        return Err(format!("Not an agent file: {relative}"));
    }
    Ok(dir.join(MEMORY_DIR).join(format!("{name}.md")))
}

fn topics(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir.join(MEMORY_DIR))
        .map(|entries| {
            entries
                .flatten()
                .filter(|entry| entry.path().is_file())
                .filter_map(|entry| {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    let topic = name.strip_suffix(".md")?.to_string();
                    (topic != "archive" && !topic.starts_with('.')).then_some(topic)
                })
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    names
}

fn irgats_root(app: &AppHandle) -> Result<PathBuf, String> {
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let root = data.join(IRGATS_DIR);
    let legacy = data.join(LEGACY_DIR);
    if !root.exists() && legacy.join(INDEX_FILE).is_file() {
        let _ = std::fs::rename(&legacy, &root);
    }
    Ok(root)
}

pub fn content_hash(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Write beside the target and rename over it, so a crash mid-write leaves
/// the old file whole. Owner-only, since memory can hold personal details.
fn write_atomic(path: &Path, text: &str) -> Result<(), String> {
    // Older versions wrote through a fixed temporary name a crash could leave behind.
    let _ = std::fs::remove_file(path.with_extension("md.tmp"));
    state_file::write_atomic(path, text.as_bytes())
}

fn read_optional(path: &Path) -> Result<Option<String>, String> {
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

/// A malformed index is kept aside and its last good copy used, so a broken
/// file never silently drops the projects Irgats answered for.
fn read_index(root: &Path) -> AgentIndex {
    state_file::read_json_or_recover(&root.join(INDEX_FILE))
        .ok()
        .and_then(|(index, _)| index)
        .unwrap_or_default()
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

/// The Irgat's folder, created with an empty memory on first use. A Irgat that
/// was a project's own takes over that project's folder the first time.
fn agent_dir(root: &Path, irgat: &str, legacy_project: Option<&str>) -> Result<PathBuf, String> {
    if !valid_id(irgat) {
        return Err("Not a Irgat id".into());
    }
    std::fs::create_dir_all(root).map_err(|e| format!("{}: {e}", root.display()))?;
    let dir = root.join(irgat);
    if let Some(project) = legacy_project.filter(|project| !project.trim().is_empty()) {
        adopt_legacy_folder(root, &dir, project)?;
    }
    std::fs::create_dir_all(dir.join(MEMORY_DIR)).map_err(|e| format!("{}: {e}", dir.display()))?;
    let memory = dir.join(MEMORY_FILE);
    if !memory.exists() {
        write_atomic(&memory, "")?;
    }
    Ok(dir)
}

fn workspace_dir(root: &Path, irgat: &str) -> Result<PathBuf, String> {
    if !valid_id(irgat) {
        return Err("Not a Irgat id".into());
    }
    let dir = root.join(irgat).join(WORKSPACE_DIR);
    std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    Ok(dir)
}

/// Moves the folder the project's Irgat had to `dir`, once, and drops it from
/// the index so no other Irgat can take it too.
fn adopt_legacy_folder(root: &Path, dir: &Path, project: &str) -> Result<(), String> {
    let _guard = INDEX_LOCK.lock().map_err(|e| e.to_string())?;
    let mut index = read_index(root);
    let Some(position) = index
        .agents
        .iter()
        .position(|entry| valid_id(&entry.id) && entry.projects.iter().any(|key| key == project))
    else {
        return Ok(());
    };
    let entry = index.agents.remove(position);
    let legacy = root.join(&entry.id);
    if !dir.exists() && legacy.is_dir() && legacy != dir {
        std::fs::rename(&legacy, dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    }
    state_file::write_json_atomic(&root.join(INDEX_FILE), &index, true)
}

fn load(root: &Path, irgat: &str, legacy_project: Option<&str>) -> Result<AgentFiles, String> {
    let _guard = FILES_LOCK.lock().map_err(|e| e.to_string())?;
    let dir = agent_dir(root, irgat, legacy_project)?;
    let soul = read_optional(&dir.join(SOUL_FILE))?;
    let memory_path = dir.join(MEMORY_FILE);
    let memory = read_optional(&memory_path)?.unwrap_or_default();
    let state = read_optional(&dir.join(STATE_FILE))?.unwrap_or_default();
    let playbook = read_optional(&dir.join(PLAYBOOK_FILE))?.unwrap_or_default();
    let personnel = read_optional(&dir.join(PERSONNEL_FILE))?.unwrap_or_default();
    let tasks = read_optional(&dir.join(TASKS_FILE))?.unwrap_or_default();
    Ok(AgentFiles {
        id: irgat.to_string(),
        soul_hash: content_hash(soul.as_deref().unwrap_or("")),
        soul,
        memory_hash: content_hash(&memory),
        memory,
        memory_path: memory_path.to_string_lossy().into_owned(),
        state_hash: content_hash(&state),
        state,
        playbook_hash: content_hash(&playbook),
        playbook,
        personnel_hash: content_hash(&personnel),
        personnel,
        tasks_hash: content_hash(&tasks),
        tasks,
        topics: topics(&dir),
        dir: dir.to_string_lossy().into_owned(),
    })
}

fn read(
    root: &Path,
    irgat: &str,
    legacy_project: Option<&str>,
    relative: &str,
) -> Result<AgentFile, String> {
    let _guard = FILES_LOCK.lock().map_err(|e| e.to_string())?;
    let dir = agent_dir(root, irgat, legacy_project)?;
    let text = read_optional(&resolve_file(&dir, relative)?)?;
    Ok(AgentFile {
        hash: content_hash(text.as_deref().unwrap_or("")),
        text,
    })
}

/// Saves only over the text the editor opened, so the user never overwrites
/// what the agent wrote while they were typing. No hash means overwrite.
fn save(
    root: &Path,
    irgat: &str,
    legacy_project: Option<&str>,
    relative: &str,
    text: &str,
    expected_hash: Option<&str>,
) -> Result<String, String> {
    if text.len() > FILE_MAX {
        return Err(format!("{relative} is too large"));
    }
    if relative == TASKS_FILE {
        check_tasks(text)?;
    }
    if relative == PERSONNEL_FILE && text.len() > PERSONNEL_MAX {
        return Err(format!("{PERSONNEL_FILE} can be at most 24 KB"));
    }
    let _guard = FILES_LOCK.lock().map_err(|e| e.to_string())?;
    let dir = agent_dir(root, irgat, legacy_project)?;
    let path = resolve_file(&dir, relative)?;
    if let Some(expected) = expected_hash {
        let current = read_optional(&path)?.unwrap_or_default();
        if content_hash(&current) != expected {
            return Err(CONFLICT.into());
        }
    }
    write_atomic(&path, text)?;
    Ok(content_hash(text))
}

/// tasks.json is a bounded JSON array of task objects; anything else is a
/// bug or a hand edit gone wrong, and is refused before it replaces the ledger.
fn check_tasks(text: &str) -> Result<(), String> {
    if text.len() > TASKS_FILE_MAX {
        return Err(format!("{TASKS_FILE} is too large"));
    }
    if text.trim().is_empty() {
        return Ok(());
    }
    let tasks: Vec<serde_json::Value> =
        serde_json::from_str(text).map_err(|e| format!("{TASKS_FILE} is not a task list: {e}"))?;
    if tasks.len() > TASKS_MAX {
        return Err(format!("{TASKS_FILE} holds at most {TASKS_MAX} tasks"));
    }
    if !tasks.iter().all(serde_json::Value::is_object) {
        return Err(format!("{TASKS_FILE} must hold only task objects"));
    }
    Ok(())
}

#[tauri::command]
pub async fn irgat_load(
    app: AppHandle,
    irgat: String,
    legacy_project: Option<String>,
) -> Result<AgentFiles, String> {
    let root = irgats_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || load(&root, &irgat, legacy_project.as_deref()))
        .await
        .map_err(|e| e.to_string())?
}

/// Creates and returns `<app data>/irgats/<id>/workspace`, the folder every
/// chat and run of the Irgat starts in.
#[tauri::command]
pub async fn irgat_workspace_dir(app: AppHandle, irgat_id: String) -> Result<String, String> {
    let root = irgats_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        workspace_dir(&root, &irgat_id).map(|dir| dir.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn irgat_read(
    app: AppHandle,
    irgat: String,
    legacy_project: Option<String>,
    path: String,
) -> Result<AgentFile, String> {
    let root = irgats_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        read(&root, &irgat, legacy_project.as_deref(), &path)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn irgat_save(
    app: AppHandle,
    irgat: String,
    legacy_project: Option<String>,
    path: String,
    text: String,
    expected_hash: Option<String>,
) -> Result<String, String> {
    let root = irgats_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        save(
            &root,
            &irgat,
            legacy_project.as_deref(),
            &path,
            &text,
            expected_hash.as_deref(),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Every Irgat's task ledger, for the Apple Reminders sync: `(id, tasks)`.
/// A missing or unreadable ledger is an empty one.
pub(crate) fn task_ledgers(
    app: &AppHandle,
) -> Result<Vec<(String, Vec<serde_json::Value>)>, String> {
    ledgers_in(&irgats_root(app)?)
}

fn ledgers_in(root: &Path) -> Result<Vec<(String, Vec<serde_json::Value>)>, String> {
    let _guard = FILES_LOCK.lock().map_err(|e| e.to_string())?;
    let Ok(entries) = std::fs::read_dir(root) else {
        return Ok(Vec::new());
    };
    let mut ledgers = Vec::new();
    for entry in entries.flatten() {
        let id = entry.file_name().to_string_lossy().into_owned();
        if !valid_id(&id) || !entry.path().is_dir() {
            continue;
        }
        let tasks = read_optional(&entry.path().join(TASKS_FILE))?
            .and_then(|text| serde_json::from_str::<Vec<serde_json::Value>>(&text).ok())
            .unwrap_or_default();
        ledgers.push((id, tasks));
    }
    ledgers.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(ledgers)
}

/// Changes one Irgat's tasks.json over the version it read, retrying when
/// the page or a wake-up saved in between, like the app's own writes.
pub(crate) fn edit_tasks(
    app: &AppHandle,
    irgat: &str,
    change: impl Fn(&mut Vec<serde_json::Value>) -> Result<(), String>,
) -> Result<(), String> {
    edit_tasks_in(&irgats_root(app)?, irgat, change)
}

fn edit_tasks_in(
    root: &Path,
    irgat: &str,
    change: impl Fn(&mut Vec<serde_json::Value>) -> Result<(), String>,
) -> Result<(), String> {
    for attempt in 0.. {
        let file = read(root, irgat, None, TASKS_FILE)?;
        let mut tasks: Vec<serde_json::Value> = match file.text.as_deref().map(str::trim) {
            None | Some("") => Vec::new(),
            Some(text) => serde_json::from_str(text)
                .map_err(|e| format!("{TASKS_FILE} is not a task list: {e}"))?,
        };
        change(&mut tasks)?;
        let text = serde_json::to_string_pretty(&tasks).map_err(|e| e.to_string())?;
        match save(root, irgat, None, TASKS_FILE, &text, Some(&file.hash)) {
            Err(error) if error == CONFLICT && attempt < 2 => continue,
            other => return other.map(|_| ()),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_reminders_sync_reads_and_edits_task_ledgers() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        edit_tasks_in(root, "asistan", |tasks| {
            tasks.push(serde_json::json!({"id":"t1","title":"Call Ada","status":"active"}));
            Ok(())
        })
        .unwrap();
        save(root, "ops", None, TASKS_FILE, "", None).unwrap();
        let ledgers = ledgers_in(root).unwrap();
        assert_eq!(ledgers.len(), 2);
        assert_eq!(ledgers[0].0, "asistan");
        assert_eq!(ledgers[0].1[0]["title"], "Call Ada");
        assert!(ledgers[1].1.is_empty());
        // A malformed ledger is refused rather than overwritten.
        std::fs::write(root.join("asistan").join(TASKS_FILE), "{oops").unwrap();
        assert!(edit_tasks_in(root, "asistan", |_| Ok(())).is_err());
        assert!(ledgers_in(root).unwrap()[0].1.is_empty());
    }

    fn temp_root() -> PathBuf {
        let root = std::env::temp_dir().join(format!("irgat-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn creates_one_folder_per_irgat_with_empty_memory() {
        let root = temp_root();
        let first = load(&root, "irgat-a", None).unwrap();
        let again = load(&root, "irgat-a", None).unwrap();
        let other = load(&root, "irgat-b", None).unwrap();
        assert_eq!(first.id, "irgat-a");
        assert_eq!(first.dir, again.dir);
        assert_ne!(first.dir, other.dir);
        assert_eq!(first.soul, None);
        assert_eq!(first.memory, "");
        assert!(Path::new(&first.dir).join("memory").is_dir());
        assert!(load(&root, "../x", None).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn each_irgat_gets_its_own_empty_workspace() {
        let root = temp_root();
        let a = workspace_dir(&root, "irgat-a").unwrap();
        let b = workspace_dir(&root, "irgat-b").unwrap();
        assert_ne!(a, b);
        assert!(a.is_dir());
        assert_eq!(a, root.join("irgat-a").join("workspace"));
        assert_eq!(workspace_dir(&root, "irgat-a").unwrap(), a);
        assert!(workspace_dir(&root, "../x").is_err());
        assert!(workspace_dir(&root, "").is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn takes_over_the_folder_its_project_had_once() {
        let root = temp_root();
        let old = root.join("old-id");
        std::fs::create_dir_all(old.join("memory")).unwrap();
        std::fs::write(old.join(MEMORY_FILE), "- kept").unwrap();
        std::fs::write(
            root.join(INDEX_FILE),
            r#"{"agents":[{"id":"old-id","projects":["/code/app"]}]}"#,
        )
        .unwrap();
        let adopted = load(&root, "irgat-a", Some("/code/app")).unwrap();
        assert_eq!(adopted.memory, "- kept");
        assert!(!old.exists());
        // Another Irgat naming the same project starts fresh.
        let other = load(&root, "irgat-b", Some("/code/app")).unwrap();
        assert_eq!(other.memory, "");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_corrupt_index_falls_back_to_its_last_good_copy() {
        let root = temp_root();
        let old = root.join("old-id");
        std::fs::create_dir_all(old.join("memory")).unwrap();
        std::fs::write(old.join(MEMORY_FILE), "- kept").unwrap();
        let good = r#"{"agents":[{"id":"old-id","projects":["/code/app"]}]}"#;
        std::fs::write(state_file::backup_path(&root.join(INDEX_FILE)), good).unwrap();
        std::fs::write(root.join(INDEX_FILE), r#"{"agents":[{"id":"old"#).unwrap();

        let adopted = load(&root, "irgat-a", Some("/code/app")).unwrap();
        assert_eq!(adopted.memory, "- kept");
        assert_eq!(state_file::corrupt_copies(&root.join(INDEX_FILE)).len(), 1);
        let index: AgentIndex =
            serde_json::from_str(&std::fs::read_to_string(root.join(INDEX_FILE)).unwrap()).unwrap();
        assert!(index.agents.is_empty());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn refuses_to_overwrite_a_changed_file() {
        let root = temp_root();
        let files = load(&root, "m", None).unwrap();
        let hash = save(
            &root,
            "m",
            None,
            MEMORY_FILE,
            "- a",
            Some(&files.memory_hash),
        )
        .unwrap();
        assert_eq!(
            save(
                &root,
                "m",
                None,
                MEMORY_FILE,
                "- b",
                Some(&files.memory_hash)
            ),
            Err(CONFLICT.into())
        );
        save(&root, "m", None, MEMORY_FILE, "- c", Some(&hash)).unwrap();
        save(&root, "m", None, SOUL_FILE, "soul", None).unwrap();
        let loaded = load(&root, "m", None).unwrap();
        assert_eq!(loaded.memory, "- c");
        assert_eq!(loaded.soul.as_deref(), Some("soul"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn writes_private_files_even_with_a_leftover_public_temp_file() {
        use std::os::unix::fs::PermissionsExt;

        let root = temp_root();
        let path = root.join(MEMORY_FILE);
        write_atomic(&path, "private memory").unwrap();
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );

        let temp = path.with_extension("md.tmp");
        std::fs::write(&temp, "leftover").unwrap();
        std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o644)).unwrap();
        write_atomic(&path, "new private memory").unwrap();
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "new private memory"
        );
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(!temp.exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn concurrent_habit_claims_only_save_over_a_version_once() {
        use std::sync::{Arc, Barrier};

        let root = temp_root();
        let hash = save(&root, "m", None, HABITS_FILE, "[]", None).unwrap();
        let barrier = Arc::new(Barrier::new(8));
        let claims: Vec<_> = (0..8)
            .map(|index| {
                let root = root.clone();
                let hash = hash.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    let text = format!("[{{\"claimedBy\":{index}}}]");
                    barrier.wait();
                    let result = save(&root, "m", None, HABITS_FILE, &text, Some(&hash));
                    (text, result)
                })
            })
            .collect();
        let results: Vec<_> = claims
            .into_iter()
            .map(|claim| claim.join().unwrap())
            .collect();
        let winners: Vec<_> = results
            .iter()
            .filter(|(_, result)| result.is_ok())
            .collect();
        assert_eq!(winners.len(), 1);
        for (_, result) in results.iter().filter(|(_, result)| result.is_err()) {
            assert_eq!(result.as_ref().unwrap_err(), CONFLICT);
        }
        let saved = read(&root, "m", None, HABITS_FILE).unwrap();
        assert_eq!(saved.text.as_ref(), Some(&winners[0].0));
        assert_eq!(saved.hash, content_hash(&winners[0].0));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn state_and_playbook_load_empty_until_written_and_save_over_their_hash() {
        let root = temp_root();
        let fresh = load(&root, "s", None).unwrap();
        assert_eq!(fresh.state, "");
        assert_eq!(fresh.playbook, "");
        assert_eq!(fresh.state_hash, content_hash(""));
        assert_eq!(fresh.playbook_hash, content_hash(""));
        assert!(!Path::new(&fresh.dir).join(STATE_FILE).exists());
        for (file, missing_hash) in [
            (STATE_FILE, fresh.state_hash.clone()),
            (PLAYBOOK_FILE, fresh.playbook_hash.clone()),
        ] {
            let missing = read(&root, "s", None, file).unwrap();
            assert_eq!(missing.text, None);
            assert_eq!(missing.hash, missing_hash);
            let hash = save(
                &root,
                "s",
                None,
                file,
                "## Servers\n- web-1",
                Some(&missing_hash),
            )
            .unwrap();
            assert_eq!(
                save(&root, "s", None, file, "stale", Some(&missing_hash)),
                Err(CONFLICT.into())
            );
            let saved = read(&root, "s", None, file).unwrap();
            assert_eq!(saved.text.as_deref(), Some("## Servers\n- web-1"));
            assert_eq!(saved.hash, hash);
        }
        let loaded = load(&root, "s", None).unwrap();
        assert_eq!(loaded.state, "## Servers\n- web-1");
        assert_eq!(loaded.playbook_hash, content_hash("## Servers\n- web-1"));
        assert!(loaded.topics.is_empty());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn personnel_round_trips_and_is_capped_at_24_kb() {
        let root = temp_root();
        let fresh = load(&root, "p", None).unwrap();
        assert_eq!(fresh.personnel, "");
        assert_eq!(fresh.personnel_hash, content_hash(""));
        let text = "## Staff may\n- check order status";
        let hash = save(
            &root,
            "p",
            None,
            PERSONNEL_FILE,
            text,
            Some(&fresh.personnel_hash),
        )
        .unwrap();
        assert_eq!(
            read(&root, "p", None, PERSONNEL_FILE)
                .unwrap()
                .text
                .as_deref(),
            Some(text)
        );
        let loaded = load(&root, "p", None).unwrap();
        assert_eq!(
            (loaded.personnel.as_str(), loaded.personnel_hash.as_str()),
            (text, hash.as_str())
        );
        let full = "x".repeat(PERSONNEL_MAX);
        assert!(save(&root, "p", None, PERSONNEL_FILE, &full, None).is_ok());
        let over = "x".repeat(PERSONNEL_MAX + 1);
        assert!(save(&root, "p", None, PERSONNEL_FILE, &over, None).is_err());
        assert_eq!(
            read(&root, "p", None, PERSONNEL_FILE).unwrap().text,
            Some(full)
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn tasks_load_empty_until_written_and_save_over_their_hash() {
        let root = temp_root();
        let fresh = load(&root, "t", None).unwrap();
        assert_eq!(fresh.tasks, "");
        assert_eq!(fresh.tasks_hash, content_hash(""));
        let ledger = r#"[{"id":"a","title":"Check SSL","status":"waiting_time"}]"#;
        let hash = save(
            &root,
            "t",
            None,
            TASKS_FILE,
            ledger,
            Some(&fresh.tasks_hash),
        )
        .unwrap();
        assert_eq!(
            save(&root, "t", None, TASKS_FILE, "[]", Some(&fresh.tasks_hash)),
            Err(CONFLICT.into())
        );
        let loaded = load(&root, "t", None).unwrap();
        assert_eq!(loaded.tasks, ledger);
        assert_eq!(loaded.tasks_hash, hash);
        assert_eq!(read(&root, "t", None, TASKS_FILE).unwrap().hash, hash);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn refuses_a_tasks_file_that_is_not_a_bounded_task_list() {
        let root = temp_root();
        for text in ["{}", "[1]", "not json", r#"[{"id":"a"}"#] {
            assert!(
                save(&root, "t", None, TASKS_FILE, text, None).is_err(),
                "{text}"
            );
        }
        let many = format!("[{}]", vec![r#"{"id":"x"}"#; TASKS_MAX + 1].join(","));
        assert!(save(&root, "t", None, TASKS_FILE, &many, None).is_err());
        let full = format!("[{}]", vec![r#"{"id":"x"}"#; TASKS_MAX].join(","));
        save(&root, "t", None, TASKS_FILE, &full, None).unwrap();
        save(&root, "t", None, TASKS_FILE, "", None).unwrap();
        assert!(read(&root, "t", None, TASKS_FILE).unwrap().text.is_some());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reads_and_writes_topics_inside_the_folder_only() {
        let root = temp_root();
        save(&root, "m", None, "memory/releases.md", "# Releases", None).unwrap();
        save(&root, "m", None, "memory/archive.md", "- old", None).unwrap();
        let loaded = load(&root, "m", None).unwrap();
        assert_eq!(loaded.topics, vec!["releases".to_string()]);
        let topic = read(&root, "m", None, "memory/releases.md").unwrap();
        assert_eq!(topic.text.as_deref(), Some("# Releases"));
        assert_eq!(read(&root, "m", None, "memory/none.md").unwrap().text, None);
        save(&root, "m", None, "habits.json", "[]", None).unwrap();
        save(&root, "m", None, "tasks.json", "[]", None).unwrap();
        for path in [
            "../x.md",
            "memory/../SOUL.md",
            "memory/a/b.md",
            "memory/.hidden.md",
            "notes.md",
            "state.md",
            "memory/STATE.md/../x.md",
            "memory/tasks.json",
            "TASKS.json",
        ] {
            assert!(save(&root, "m", None, path, "x", None).is_err(), "{path}");
        }
        std::fs::remove_dir_all(root).unwrap();
    }
}
