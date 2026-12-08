//! Agents' commits are checked for passwords and keys with gitleaks.
//!
//! Every agent Irgatos starts gets Git's `core.hooksPath` pointed at a small
//! folder of hooks Irgatos keeps in its data folder, through the
//! `GIT_CONFIG_COUNT` environment variables of that process only: the user's
//! repositories and their Git settings are not touched. Each hook first runs
//! what it stands in for, the repository's own hook (from its own
//! core.hooksPath, the global one, or .git/hooks), so husky and the like keep
//! working. `pre-commit` additionally runs `gitleaks` on the staged changes
//! and stops the commit when it finds something that looks like a secret.
//!
//! The check is on while gitleaks is installed, unless the user turns it off
//! in Settings. Without gitleaks nothing changes.

use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

const SETTINGS_FILE: &str = "commit-guard.json";
const HOOKS_DIR: &str = "git-hooks";
/// The exit code gitleaks is told to use when it finds something, so a
/// gitleaks that fails for another reason does not stop the user's work.
pub const LEAK_EXIT: i32 = 42;

/// The hooks Git runs around commits, merges, rebases and pushes. Hooks Git
/// calls on every ref or index change are left out: a stand-in for those
/// would cost a process on each update.
pub const HOOKS: [&str; 16] = [
    "applypatch-msg",
    "pre-applypatch",
    "post-applypatch",
    "pre-commit",
    "pre-merge-commit",
    "prepare-commit-msg",
    "commit-msg",
    "post-commit",
    "pre-rebase",
    "post-checkout",
    "post-merge",
    "pre-push",
    "post-rewrite",
    "pre-auto-gc",
    "push-to-checkout",
    "sendemail-validate",
];

/// One script for every hook; it knows which it is by its own name.
pub fn hook_script() -> String {
    format!(
        r#"#!/bin/sh
# Irgatos commit guard. This folder is used only by agents Irgatos starts.
# It runs the repository's own hook, and before a commit checks the staged
# changes for passwords and keys with gitleaks.
name=$(basename "$0")
here=$(cd "$(dirname "$0")" 2>/dev/null && pwd -P)

# A long-lived agent (the local engine's) keeps this folder after the user
# turns the check off in Settings, so the setting is read at commit time too.
off=
grep -Eq '"enabled"[[:space:]]*:[[:space:]]*false' "$here/../{SETTINGS_FILE}" 2>/dev/null && off=1

if [ "$name" = "pre-commit" ] && [ -z "$off" ]; then
  gl=$(command -v gitleaks 2>/dev/null)
  for c in /opt/homebrew/bin/gitleaks /usr/local/bin/gitleaks; do
    [ -z "$gl" ] && [ -x "$c" ] && gl="$c"
  done
  if [ -n "$gl" ]; then
    if "$gl" git --help >/dev/null 2>&1; then
      "$gl" git --pre-commit --staged --redact --no-banner --exit-code {LEAK_EXIT} --log-level error -v 1>&2
    else
      "$gl" protect --staged --redact --no-banner --exit-code {LEAK_EXIT} --log-level error -v 1>&2
    fi
    if [ "$?" = "{LEAK_EXIT}" ]; then
      echo "" 1>&2
      echo "Irgatos stopped this commit: gitleaks found what looks like a password, key or token in the staged changes (shown above, redacted)." 1>&2
      echo "Do not commit it and do not bypass this check (no --no-verify). Take the secret out of the files (keep it in the Irgatos Vault or an ignored .env), then commit again. If it is not a secret, tell the user and let them decide." 1>&2
      exit 1
    fi
  fi
fi

dir=$(git config --local --get core.hooksPath 2>/dev/null)
[ -z "$dir" ] && dir=$(git config --global --get core.hooksPath 2>/dev/null)
if [ -z "$dir" ]; then
  dir="$(git rev-parse --git-common-dir 2>/dev/null)/hooks"
fi
case "$dir" in
  "~/"*) dir="$HOME/${{dir#\~/}}" ;;
esac
own=$(cd "$dir" 2>/dev/null && pwd -P)
if [ -n "$own" ] && [ "$own" != "$here" ] && [ -x "$own/$name" ]; then
  exec "$own/$name" "$@"
fi
exit 0
"#
    )
}

/// The environment that points an agent's Git at the hooks folder, added
/// after any `GIT_CONFIG_*` pairs the process already has.
pub fn git_env(existing_count: Option<&str>, hooks: &Path) -> Vec<(String, String)> {
    let index = existing_count
        .and_then(|count| count.trim().parse::<usize>().ok())
        .unwrap_or(0);
    vec![
        ("GIT_CONFIG_COUNT".into(), (index + 1).to_string()),
        (format!("GIT_CONFIG_KEY_{index}"), "core.hooksPath".into()),
        (
            format!("GIT_CONFIG_VALUE_{index}"),
            hooks.to_string_lossy().into_owned(),
        ),
    ]
}

fn data_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok()
}

fn enabled_setting(app: &AppHandle) -> bool {
    data_dir(app)
        .and_then(|dir| std::fs::read_to_string(dir.join(SETTINGS_FILE)).ok())
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|v| v.get("enabled").and_then(Value::as_bool))
        .unwrap_or(true)
}

fn gitleaks() -> Option<PathBuf> {
    crate::mac_tools::installed("gitleaks")
}

/// Writes the hooks folder (again, so an update's script replaces the old
/// one) and returns it.
fn write_hooks(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = data_dir(app).ok_or("No app data folder")?.join(HOOKS_DIR);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let script = hook_script();
    for name in HOOKS {
        let path = dir.join(name);
        let current = std::fs::read_to_string(&path).ok();
        if current.as_deref() != Some(script.as_str()) {
            crate::state_file::write_atomic(&path, script.as_bytes())?;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755))
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(dir)
}

/// Whether agents started now get the check.
fn active(app: &AppHandle) -> bool {
    cfg!(unix) && enabled_setting(app) && gitleaks().is_some()
}

/// Called once at start: the hooks are written while the check is active.
/// Finding gitleaks may read the login shell's PATH, so it runs off the
/// setup thread.
pub fn init(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        if active(&app) {
            if let Err(error) = write_hooks(&app) {
                eprintln!("commit guard: could not write the hooks: {error}");
            }
        }
    });
}

/// Points an agent process's Git at the hooks, while the check is active.
pub fn configure_child(app: &AppHandle, cmd: &mut Command) {
    if !active(app) {
        return;
    }
    let Ok(dir) = write_hooks(app) else { return };
    let existing = std::env::var("GIT_CONFIG_COUNT").ok();
    for (key, value) in git_env(existing.as_deref(), &dir) {
        cmd.env(key, value);
    }
}

/// The hooks folder for the local engine, whose agents outlive a change of
/// the setting: given whenever gitleaks is installed, since the hooks read the
/// setting themselves when a commit runs.
pub fn hooks_dir(app: &AppHandle) -> Option<PathBuf> {
    if !cfg!(unix) || gitleaks().is_none() {
        return None;
    }
    write_hooks(app).ok()
}

pub fn status(app: &AppHandle) -> Value {
    json!({
        "enabled": enabled_setting(app),
        "gitleaksInstalled": gitleaks().is_some(),
    })
}

/// Settings: turn the check on or off for agents started from now on.
#[tauri::command(async)]
pub fn commit_guard_set(app: AppHandle, enabled: bool) -> Result<Value, String> {
    let dir = data_dir(&app).ok_or("No app data folder")?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    crate::state_file::write_json_atomic(
        &dir.join(SETTINGS_FILE),
        &json!({ "enabled": enabled }),
        true,
    )?;
    if enabled && gitleaks().is_some() {
        write_hooks(&app)?;
    }
    Ok(status(&app))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adds_after_existing_git_config_pairs() {
        let dir = Path::new("/data/git-hooks");
        let env = git_env(None, dir);
        assert_eq!(env[0], ("GIT_CONFIG_COUNT".into(), "1".into()));
        assert_eq!(env[1], ("GIT_CONFIG_KEY_0".into(), "core.hooksPath".into()));
        assert_eq!(env[2].1, "/data/git-hooks");
        let env = git_env(Some("2"), dir);
        assert_eq!(env[0].1, "3");
        assert_eq!(env[1].0, "GIT_CONFIG_KEY_2");
        let env = git_env(Some("junk"), dir);
        assert_eq!(env[0].1, "1");
    }

    #[test]
    fn script_checks_only_before_commits_and_chains_the_repos_hook() {
        let script = hook_script();
        assert!(script.starts_with("#!/bin/sh\n"));
        assert!(script.contains(r#"if [ "$name" = "pre-commit" ]"#));
        assert!(script.contains("--exit-code 42"));
        assert!(script.contains(r#"exec "$own/$name" "$@""#));
        assert!(script.contains(r#"dir="$HOME/${dir#\~/}""#));
        assert!(HOOKS.contains(&"pre-commit"));
        assert!(!HOOKS.contains(&"reference-transaction"));
    }

    /// The local engine keeps its hooks folder after the setting changes, so
    /// the hook itself honors the setting when a commit runs.
    #[cfg(unix)]
    #[test]
    fn hook_skips_the_scan_once_the_setting_is_off() {
        use std::os::unix::fs::PermissionsExt;
        let data = tempfile::tempdir().unwrap();
        let hooks = data.path().join(HOOKS_DIR);
        std::fs::create_dir_all(&hooks).unwrap();
        let hook = hooks.join("pre-commit");
        std::fs::write(&hook, hook_script()).unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        let bin = data.path().join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let fake = bin.join("gitleaks");
        std::fs::write(&fake, format!("#!/bin/sh\nexit {LEAK_EXIT}\n")).unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let repo = data.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let run = || {
            Command::new(&hook)
                .current_dir(&repo)
                .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
                .output()
                .unwrap()
                .status
                .code()
        };
        let setting = data.path().join(SETTINGS_FILE);
        std::fs::write(&setting, "{\n  \"enabled\": true\n}").unwrap();
        assert_eq!(run(), Some(1), "a leak stops the commit");
        std::fs::write(&setting, "{\n  \"enabled\": false\n}").unwrap();
        assert_eq!(run(), Some(0), "turned off, the scan is skipped");
    }
}
