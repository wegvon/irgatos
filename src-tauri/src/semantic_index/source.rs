//! Where an indexed folder's files come from: this Mac's disk, or a project
//! on a connected machine read through its host. Paths are relative to the
//! folder and use forward slashes either way.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::SystemTime;

use serde_json::{json, Value};
use tauri::AppHandle;

use super::chunk;
use crate::remote::{open_remote_project, RemoteProject, REMOTE_PREFIX};

pub struct FileData {
    pub bytes: Vec<u8>,
    pub modified: SystemTime,
}

/// A word match: the file (relative to the folder), its line and that line.
pub struct LineHit {
    pub relative: String,
    pub line: usize,
    pub preview: String,
}

/// A folder to index: this Mac's, or one on a connected machine.
///
/// `RemoteProject` is large, but a `Folder` is built for one pass and matched
/// straight away, never stored or collected, so boxing it would only add an
/// allocation per pass.
#[allow(clippy::large_enum_variant)]
pub enum Folder {
    Local(PathBuf),
    Remote {
        project: RemoteProject,
        /// The folder's path under the host project: "" at its root, else
        /// ending in "/".
        sub: String,
        /// The folder as the desktop addresses it, without a trailing slash.
        path: String,
    },
}

pub fn is_remote(path: &str) -> bool {
    path.starts_with(REMOTE_PREFIX)
}

/// The key a folder is indexed under: the canonical path on this Mac, or the
/// normalized `remote://` path, without asking the machine.
pub fn folder_key(path: &str) -> Result<String, String> {
    if is_remote(path) {
        let (environment, host) = crate::remote::split_remote_path(path)
            .ok_or_else(|| format!("{path} is not a path on a machine"))?;
        return Ok(format!(
            "{REMOTE_PREFIX}{environment}/{}",
            host.trim_start_matches('/')
        ));
    }
    let root = crate::fs::expand_home(path);
    std::fs::canonicalize(&root)
        .map(|p| local_key(&p))
        .map_err(|e| format!("{}: {e}", root.display()))
}

pub fn local_key(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

impl Folder {
    /// `key` is a `folder_key`. A remote folder is reached through the host
    /// project at `project_root` (the indexed project holding it), or at the
    /// folder itself.
    pub fn open(app: &AppHandle, key: &str, project_root: Option<&str>) -> Result<Folder, String> {
        if !is_remote(key) {
            return Ok(Folder::Local(PathBuf::from(key)));
        }
        let root = project_root.unwrap_or(key);
        let sub = key
            .strip_prefix(root)
            .map(|rest| rest.trim_start_matches('/'))
            .filter(|rest| !rest.is_empty())
            .map(|rest| format!("{rest}/"))
            .unwrap_or_default();
        Ok(Folder::Remote {
            project: open_remote_project(app, root)?,
            sub,
            path: key.trim_end_matches('/').to_string(),
        })
    }

    /// Every file worth considering, relative to the folder.
    pub fn files(&self, cancel: &AtomicBool) -> Result<Vec<String>, String> {
        match self {
            Folder::Local(root) => Ok(crate::fs::list_project_files_sync_cancellable(
                &local_key(root),
                Some(cancel),
            )?
            .into_iter()
            .map(|file| file.relative.replace('\\', "/"))
            .collect()),
            Folder::Remote { project, sub, .. } => {
                let listed = project.call("files.index", json!({}))?;
                let files = listed.as_array().ok_or("Invalid host response")?;
                Ok(files
                    .iter()
                    .filter_map(Value::as_str)
                    .filter_map(|file| {
                        file.replace('\\', "/")
                            .strip_prefix(sub.as_str())
                            .map(str::to_string)
                    })
                    .collect())
            }
        }
    }

    /// A file's bytes, or None when it is gone, too large or unreadable.
    pub fn read(&self, relative: &str) -> Option<FileData> {
        match self {
            Folder::Local(root) => {
                let path = root.join(relative);
                let meta = std::fs::metadata(&path).ok()?;
                if !meta.is_file() || meta.len() > chunk::MAX_FILE_BYTES {
                    return None;
                }
                Some(FileData {
                    bytes: std::fs::read(&path).ok()?,
                    modified: meta.modified().unwrap_or(SystemTime::UNIX_EPOCH),
                })
            }
            Folder::Remote { project, sub, .. } => {
                // The host refuses binary and very large files; the rest
                // arrive as text.
                let text = project
                    .call("files.read", json!({"path": format!("{sub}{relative}")}))
                    .ok()?;
                let bytes = text.as_str()?.as_bytes().to_vec();
                if bytes.len() as u64 > chunk::MAX_FILE_BYTES {
                    return None;
                }
                // The host does not report when a file changed.
                Some(FileData {
                    bytes,
                    modified: SystemTime::UNIX_EPOCH,
                })
            }
        }
    }

    /// Text of a file, for previews.
    pub fn text(&self, relative: &str) -> Option<String> {
        self.read(relative)
            .map(|file| String::from_utf8_lossy(&file.bytes).into_owned())
    }

    /// Case-insensitive literal matches for `term`.
    pub fn grep(&self, term: &str, cancel: &AtomicBool) -> Result<Vec<LineHit>, String> {
        match self {
            Folder::Local(root) => {
                let options = crate::search::SearchOptions {
                    cwd: local_key(root),
                    query: term.to_string(),
                    case_sensitive: false,
                    whole_word: false,
                    regex: false,
                    include: None,
                    exclude: None,
                    search_id: String::new(),
                };
                let found = crate::search::search_project_sync(root, &options, cancel)?;
                Ok(found
                    .matches
                    .into_iter()
                    .map(|m| LineHit {
                        relative: m.relative,
                        line: m.line as usize,
                        preview: m.preview,
                    })
                    .collect())
            }
            Folder::Remote { project, sub, .. } => {
                if cancel.load(Ordering::Acquire) {
                    return Ok(Vec::new());
                }
                let found = project.call(
                    "files.searchContent",
                    json!({"query": term, "caseSensitive": false, "wholeWord": false, "regex": false}),
                )?;
                Ok(found
                    .get("matches")
                    .and_then(Value::as_array)
                    .map(|matches| matches.iter().filter_map(|m| remote_hit(m, sub)).collect())
                    .unwrap_or_default())
            }
        }
    }

    /// How the desktop addresses a file in this folder.
    pub fn display_path(&self, relative: &str) -> String {
        match self {
            Folder::Local(root) => root.join(relative).to_string_lossy().into_owned(),
            Folder::Remote { path, .. } => format!("{path}/{relative}"),
        }
    }
}

fn remote_hit(value: &Value, sub: &str) -> Option<LineHit> {
    let relative = value.get("relative")?.as_str()?.replace('\\', "/");
    Some(LineHit {
        relative: relative.strip_prefix(sub)?.to_string(),
        line: value.get("line")?.as_u64()? as usize,
        preview: value.get("preview")?.as_str()?.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_folders_are_keyed_without_asking_the_machine() {
        assert_eq!(
            folder_key("remote://env/home/boss/penduses/").unwrap(),
            "remote://env/home/boss/penduses"
        );
        assert!(folder_key("remote://env/").is_err());
    }

    #[test]
    fn remote_matches_keep_only_the_folder_and_drop_its_prefix() {
        let hit = json!({"relative": "web/src/app.ts", "line": 4, "preview": "x"});
        let found = remote_hit(&hit, "web/").unwrap();
        assert_eq!((found.relative.as_str(), found.line), ("src/app.ts", 4));
        assert!(remote_hit(&hit, "api/").is_none());
        assert_eq!(remote_hit(&hit, "").unwrap().relative, "web/src/app.ts");
    }
}
