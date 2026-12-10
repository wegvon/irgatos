//! "Check for Updates" that works without a Tauri updater signing key or an
//! Apple Developer ID.
//!
//! Two feeds, both pinned to Irgatos's own repository:
//! - GitHub Releases: the latest release whose version (or, at the same
//!   version, whose commit) is ahead of this build. macOS installs it by
//!   swapping the `.app` bundle in place and relaunching.
//! - The source checkout this binary was built from: commits on its upstream
//!   branch (or local commits newer than the build). macOS installs those by
//!   fast-forwarding, rebuilding, and swapping the bundle the same way.

use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter};

mod github;
mod install;
mod process;
mod source;
#[cfg(test)]
mod tests;
mod version;

use github::*;
use install::*;
use process::*;
use source::*;
use version::*;

/// Checked after any configured override.
pub const DEFAULT_REPOS: [&str; 1] = ["wegvon/irgatos"];
/// These owners ship a different app under the same asset names.
/// Never offer their releases, whatever a remote or override says.
const BLOCKED_OWNERS: [&str; 2] = ["cretou", "hardbeat920"];
const REPO_ENV: &str = "IRGATOS_UPDATE_REPO";
const API_BASE: &str = "https://api.github.com";
const USER_AGENT: &str = "Irgatos-Updater";
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const PROGRESS_EVENT: &str = "self-update-progress";
const BUILD_COMMIT: Option<&str> = option_env!("IRGATOS_BUILD_COMMIT");
const BUILD_BRANCH: Option<&str> = option_env!("IRGATOS_BUILD_BRANCH");
const BUILD_MANIFEST_DIR: &str = env!("CARGO_MANIFEST_DIR");
const FETCH_TIMEOUT: Duration = Duration::from_secs(45);
const GIT_TIMEOUT: Duration = Duration::from_secs(20);
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const NPM_CI_TIMEOUT: Duration = Duration::from_secs(20 * 60);
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const BUILD_TIMEOUT: Duration = Duration::from_secs(60 * 60);

static INSTALLING: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildInfo {
    pub version: String,
    pub commit: Option<String>,
    pub branch: Option<String>,
    pub source_dir: Option<String>,
    pub install_path: Option<String>,
    pub platform: &'static str,
    pub arch: &'static str,
    pub default_repos: Vec<String>,
    /// Whether this platform can swap its own bundle (macOS only for now).
    pub can_self_install: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AssetKind {
    AppArchive,
    Dmg,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseAsset {
    pub name: String,
    pub url: String,
    pub size: u64,
    pub kind: AssetKind,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseInfo {
    pub repo: String,
    pub tag: String,
    pub version: String,
    pub name: Option<String>,
    pub notes: Option<String>,
    pub html_url: String,
    pub published_at: Option<String>,
    pub commit: Option<String>,
    pub asset: Option<ReleaseAsset>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceInfo {
    pub dir: String,
    pub branch: String,
    pub upstream: Option<String>,
    pub remote_slug: Option<String>,
    pub head: String,
    /// What an update would build: the upstream tip when it fast-forwards,
    /// otherwise the local HEAD.
    pub target: String,
    /// Commits in `target` that the running build does not have.
    pub new_commits: u32,
    pub behind: u32,
    pub ahead: u32,
    pub diverged: bool,
    pub dirty: bool,
    pub version: Option<String>,
    pub fetch_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteBranch {
    pub repo: String,
    pub branch: String,
    pub ahead_by: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheck {
    pub build: BuildInfo,
    pub repos: Vec<String>,
    pub release: Option<ReleaseInfo>,
    pub release_newer: bool,
    pub release_error: Option<String>,
    pub source: Option<SourceInfo>,
    pub source_newer: bool,
    pub source_error: Option<String>,
    /// Commits on the build's branch on GitHub when there is no local checkout.
    pub remote_branch: Option<RemoteBranch>,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    stage: &'static str,
    message: String,
    progress: Option<f64>,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn emit(app: &AppHandle, stage: &'static str, message: impl Into<String>, progress: Option<f64>) {
    let _ = app.emit(
        PROGRESS_EVENT,
        Progress {
            stage,
            message: message.into(),
            progress,
        },
    );
}

struct InstallGuard;

impl InstallGuard {
    fn claim() -> Result<Self, String> {
        if INSTALLING.swap(true, Ordering::SeqCst) {
            return Err("An update is already being installed".into());
        }
        Ok(Self)
    }
}

impl Drop for InstallGuard {
    fn drop(&mut self) {
        INSTALLING.store(false, Ordering::SeqCst);
    }
}

// ---------------------------------------------------------------------------
// Commands

fn platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

fn arch() -> &'static str {
    if cfg!(target_arch = "aarch64") {
        "aarch64"
    } else {
        "x86_64"
    }
}

fn build_info(version: String, source_dir: Option<&str>) -> BuildInfo {
    BuildInfo {
        version,
        commit: BUILD_COMMIT.map(str::to_string),
        branch: BUILD_BRANCH.map(str::to_string),
        source_dir: resolve_source_dir(source_dir).map(|dir| dir.to_string_lossy().into_owned()),
        install_path: running_bundle().map(|bundle| bundle.to_string_lossy().into_owned()),
        platform: platform(),
        arch: arch(),
        default_repos: DEFAULT_REPOS.iter().map(|repo| repo.to_string()).collect(),
        can_self_install: cfg!(target_os = "macos"),
    }
}

fn check(version: String, repo: Option<&str>, source_dir: Option<&str>) -> UpdateCheck {
    let build = build_info(version, source_dir);
    let (source, source_error) = match build.source_dir.as_deref() {
        Some(dir) => match source_state(Path::new(dir), BUILD_COMMIT, true) {
            Ok(state) => (Some(state), None),
            Err(error) => (None, Some(error)),
        },
        None => (None, None),
    };
    let env_repo = std::env::var(REPO_ENV).ok();
    let repos = candidate_repos(
        repo,
        env_repo.as_deref(),
        source
            .as_ref()
            .and_then(|state| state.remote_slug.as_deref()),
    );
    let token = github_token();
    let agent = agent();
    let mut release = None;
    let mut release_error = None;
    for repo in &repos {
        match latest_release(&agent, token.as_deref(), repo, build.arch) {
            Ok(Some(found)) => {
                release = Some(found);
                break;
            }
            Ok(None) => {}
            Err(error) => {
                release_error.get_or_insert(error);
            }
        }
    }
    if release.is_some() {
        release_error = None;
    }
    let release_newer = release.as_mut().is_some_and(|release| {
        release_is_newer(
            release,
            &build.version,
            BUILD_COMMIT,
            &agent,
            token.as_deref(),
        )
    });
    let remote_branch = match (&source, BUILD_COMMIT, BUILD_BRANCH) {
        (None, Some(commit), Some(branch)) => repos.iter().find_map(|repo| {
            match compare_commits(&agent, token.as_deref(), repo, commit, branch) {
                Ok(Some((_, ahead_by))) => Some(RemoteBranch {
                    repo: repo.clone(),
                    branch: branch.to_string(),
                    ahead_by,
                }),
                _ => None,
            }
        }),
        _ => None,
    };
    let source_newer = source.as_ref().is_some_and(|state| state.new_commits > 0);
    UpdateCheck {
        build,
        repos,
        release,
        release_newer,
        release_error,
        source,
        source_newer,
        source_error,
        remote_branch,
    }
}

#[tauri::command(async)]
pub fn self_update_info(app: AppHandle, source_dir: Option<String>) -> BuildInfo {
    build_info(
        app.package_info().version.to_string(),
        source_dir.as_deref(),
    )
}

#[tauri::command]
pub async fn self_update_check(
    app: AppHandle,
    repo: Option<String>,
    source_dir: Option<String>,
) -> Result<UpdateCheck, String> {
    let version = app.package_info().version.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        check(version, repo.as_deref(), source_dir.as_deref())
    })
    .await
    .map_err(|error| error.to_string())
}

/// Downloads and installs a release; resolves with the installed bundle path.
#[tauri::command]
pub async fn self_update_install_release(
    app: AppHandle,
    repo: String,
    asset: ReleaseAsset,
) -> Result<String, String> {
    let _guard = InstallGuard::claim()?;
    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(move || {
            install_release(&app, &repo, &asset).map(|path| path.to_string_lossy().into_owned())
        })
        .await
        .map_err(|error| error.to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, repo, asset);
        Err("Installing release bundles is only supported on macOS".into())
    }
}

/// Fast-forwards the source checkout, rebuilds, and installs the bundle.
#[tauri::command]
pub async fn self_update_install_source(
    app: AppHandle,
    source_dir: Option<String>,
) -> Result<String, String> {
    let _guard = InstallGuard::claim()?;
    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(move || {
            install_source(&app, source_dir.as_deref())
                .map(|path| path.to_string_lossy().into_owned())
        })
        .await
        .map_err(|error| error.to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, source_dir);
        Err("Building and installing from source is only supported on macOS".into())
    }
}

/// Quits through the normal quit flow, then reopens `bundle` once this
/// process is gone.
#[tauri::command]
pub fn self_update_relaunch(app: AppHandle, bundle: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let bundle = PathBuf::from(bundle);
        if bundle.extension().is_none_or(|ext| ext != "app") || !bundle.is_dir() {
            return Err(format!("{} is not an installed app", bundle.display()));
        }
        emit(&app, "relaunching", "Relaunching Irgatos", None);
        schedule_relaunch(&bundle)?;
        crate::window::request_quit(&app);
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = bundle;
        app.restart();
    }
}
