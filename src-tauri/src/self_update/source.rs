use super::*;

// ---------------------------------------------------------------------------
// Source checkout

pub(super) fn expand_home(path: &str) -> PathBuf {
    let trimmed = path.trim();
    if let Some(rest) = trimmed.strip_prefix("~/") {
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(trimmed)
}

pub(super) fn is_irgatos_checkout(dir: &Path) -> bool {
    dir.join(".git").exists() && dir.join("src-tauri").join("tauri.conf.json").is_file()
}

/// The configured checkout, else the one this binary was compiled from when
/// it still exists on this machine (true for local builds, never for CI).
pub(super) fn resolve_source_dir(configured: Option<&str>) -> Option<PathBuf> {
    let configured = configured
        .filter(|path| !path.trim().is_empty())
        .map(expand_home);
    let built_from = Path::new(BUILD_MANIFEST_DIR)
        .parent()
        .map(Path::to_path_buf);
    configured
        .into_iter()
        .chain(built_from)
        .find(|dir| is_irgatos_checkout(dir))
}

pub(super) fn count(text: &str) -> u32 {
    text.trim().parse().unwrap_or(0)
}

pub(super) fn package_version(json: &str) -> Option<String> {
    let value: Value = serde_json::from_str(json).ok()?;
    let version = value.get("version")?.as_str()?.trim();
    (!version.is_empty()).then(|| version.to_string())
}

pub(super) fn source_state(
    dir: &Path,
    build_commit: Option<&str>,
    fetch: bool,
) -> Result<SourceInfo, String> {
    let branch = git(dir, &["rev-parse", "--abbrev-ref", "HEAD"])?;
    if branch == "HEAD" {
        return Err("The source checkout is on a detached HEAD".into());
    }
    let remote = git(dir, &["config", &format!("branch.{branch}.remote")])
        .ok()
        .filter(|remote| !remote.is_empty() && remote != ".")
        .unwrap_or_else(|| "origin".to_string());
    let remote_branch = git(dir, &["config", &format!("branch.{branch}.merge")])
        .ok()
        .and_then(|merge| merge.strip_prefix("refs/heads/").map(str::to_string))
        .unwrap_or_else(|| branch.clone());
    let fetch_error = if fetch {
        git_with_timeout(
            dir,
            &["fetch", "--quiet", "--no-tags", &remote, &remote_branch],
            FETCH_TIMEOUT,
        )
        .err()
    } else {
        None
    };
    let upstream_ref = format!("refs/remotes/{remote}/{remote_branch}");
    let upstream = git(dir, &["rev-parse", "--verify", "--quiet", &upstream_ref])
        .ok()
        .map(|_| format!("{remote}/{remote_branch}"));
    let head = git(dir, &["rev-parse", "HEAD"])?;
    let (ahead, behind) = match &upstream {
        Some(upstream) => {
            let counts = git(
                dir,
                &[
                    "rev-list",
                    "--left-right",
                    "--count",
                    &format!("HEAD...{upstream}"),
                ],
            )?;
            let mut parts = counts.split_whitespace();
            (
                parts.next().map(count).unwrap_or(0),
                parts.next().map(count).unwrap_or(0),
            )
        }
        None => (0, 0),
    };
    let diverged = ahead > 0 && behind > 0;
    let target = match (&upstream, behind > 0 && ahead == 0) {
        (Some(upstream), true) => git(dir, &["rev-parse", upstream])?,
        _ => head.clone(),
    };
    let known_build = build_commit
        .filter(|commit| git(dir, &["cat-file", "-e", &format!("{commit}^{{commit}}")]).is_ok());
    let new_commits = match known_build {
        Some(build) => count(&git(
            dir,
            &["rev-list", "--count", &format!("{build}..{target}")],
        )?),
        None => behind,
    };
    let dirty = !git(dir, &["status", "--porcelain", "--untracked-files=no"])?.is_empty();
    let version = git(dir, &["show", &format!("{target}:package.json")])
        .ok()
        .and_then(|json| package_version(&json));
    let remote_slug = git(dir, &["remote", "get-url", &remote])
        .ok()
        .and_then(|url| normalize_slug(&url));
    Ok(SourceInfo {
        dir: dir.to_string_lossy().into_owned(),
        branch,
        upstream,
        remote_slug,
        head,
        target,
        new_commits,
        behind,
        ahead,
        diverged,
        dirty,
        version,
        fetch_error,
    })
}
