//! Goals, one JSON array shared by every window, kept in `goals.json` in the
//! app's data directory. They used to live in the web view's localStorage,
//! where hundreds of goals with their full prompts filled WebKit's 5 MB quota
//! and made every other setting fail to save.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};

use crate::state_file;

const GOALS_FILE: &str = "goals.json";
/// Far above any real list; guards against reading a runaway file into memory.
const MAX_BYTES: u64 = 32 * 1024 * 1024;
pub const GOALS_CHANGED: &str = "irgat:goals-changed";

/// One writer at a time, so two windows saving at once cannot interleave.
static WRITE: Mutex<()> = Mutex::new(());

fn goals_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join(GOALS_FILE))
}

/// The saved list as JSON text, `None` when it was never written.
fn load(path: &Path) -> Result<Option<String>, String> {
    match std::fs::metadata(path) {
        Ok(meta) if meta.len() > MAX_BYTES => {
            return Err(format!(
                "{}: {} bytes is too large",
                path.display(),
                meta.len()
            ))
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("{}: {error}", path.display())),
    }
    let (value, _) = state_file::read_json_or_recover::<Value>(path)?;
    match value {
        Some(value @ Value::Array(_)) => Ok(Some(value.to_string())),
        Some(_) => Err(format!("{}: not a JSON array", path.display())),
        None => Ok(None),
    }
}

/// Replaces the list in one step, keeping the previous file as `goals.json.bak`.
fn save(path: &Path, json: &str) -> Result<(), String> {
    if json.len() as u64 > MAX_BYTES {
        return Err("Goals list is too large to save".into());
    }
    let value: Value =
        serde_json::from_str(json).map_err(|e| format!("Invalid goals JSON: {e}"))?;
    if !value.is_array() {
        return Err("Goals must be a JSON array".into());
    }
    let _guard = WRITE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    state_file::write_json_atomic(path, &value, false)
}

#[tauri::command(async)]
pub fn goals_load(app: AppHandle) -> Result<Option<String>, String> {
    load(&goals_path(&app)?)
}

/// `origin` comes back in the change event so the writing window can skip it.
#[tauri::command(async)]
pub fn goals_save(app: AppHandle, json: String, origin: Option<String>) -> Result<(), String> {
    save(&goals_path(&app)?, &json)?;
    let _ = app.emit(GOALS_CHANGED, origin);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_file_loads_as_none() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(load(&dir.path().join(GOALS_FILE)).unwrap(), None);
    }

    #[test]
    fn save_then_load_round_trips_and_leaves_no_temporary() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(GOALS_FILE);
        let json = r#"[{"id":"g1","cwd":"/p","request":"ship it"}]"#;
        save(&path, json).unwrap();
        let loaded: Value = serde_json::from_str(&load(&path).unwrap().unwrap()).unwrap();
        assert_eq!(loaded, serde_json::from_str::<Value>(json).unwrap());
        save(&path, "[]").unwrap();
        assert_eq!(load(&path).unwrap().as_deref(), Some("[]"));
        let names: Vec<String> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            names.iter().all(|name| !name.ends_with(".tmp")),
            "{names:?}"
        );
    }

    #[test]
    fn invalid_json_and_non_arrays_are_rejected_without_touching_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(GOALS_FILE);
        save(&path, r#"[{"id":"keep"}]"#).unwrap();
        assert!(save(&path, "[{").is_err());
        assert!(save(&path, r#"{"id":"x"}"#).is_err());
        assert_eq!(load(&path).unwrap().as_deref(), Some(r#"[{"id":"keep"}]"#));
    }

    #[test]
    fn existing_file_survives_a_failed_write() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(GOALS_FILE);
        save(&path, r#"[{"id":"keep"}]"#).unwrap();
        // A directory where the backup must go makes the write fail midway.
        std::fs::create_dir(state_file::backup_path(&path)).unwrap();
        assert!(save(&path, r#"[{"id":"new"}]"#).is_err());
        assert_eq!(load(&path).unwrap().as_deref(), Some(r#"[{"id":"keep"}]"#));
    }

    #[test]
    fn a_corrupt_file_falls_back_to_the_last_good_copy() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(GOALS_FILE);
        save(&path, r#"[{"id":"old"}]"#).unwrap();
        save(&path, r#"[{"id":"new"}]"#).unwrap();
        std::fs::write(&path, "[{garbage").unwrap();
        assert_eq!(load(&path).unwrap().as_deref(), Some(r#"[{"id":"old"}]"#));
    }
}
