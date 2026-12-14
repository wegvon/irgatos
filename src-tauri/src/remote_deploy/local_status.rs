//! Local-only Git status for the sidebar's Mac ↔ remote sync badge: no fetch,
//! no network, short per-call timeouts. Mirrors the host's `gitSyncStatus`
//! (`host/project-sync.ts`) so both sides of a pair compare the same way.
use super::{git_within, normalize_git_url, NEVER};
use serde::Serialize;
use std::path::Path;
use std::time::Duration;

const STATUS_TIMEOUT: Duration = Duration::from_secs(5);
/// Repos inspected at once; every path still gets a result.
const PARALLEL: usize = 16;

#[derive(Serialize, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LocalGitStatus {
    path: String,
    is_git: bool,
    branch: Option<String>,
    head: Option<String>,
    ahead: u32,
    behind: u32,
    dirty: bool,
    remote_url: Option<String>,
}

fn quick(dir: &Path, args: &[&str]) -> Option<String> {
    git_within(dir, args, &NEVER, STATUS_TIMEOUT)
        .ok()
        .filter(|text| !text.is_empty())
}

fn count(text: Option<String>) -> u32 {
    text.and_then(|n| n.trim().parse().ok()).unwrap_or(0)
}

fn status_of(path: &str) -> LocalGitStatus {
    let mut status = LocalGitStatus {
        path: path.to_string(),
        ..Default::default()
    };
    let Ok(dir) = Path::new(path).canonicalize() else {
        return status;
    };
    if !dir.is_dir()
        || quick(&dir, &["rev-parse", "--is-inside-work-tree"]).as_deref() != Some("true")
    {
        return status;
    }
    status.is_git = true;
    status.branch = quick(&dir, &["symbolic-ref", "--short", "-q", "HEAD"]);
    status.head = quick(&dir, &["rev-parse", "HEAD"]);
    // `normal` lists an untracked folder once, not each file in it, so the
    // output stays small even with `status.showUntrackedFiles=all` set.
    status.dirty = quick(
        &dir,
        &[
            "status",
            "--porcelain",
            "--untracked-files=normal",
            "--ignore-submodules=dirty",
        ],
    )
    .is_some();
    // Normalized (`host/owner/repo`): matches across schemes and never carries a token.
    status.remote_url =
        quick(&dir, &["remote", "get-url", "origin"]).map(|url| normalize_git_url(&url));
    if let Some(counts) = quick(
        &dir,
        &["rev-list", "--left-right", "--count", "HEAD...@{upstream}"],
    ) {
        let mut parts = counts.split_whitespace();
        status.ahead = count(parts.next().map(str::to_string));
        status.behind = count(parts.next().map(str::to_string));
    } else if status.branch.is_some() && status.head.is_some() {
        // No upstream: everything not on any remote counts as ahead.
        status.ahead = count(quick(
            &dir,
            &["rev-list", "--count", "HEAD", "--not", "--remotes"],
        ));
    }
    status
}

/// One IPC call for every local project in the sidebar, one result per path
/// in order. `async` on a sync fn makes Tauri run it on its blocking thread
/// pool (a plain command would run on the main thread and freeze the window);
/// paths run `PARALLEL` at a time so a slow repo never holds up the rest.
#[tauri::command(async)]
pub fn remote_local_git_status(local_paths: Vec<String>) -> Vec<LocalGitStatus> {
    local_paths
        .chunks(PARALLEL)
        .flat_map(|chunk| {
            std::thread::scope(|scope| {
                let handles: Vec<_> = chunk
                    .iter()
                    .map(|path| scope.spawn(move || status_of(path)))
                    .collect();
                handles
                    .into_iter()
                    .zip(chunk)
                    .map(|(handle, path)| {
                        handle.join().unwrap_or_else(|_| LocalGitStatus {
                            path: path.clone(),
                            ..Default::default()
                        })
                    })
                    .collect::<Vec<_>>()
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::super::tests::{commit, repos, run};
    use super::*;
    use std::fs;

    fn status(path: &Path) -> LocalGitStatus {
        let path = path.to_str().unwrap().to_string();
        remote_local_git_status(vec![path]).remove(0)
    }

    #[test]
    fn clean_repo_reports_branch_head_and_origin() {
        let (_tmp, _origin, _remote, mac) = repos();
        let got = status(&mac);
        assert!(got.is_git);
        assert_eq!(got.branch.as_deref(), Some("main"));
        assert_eq!(got.head, Some(run(&mac, &["rev-parse", "HEAD"])));
        assert_eq!((got.ahead, got.behind, got.dirty), (0, 0, false));
        assert!(got.remote_url.unwrap().ends_with("/origin"));
    }

    #[test]
    fn dirty_repo_is_flagged() {
        let (_tmp, _origin, _remote, mac) = repos();
        fs::write(mac.join("a.txt"), "mine").unwrap();
        assert!(status(&mac).dirty);
    }

    #[test]
    fn ahead_and_behind_come_from_local_refs_without_fetching() {
        let (_tmp, _origin, remote, mac) = repos();
        commit(&mac, "m.txt", "mac");
        assert_eq!((status(&mac).ahead, status(&mac).behind), (1, 0));
        // The origin moves on: not seen until something fetches.
        commit(&remote, "r.txt", "remote");
        run(&remote, &["push", "-q"]);
        assert_eq!(status(&mac).behind, 0);
        run(&mac, &["fetch", "-q"]);
        assert_eq!((status(&mac).ahead, status(&mac).behind), (1, 1));
    }

    #[test]
    fn non_git_and_missing_folders_are_quiet() {
        let tmp = tempfile::tempdir().unwrap();
        let missing = tmp.path().join("nope");
        let got = remote_local_git_status(vec![
            tmp.path().to_str().unwrap().into(),
            missing.to_str().unwrap().into(),
        ]);
        assert_eq!(got.len(), 2);
        assert!(got.iter().all(|s| !s.is_git && s.head.is_none()));
        assert_eq!(got[1].path, missing.to_str().unwrap());
    }

    #[test]
    fn every_path_gets_a_result_in_order() {
        let tmp = tempfile::tempdir().unwrap();
        let paths: Vec<String> = (0..PARALLEL * 2 + 3)
            .map(|i| tmp.path().join(i.to_string()).to_str().unwrap().into())
            .collect();
        let got = remote_local_git_status(paths.clone());
        assert_eq!(got.into_iter().map(|s| s.path).collect::<Vec<_>>(), paths);
    }
}
