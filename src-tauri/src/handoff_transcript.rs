//! Full transcripts of a chat handed to another agent or account.
//!
//! The recap a new agent gets is short, so the whole earlier conversation is
//! also written to a Markdown file it can read when it needs detail. The files
//! live in the system temp folder (never in a project), are scrubbed of
//! secrets the same way agent-bound output is, and are owner-only. There is
//! at most one per chat; the folder is swept when the app starts and quits,
//! and files older than a day are dropped whenever a new one is written.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde_json::Value;
use tauri::AppHandle;

const DIR_NAME: &str = "irgatos-handoff";
const MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);
const MAX_BYTES: usize = 4 * 1024 * 1024;

pub fn dir() -> PathBuf {
    std::env::temp_dir().join(DIR_NAME)
}

/// One file per chat, so a second handoff replaces the first.
fn file_name(session_id: &str) -> String {
    let safe: String = session_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(80)
        .collect();
    format!(
        "handoff-{}.md",
        if safe.is_empty() { "chat" } else { &safe }
    )
}

fn write_in(dir: &Path, session_id: &str, content: &str) -> Result<PathBuf, String> {
    if content.len() > MAX_BYTES {
        return Err("Transcript is too large.".into());
    }
    create_private_dir(dir)?;
    sweep_older_than(dir, MAX_AGE);
    let path = dir.join(file_name(session_id));
    let partial = dir.join(format!(".{}.partial", file_name(session_id)));
    let _ = std::fs::remove_file(&partial);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .open(&partial)
        .and_then(|mut file| file.write_all(content.as_bytes()))
        .map_err(|e| format!("{}: {e}", partial.display()))?;
    std::fs::rename(&partial, &path).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(path)
}

fn create_private_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

fn sweep_older_than(dir: &Path, age: Duration) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let old = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|elapsed| elapsed >= age);
        if old {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Startup and quit: nothing from an earlier run is still needed.
pub fn clear() {
    let _ = std::fs::remove_dir_all(dir());
}

/// Writes the transcript, scrubbed like any output going back to an agent:
/// values saved in the vault and well-known secret formats.
#[tauri::command]
pub async fn write_handoff_transcript(
    app: AppHandle,
    session_id: String,
    content: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut value = Value::String(content);
        crate::secrets::scrub_for_model(&app, &mut value);
        let clean = value.as_str().unwrap_or_default();
        write_in(&dir(), &session_id, clean).map(|path| path.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch() -> PathBuf {
        std::env::temp_dir().join(format!("irgat-handoff-test-{}", uuid::Uuid::new_v4()))
    }

    #[test]
    fn one_private_file_per_chat_that_a_second_handoff_replaces() {
        let dir = scratch();
        let first = write_in(&dir, "abc-1", "first").unwrap();
        let second = write_in(&dir, "abc-1", "second").unwrap();
        assert_eq!(first, second);
        assert_eq!(std::fs::read_to_string(&second).unwrap(), "second");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&second).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn session_ids_cannot_leave_the_folder() {
        let dir = scratch();
        let path = write_in(&dir, "../../etc/passwd", "x").unwrap();
        assert_eq!(path.parent().unwrap(), dir);
        assert_eq!(path.file_name().unwrap(), "handoff-etcpasswd.md");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sweeps_old_files() {
        let dir = scratch();
        let path = write_in(&dir, "s", "x").unwrap();
        sweep_older_than(&dir, Duration::from_secs(3600));
        assert!(path.exists());
        sweep_older_than(&dir, Duration::ZERO);
        assert!(!path.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
