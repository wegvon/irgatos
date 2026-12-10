//! Reading a Chrome profile's bookmarks and history for import.

use super::*;

#[cfg(target_os = "macos")]
pub(super) const MAX_IMPORTED_HISTORY: usize = 1_000;

#[cfg(target_os = "macos")]
pub(super) struct ChromeProfileContents {
    pub(super) cookies: Vec<ChromeCookie>,
    pub(super) bookmarks: Vec<BrowserBookmark>,
    pub(super) history: Vec<BrowserHistoryEntry>,
}

#[cfg(target_os = "macos")]
pub(super) fn import_error() -> String {
    "Chrome could not be imported. You can still sign in inside Browser.".into()
}

#[cfg(target_os = "macos")]
pub(super) fn read_chrome_profile(profile_id: &str) -> Result<ChromeProfileContents, String> {
    let profiles = chrome_profiles().map_err(|_| import_error())?;
    let profile = profiles
        .into_iter()
        .find(|profile| profile.profile.profile_id.to_string() == profile_id)
        .ok_or_else(import_error)?;
    let profile_path = PathBuf::from(profile.profile.path);
    let snapshot = read(
        ReadRequest::browser("chrome")
            .profile(profile_id)
            .timeout(Duration::from_secs(30)),
    )
    .map_err(|_| import_error())?;

    // Bookmarks and history have no secrets and are only returned after this
    // explicit action. A missing one does not prevent usable session import.
    let bookmarks = read_bookmarks(&profile_path).unwrap_or_default();
    let history = read_history(&profile_path).unwrap_or_default();
    // Chrome also keeps CHIPS (partitioned) copies that can share a name, host
    // and path with the real first-party sign-in cookie. WebKit has no
    // partitions, so writing one would overwrite the first-party value.
    let cookies = snapshot
        .into_detailed_cookies()
        .into_iter()
        .filter(|detailed| {
            !matches!(detailed.context.top_frame_site_key.as_deref(), Some(key) if !key.is_empty())
        })
        .map(DetailedCookie::into_cookie)
        .collect();
    Ok(ChromeProfileContents {
        cookies,
        bookmarks,
        history,
    })
}

#[cfg(target_os = "macos")]
pub(super) fn read_bookmarks(profile_path: &Path) -> Result<Vec<BrowserBookmark>, String> {
    let contents =
        fs::read_to_string(profile_path.join("Bookmarks")).map_err(|_| import_error())?;
    let document: serde_json::Value =
        serde_json::from_str(&contents).map_err(|_| import_error())?;
    let mut bookmarks = Vec::new();
    if let Some(roots) = document.get("roots").and_then(serde_json::Value::as_object) {
        for root in roots.values() {
            collect_bookmarks(root, &mut bookmarks);
        }
    }
    Ok(bookmarks)
}

#[cfg(target_os = "macos")]
pub(super) fn collect_bookmarks(node: &serde_json::Value, bookmarks: &mut Vec<BrowserBookmark>) {
    if let Some(url) = node.get("url").and_then(serde_json::Value::as_str) {
        if let Ok(url) = Url::parse(url) {
            if matches!(url.scheme(), "http" | "https") {
                bookmarks.push(BrowserBookmark {
                    name: node
                        .get("name")
                        .and_then(serde_json::Value::as_str)
                        .filter(|name| !name.trim().is_empty())
                        .unwrap_or(url.as_str())
                        .to_owned(),
                    url: url.into(),
                });
            }
        }
    }
    if let Some(children) = node.get("children").and_then(serde_json::Value::as_array) {
        for child in children {
            collect_bookmarks(child, bookmarks);
        }
    }
}

#[cfg(target_os = "macos")]
pub(super) fn read_history(profile_path: &Path) -> Result<Vec<BrowserHistoryEntry>, String> {
    with_copied_sqlite(&profile_path.join("History"), "History", |path| {
        let connection = rusqlite::Connection::open_with_flags(
            path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|_| import_error())?;
        let mut statement = connection
            .prepare(
                "SELECT url, title, last_visit_time
                 FROM urls
                 WHERE url LIKE 'http://%' OR url LIKE 'https://%'
                 ORDER BY last_visit_time DESC
                 LIMIT ?1",
            )
            .map_err(|_| import_error())?;
        let rows = statement
            .query_map([MAX_IMPORTED_HISTORY as i64], |row| {
                let url: String = row.get(0)?;
                let title: Option<String> = row.get(1)?;
                let last_visited: i64 = row.get(2)?;
                Ok((url, title, last_visited))
            })
            .map_err(|_| import_error())?;
        let mut history = Vec::new();
        for row in rows {
            let (url, title, last_visited) = row.map_err(|_| import_error())?;
            if let Ok(url) = Url::parse(&url) {
                if matches!(url.scheme(), "http" | "https") {
                    let title = title.unwrap_or_default();
                    history.push(BrowserHistoryEntry {
                        title: if title.trim().is_empty() {
                            url.as_str().to_owned()
                        } else {
                            title
                        },
                        url: url.into(),
                        last_visited: chromium_timestamp_to_unix(last_visited),
                    });
                }
            }
        }
        Ok(history)
    })
}

/// Reads a SQLite snapshot so an active Chrome process never blocks import.
#[cfg(target_os = "macos")]
pub(super) fn with_copied_sqlite<T>(
    source: &Path,
    filename: &str,
    read: impl FnOnce(&Path) -> Result<T, String>,
) -> Result<T, String> {
    let directory =
        std::env::temp_dir().join(format!("irgat-chrome-import-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&directory).map_err(|_| import_error())?;
    let copied = directory.join(filename);
    let result = (|| {
        fs::copy(source, &copied).map_err(|_| import_error())?;
        for suffix in ["-wal", "-shm"] {
            let sidecar = PathBuf::from(format!("{}{}", source.display(), suffix));
            if sidecar.exists() {
                fs::copy(
                    sidecar,
                    PathBuf::from(format!("{}{}", copied.display(), suffix)),
                )
                .map_err(|_| import_error())?;
            }
        }
        read(&copied)
    })();
    let _ = fs::remove_dir_all(directory);
    result
}

#[cfg(target_os = "macos")]
pub(super) fn chromium_timestamp_to_unix(value: i64) -> Option<i64> {
    value.checked_div(1_000_000)?.checked_sub(11_644_473_600)
}
