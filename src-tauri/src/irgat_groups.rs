//! Durable storage for Irgat group chats, under `<app_data_dir>/irgat-groups/`.
//!
//! `groups.json` holds the list of rooms and `transcripts/<groupId>.json` the
//! messages of each room. Both are opaque JSON the page owns; this side only
//! bounds their size and writes them atomically.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

const DIR: &str = "irgat-groups";
const GROUPS_FILE: &str = "groups.json";
const TRANSCRIPTS_DIR: &str = "transcripts";
const CHANGED_EVENT: &str = "irgat-groups:changed";
const MAX_GROUPS: usize = 500;
const MAX_GROUPS_BYTES: usize = 2 * 1024 * 1024;
const MAX_MESSAGES: usize = 500;
const MAX_TRANSCRIPT_BYTES: usize = 16 * 1024 * 1024;
const MAX_TEXT_CHARS: usize = 40_000;
const MAX_GROUP_ID_LEN: usize = 128;

/// Rooms deleted in this run. Held across a transcript write and a delete,
/// so a save that lands after its room was deleted cannot bring the file back.
static DELETED: Mutex<Option<HashSet<String>>> = Mutex::new(None);

fn groups_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join(DIR))
        .map_err(|e| e.to_string())
}

/// `^[A-Za-z0-9-]{1,128}$`: nothing that can climb out of the folder.
fn valid_group_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_GROUP_ID_LEN
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn check_group_id(id: &str) -> Result<(), String> {
    if valid_group_id(id) {
        Ok(())
    } else {
        Err("Invalid group id.".into())
    }
}

fn transcript_path(dir: &Path, group_id: &str) -> PathBuf {
    dir.join(TRANSCRIPTS_DIR).join(format!("{group_id}.json"))
}

/// `None` when the file does not exist yet.
fn read_json(path: &Path) -> Result<Option<Value>, String> {
    let raw = match std::fs::read(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("{}: {error}", path.display())),
    };
    serde_json::from_slice(&raw)
        .map(Some)
        .map_err(|error| format!("{}: {error}", path.display()))
}

/// `text` cut to `MAX_TEXT_CHARS - 1` characters plus an ellipsis when longer.
fn truncate_text(text: &str) -> Option<String> {
    text.char_indices().nth(MAX_TEXT_CHARS)?;
    let (cut, _) = text.char_indices().nth(MAX_TEXT_CHARS - 1)?;
    Some(format!("{}…", &text[..cut]))
}

/// Keeps the newest `MAX_MESSAGES` messages (the end of the array) and
/// shortens any over-long `text` field.
fn bound_messages(messages: Value) -> Result<Vec<Value>, String> {
    let Value::Array(mut messages) = messages else {
        return Err("Messages must be an array.".into());
    };
    if messages.len() > MAX_MESSAGES {
        messages.drain(..messages.len() - MAX_MESSAGES);
    }
    for message in &mut messages {
        if let Some(text) = message.get_mut("text") {
            if let Some(short) = text.as_str().and_then(truncate_text) {
                *text = Value::String(short);
            }
        }
    }
    Ok(messages)
}

fn load_groups(dir: &Path) -> Result<Option<Value>, String> {
    read_json(&dir.join(GROUPS_FILE))
}

fn save_groups(dir: &Path, groups: &Value) -> Result<(), String> {
    let Some(list) = groups.as_array() else {
        return Err("Groups must be an array.".into());
    };
    if list.len() > MAX_GROUPS {
        return Err(format!("At most {MAX_GROUPS} groups can be saved."));
    }
    let bytes = serde_json::to_vec(groups).map_err(|e| e.to_string())?;
    if bytes.len() > MAX_GROUPS_BYTES {
        return Err("The group list is too large to save.".into());
    }
    crate::state_file::write_atomic(&dir.join(GROUPS_FILE), &bytes)
}

fn load_transcript(dir: &Path, group_id: &str) -> Result<Option<Value>, String> {
    check_group_id(group_id)?;
    read_json(&transcript_path(dir, group_id))
}

/// `Ok(false)` when the room was deleted in this run and nothing was written.
fn save_transcript(dir: &Path, group_id: &str, messages: Value) -> Result<bool, String> {
    check_group_id(group_id)?;
    let messages = bound_messages(messages)?;
    let bytes = serde_json::to_vec(&messages).map_err(|e| e.to_string())?;
    if bytes.len() > MAX_TRANSCRIPT_BYTES {
        return Err("The transcript is too large to save.".into());
    }
    let deleted = DELETED.lock().map_err(|e| e.to_string())?;
    if deleted.as_ref().is_some_and(|set| set.contains(group_id)) {
        return Ok(false);
    }
    crate::state_file::write_atomic(&transcript_path(dir, group_id), &bytes)?;
    Ok(true)
}

fn delete_transcript(dir: &Path, group_id: &str) -> Result<(), String> {
    check_group_id(group_id)?;
    let mut deleted = DELETED.lock().map_err(|e| e.to_string())?;
    deleted
        .get_or_insert_with(HashSet::new)
        .insert(group_id.to_string());
    let path = transcript_path(dir, group_id);
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("{}: {error}", path.display())),
    }
}

async fn blocking<T: Send + 'static>(
    app: &AppHandle,
    work: impl FnOnce(&Path) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let dir = groups_dir(app)?;
    tauri::async_runtime::spawn_blocking(move || work(&dir))
        .await
        .map_err(|e| e.to_string())?
}

/// The saved rooms, or `None` before the first save.
#[tauri::command]
pub async fn irgat_groups_load(app: AppHandle) -> Result<Option<Value>, String> {
    blocking(&app, load_groups).await
}

#[tauri::command]
pub async fn irgat_groups_save(app: AppHandle, groups: Value) -> Result<(), String> {
    blocking(&app, move |dir| save_groups(dir, &groups)).await?;
    let _ = app.emit(CHANGED_EVENT, json!({ "kind": "groups" }));
    Ok(())
}

/// One room's messages, or `None` before the first save.
#[tauri::command]
pub async fn irgat_group_transcript_load(
    app: AppHandle,
    group_id: String,
) -> Result<Option<Value>, String> {
    blocking(&app, move |dir| load_transcript(dir, &group_id)).await
}

/// A save for a room deleted in this run is dropped quietly.
#[tauri::command]
pub async fn irgat_group_transcript_save(
    app: AppHandle,
    group_id: String,
    messages: Value,
) -> Result<(), String> {
    let id = group_id.clone();
    let written = blocking(&app, move |dir| save_transcript(dir, &id, messages)).await?;
    if written {
        let _ = app.emit(
            CHANGED_EVENT,
            json!({ "kind": "transcript", "groupId": group_id }),
        );
    }
    Ok(())
}

/// Removes a room's transcript. The page saves the room list itself.
#[tauri::command]
pub async fn irgat_group_delete(app: AppHandle, group_id: String) -> Result<(), String> {
    let id = group_id.clone();
    blocking(&app, move |dir| delete_transcript(dir, &id)).await?;
    let _ = app.emit(
        CHANGED_EVENT,
        json!({ "kind": "deleted", "groupId": group_id }),
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn group_ids_that_could_leave_the_folder_are_refused() {
        for bad in ["../x", "", "a/b", "a.b", "a b", "..", "x\\y", "é"] {
            assert!(!valid_group_id(bad), "{bad:?}");
        }
        assert!(!valid_group_id(&"a".repeat(129)));
        assert!(valid_group_id(&"a".repeat(128)));
        assert!(valid_group_id("Room-1-abc"));
        let dir = tempfile::tempdir().unwrap();
        assert!(load_transcript(dir.path(), "../x").is_err());
        assert!(save_transcript(dir.path(), "../x", json!([])).is_err());
        assert!(delete_transcript(dir.path(), "../x").is_err());
    }

    #[test]
    fn bounding_keeps_the_newest_messages() {
        let messages: Vec<Value> = (0..600).map(|i| json!({ "id": i })).collect();
        let kept = bound_messages(Value::Array(messages)).unwrap();
        assert_eq!(kept.len(), MAX_MESSAGES);
        assert_eq!(kept[0]["id"], 100);
        assert_eq!(kept[MAX_MESSAGES - 1]["id"], 599);
        assert!(bound_messages(json!({})).is_err());
    }

    #[test]
    fn long_text_is_truncated_on_a_char_boundary() {
        let long = "é".repeat(MAX_TEXT_CHARS + 10);
        let exact = "a".repeat(MAX_TEXT_CHARS);
        let kept = bound_messages(json!([
            { "text": long },
            { "text": exact },
            { "text": 5 },
            "plain",
        ]))
        .unwrap();
        let short = kept[0]["text"].as_str().unwrap();
        assert_eq!(short.chars().count(), MAX_TEXT_CHARS);
        assert!(short.ends_with('…'));
        assert!(short.starts_with('é'));
        assert_eq!(kept[1]["text"].as_str().unwrap().len(), MAX_TEXT_CHARS);
        assert_eq!(kept[2]["text"], 5);
        assert_eq!(kept[3], "plain");
    }

    #[test]
    fn save_and_load_round_trip_and_missing_is_none() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(load_groups(dir.path()).unwrap(), None);
        assert_eq!(load_transcript(dir.path(), "room-rt").unwrap(), None);
        let groups = json!([{ "id": "room-rt", "name": "Team" }]);
        save_groups(dir.path(), &groups).unwrap();
        assert_eq!(load_groups(dir.path()).unwrap(), Some(groups));
        let messages = json!([{ "id": "m1", "text": "hi" }]);
        assert!(save_transcript(dir.path(), "room-rt", messages.clone()).unwrap());
        assert_eq!(
            load_transcript(dir.path(), "room-rt").unwrap(),
            Some(messages)
        );
        assert!(save_groups(dir.path(), &json!({})).is_err());
        let too_many: Vec<Value> = (0..=MAX_GROUPS).map(|i| json!(i)).collect();
        assert!(save_groups(dir.path(), &Value::Array(too_many)).is_err());
    }

    #[test]
    fn a_save_after_delete_does_not_recreate_the_transcript() {
        let dir = tempfile::tempdir().unwrap();
        let id = "room-deleted-race";
        assert!(save_transcript(dir.path(), id, json!([{ "text": "a" }])).unwrap());
        delete_transcript(dir.path(), id).unwrap();
        assert!(!transcript_path(dir.path(), id).exists());
        // Deleting again is fine: a missing file is not an error.
        delete_transcript(dir.path(), id).unwrap();
        assert!(!save_transcript(dir.path(), id, json!([{ "text": "late" }])).unwrap());
        assert_eq!(load_transcript(dir.path(), id).unwrap(), None);
    }
}
