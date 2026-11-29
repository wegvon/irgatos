//! Markdown files handed to Irgatos by the system: Finder "Open With",
//! double-click when Irgatos is the default app, or a path on the command
//! line. They wait in a queue until a workspace window takes them, so a file
//! that arrives before the page has loaded is not lost.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tauri::{AppHandle, Emitter};

use crate::window;

/// Tells a workspace window that files are waiting in the queue.
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub const OPENED_FILES_EVENT: &str = "opened_files";

const EXTENSIONS: [&str; 3] = ["md", "markdown", "mdx"];

static PENDING: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn is_openable(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| EXTENSIONS.iter().any(|e| ext.eq_ignore_ascii_case(e)))
        && path.is_file()
}

fn queue(paths: impl IntoIterator<Item = PathBuf>) -> bool {
    let mut pending = PENDING.lock().unwrap_or_else(|e| e.into_inner());
    let mut added = false;
    for path in paths {
        if !is_openable(&path) {
            continue;
        }
        let path = path.canonicalize().unwrap_or(path);
        let text = path.to_string_lossy().into_owned();
        if !pending.contains(&text) {
            pending.push(text);
            added = true;
        }
    }
    added
}

/// Queues the files, brings a window forward and tells it to take them.
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub fn open(app: &AppHandle, paths: impl IntoIterator<Item = PathBuf>) {
    if !queue(paths) {
        return;
    }
    let _ = window::show_hidden_or_open_new(app);
    // A window opened just now is not listening yet; it takes the queue
    // itself when its page loads.
    if let Some(target) = window::workspace_windows(app).first() {
        let _ = app.emit_to(target.label(), OPENED_FILES_EVENT, ());
    }
}

/// Paths from a launch command line (Windows and Linux file associations).
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub fn from_args(args: impl IntoIterator<Item = String>, cwd: Option<&str>) -> Vec<PathBuf> {
    args.into_iter()
        .skip(1)
        .filter(|arg| !arg.starts_with('-'))
        .map(|arg| {
            let path = PathBuf::from(&arg);
            match cwd {
                Some(cwd) if path.is_relative() => Path::new(cwd).join(path),
                _ => path,
            }
        })
        .collect()
}

/// Queues command-line files at launch; the first window takes them on load.
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub fn queue_launch_args() {
    queue(from_args(std::env::args(), None));
}

#[tauri::command]
pub fn take_opened_files() -> Vec<String> {
    std::mem::take(&mut *PENDING.lock().unwrap_or_else(|e| e.into_inner()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_only_existing_markdown_files() {
        let dir = std::env::temp_dir().join(format!("irgatos-opened-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let md = dir.join("Notes.MD");
        let txt = dir.join("notes.txt");
        std::fs::write(&md, "# hi").unwrap();
        std::fs::write(&txt, "hi").unwrap();
        assert!(is_openable(&md));
        assert!(!is_openable(&txt));
        assert!(!is_openable(&dir.join("missing.md")));
        assert!(!is_openable(&dir));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reads_args_after_the_program() {
        let args = ["irgatos", "--flag", "a.md", "/abs/b.md"].map(String::from);
        assert_eq!(
            from_args(args, Some("/work")),
            vec![PathBuf::from("/work/a.md"), PathBuf::from("/abs/b.md")]
        );
    }
}
